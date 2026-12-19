// src/modules/posts/post.routes.js
const express = require('express');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified, optionalAuth } = require('../../middleware/auth');
const { postWriteLimiter } = require('../../middleware/rateLimit');
const { parsePagination } = require('../../lib/pagination');
const { boundedText, matchesIfPresent, LIMITS } = require('../../lib/validators');
const { publicPostView, ownerPostView } = require('../../lib/locationPrivacy');
const log = require('../../lib/logger');

// India bounds (approx)
function isInsideIndia(lat, lng) {
  return (
    lat >= 6.5546 &&
    lat <= 35.6745 &&
    lng >= 68.1113 &&
    lng <= 97.3955
  );
}

// POST /posts  (create issue)
// postWriteLimiter: per-USER write budget (API-07) — 10/min, mounted after
// auth+KYC (keyed by account).
router.post('/', authRequired, requireKycVerified, postWriteLimiter, async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      imageUrl,
      attachments,
      description,
      category,
      lat,
      lng,
      state,
      district,
      pincode,
      isAnonymous,
    } = req.body;

    if (!imageUrl || !description || !category || lat == null || lng == null) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // API-03 caps. `category` is bounded free-text (its production value
    // set cannot be surveyed from this workspace — an invented enum would
    // reject real data); state/district are bounded names; pincode must be
    // a 6-digit Indian PIN when present.
    const descErr = boundedText(description, { min: 1, max: LIMITS.postDescription, name: 'description' });
    if (descErr) return res.status(400).json({ error: descErr });
    const catErr = boundedText(category, { min: 1, max: LIMITS.postCategory, name: 'category' });
    if (catErr) return res.status(400).json({ error: catErr });
    const stateErr = boundedText(state, { max: LIMITS.regionName, name: 'state', required: false });
    if (stateErr) return res.status(400).json({ error: stateErr });
    const districtErr = boundedText(district, { max: LIMITS.regionName, name: 'district', required: false });
    if (districtErr) return res.status(400).json({ error: districtErr });
    const pinErr = matchesIfPresent(pincode, LIMITS.pincode, 'pincode');
    if (pinErr) return res.status(400).json({ error: pinErr });

    // The feed is world-readable: imageUrl must be a generated upload path
    // whose Upload row is PUBLIC. Private or unclassified files can never be
    // attached to a post, and an arbitrary filename never enters the feed
    // (Phase 1 closure — README §7.6.1).
    const extraAttachments = attachments === undefined ? [] : attachments;
    if (!Array.isArray(extraAttachments)) {
      return res.status(400).json({ error: 'attachments must be an array of public /files paths' });
    }
    if (extraAttachments.length > 7) {
      return res.status(400).json({ error: 'A post may contain at most 8 attachments including imageUrl' });
    }
    const attachmentPaths = [imageUrl, ...extraAttachments];
    if (attachmentPaths.some(item => typeof item !== 'string' || !/^\/files\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item))) {
      return res.status(400).json({ error: 'Every attachment must be a /files/<name> upload path' });
    }
    const storageNames = attachmentPaths.map(item => item.slice(7));
    if (new Set(storageNames).size !== storageNames.length) {
      return res.status(400).json({ error: 'Duplicate attachments are not allowed' });
    }
    const uploads = await prisma.upload.findMany({
      where: { storageName: { in: storageNames }, visibility: 'public' },
      select: { id: true, storageName: true }
    });
    if (uploads.length !== storageNames.length) {
      return res.status(400).json({
        error: 'Every attachment must reference an existing PUBLIC upload (POST /storage/upload?visibility=public)'
      });
    }
    const uploadByName = new Map(uploads.map(upload => [upload.storageName, upload]));

    const latNum = Number(lat);
    const lngNum = Number(lng);

    if (!isInsideIndia(latNum, lngNum)) {
      return res.status(400).json({ error: 'Location must be inside India' });
    }

    // Get user's default anonymous preference
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { defaultAnonymous: true },
    });

    // If client sends isAnonymous explicitly, use that; otherwise use user.defaultAnonymous
    let finalIsAnonymous;
    if (typeof isAnonymous === 'boolean') {
      finalIsAnonymous = isAnonymous;
    } else if (isAnonymous !== undefined) {
      // if client sends "true"/"false" as string for some reason
      finalIsAnonymous = String(isAnonymous).toLowerCase() === 'true';
    } else {
      finalIsAnonymous = !!user?.defaultAnonymous;
    }

    const post = await prisma.$transaction(async tx => {
      const created = await tx.post.create({
        data: {
          userId,
          imageUrl,
          description,
          category,
          lat: latNum,
          lng: lngNum,
          state: state || 'Unknown',
          district: district || 'Unknown',
          pincode: pincode || null,
          status: 'active', // for now we auto-approve
          isAnonymous: finalIsAnonymous,
        },
        select: { id: true }
      });
      await tx.postAttachment.createMany({
        data: storageNames.map((storageName, position) => ({
          postId: created.id,
          uploadId: uploadByName.get(storageName).id,
          position
        }))
      });
      return tx.post.findUnique({
        where: { id: created.id },
        include: {
          attachments: {
            orderBy: { position: 'asc' },
            select: {
              position: true,
              upload: { select: { storageName: true, mimeType: true, sizeBytes: true } }
            }
          }
        }
      });
    });

    // S-1 (Phase 1 audit): the create response MUST apply the same anonymous
    // masking as the feed and detail endpoints. The raw row carries `userId`,
    // which handed the author's identity back to the caller — including to
    // the author themselves on a shared device, and to anyone who can read
    // the response. The database row is untouched.
    //
    // LOC-1 (location privacy): the coordinates are APPROXIMATED for an
    // anonymous post even though this caller is the author — response bodies
    // get logged, cached and screenshotted, so the precise point is not
    // echoed here. The author retrieves the original coordinates on demand
    // from GET /posts/:id as the authenticated owner (ownerPostView).
    res.json(publicPostView(post));
  } catch (err) {
    log.error({ mod: 'post' }, 'Error creating post:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts?district=&state=&sort=&limit=&offset=
router.get('/', async (req, res) => {
  try {
    const { district, state, sort = 'recent' } = req.query;

    const page = parsePagination(req.query, { defaultLimit: 20 });
    if (!page.ok) return res.status(400).json({ error: page.error });

    const where = {
      status: 'active', // only show approved posts in feed
    };

    if (district) where.district = district;
    if (state) where.state = state;

    let orderBy = { createdAt: 'desc' };
    // later you can add trending logic based on votes
    if (sort === 'recent') {
      orderBy = { createdAt: 'desc' };
    }

    const posts = await prisma.post.findMany({
      where,
      orderBy,
      take: page.limit,
      skip: page.offset,
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarPath: true,
          },
        },
        _count: {
          select: { votes: true, comments: true },
        },
        attachments: {
          orderBy: { position: 'asc' },
          select: {
            position: true,
            upload: { select: { storageName: true, mimeType: true, sizeBytes: true } }
          }
        }
      },
    });

    // Mask author info for anonymous posts (and avoid leaking userId).
    // Shared helper (src/lib/postSanitizer.js) — identical behaviour to the
    // previous inline version, now also used by the create response and the
    // government listing so the paths cannot drift apart.
    //
    // LOC-2 (location privacy): the public feed additionally receives
    // APPROXIMATE coordinates for anonymous posts (src/lib/locationPrivacy.js)
    // so the precise point of an anonymous report is never world-readable.
    // Non-anonymous posts are byte-identical to before.
    const safePosts = posts.map(publicPostView);

    res.json(safePosts);
  } catch (err) {
    log.error({ mod: 'post' }, 'Error listing posts:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /posts/:id — owner-only soft delete. Non-active states stay hidden from feed/detail.
router.delete('/:id', authRequired, postWriteLimiter, async (req, res) => {
  try {
    const result = await prisma.post.updateMany({
      where: { id: req.params.id, userId: req.user.id, status: 'active' },
      data: { status: 'deleted' },
    });
    if (result.count !== 1) return res.status(404).json({ error: 'Post not found' });
    return res.json({ success: true, id: req.params.id, status: 'deleted' });
  } catch (err) {
    log.error({ mod: 'post', reqId: req.id }, 'Error deleting post:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts/:id
// Same visibility rule as the public feed (GET /posts): only active posts
// are retrievable. Removed posts must 404 here exactly as they are absent
// from the feed — previously any status was returned to anyone.
//
// optionalAuth (LOC-3): the caller's identity can only GRANT access, never
// take it away — no token, an invalid token or a banned account all degrade
// to the ordinary anonymous view exactly as before, so public reads are
// unaffected. When a valid token IS present and belongs to the post's owner,
// the original coordinates of their own anonymous report are returned
// (approved policy §B). Ownership is derived exclusively from the verified
// token (`req.user.id`) — no query parameter or body field is consulted.
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const id = req.params.id;

    const post = await prisma.post.findFirst({
      where: { id, status: 'active' },
      include: {
        user: {
          select: {
            id: true,
            displayName: true,
            username: true,
            avatarPath: true,
          },
        },
        _count: {
          select: { votes: true, comments: true },
        },
        attachments: {
          orderBy: { position: 'asc' },
          select: {
            position: true,
            upload: { select: { storageName: true, mimeType: true, sizeBytes: true } }
          }
        }
      },
    });

    if (!post) return res.status(404).json({ error: 'Not found' });

    // Shared helper (src/lib/postSanitizer.js) — same anonymous masking as
    // the feed, the create response and the government listing.
    //
    // LOC-4 (location privacy): identity is masked for EVERYONE (including
    // the owner — knowing you authored a post must not be re-derivable from
    // the payload), while the coordinates are exact ONLY for the authenticated
    // owner of this very post. Everyone else sees the 2-dp approximation.
    // Non-anonymous posts are identical on both branches.
    const isOwner = !!(req.user && req.user.id === post.userId);
    res.json(isOwner ? ownerPostView(post) : publicPostView(post));
  } catch (err) {
    log.error({ mod: 'post' }, 'Error fetching post:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
