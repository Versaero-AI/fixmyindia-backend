// src/modules/posts/post.routes.js
const express = require('express');
const { isValidClientRequestId, postRequestHash } = require('../../lib/postIdempotency');
const router = express.Router();
const prisma = require('../../config/prisma');
const { authRequired, requireKycVerified, optionalAuth } = require('../../middleware/auth');
const { postWriteLimiter, sensitiveLimiter } = require('../../middleware/rateLimit');
const { parsePagination } = require('../../lib/pagination');
const { boundedText, matchesIfPresent, LIMITS } = require('../../lib/validators');
const { publicPostView, ownerPostView } = require('../../lib/locationPrivacy');
const { canViewProfile } = require('../../lib/profilePrivacy');
const { hasBlockBetween } = require('../../lib/blocks');
const { rankDuplicateCandidates } = require('../../lib/duplicateDetection');
const log = require('../../lib/logger');
const { validateEvidenceMetadata } = require('../../lib/evidenceMetadata');

// Deliver report invalidations only to active government accounts whose
// admin-assigned jurisdiction matches the report. Events contain identifiers
// only; clients refetch through the existing permission-checked API.
async function publishGovernmentReportInvalidation(post) {
  try {
    const { publishUserEvent } = require('../../lib/redis');
    const norm = value => String(value || '').trim().toLocaleLowerCase('en-IN');
    const state = norm(post.state);
    const district = norm(post.district);
    if (!state || state === 'unknown') return;
    const officers = await prisma.user.findMany({
      where: {
        role: 'govt',
        status: 'active',
        govtState: { equals: post.state, mode: 'insensitive' }
      },
      select: { id: true, govtState: true, govtDistrict: true }
    });
    const recipients = officers.filter(officer =>
      norm(officer.govtState) === state &&
      (!norm(officer.govtDistrict) || norm(officer.govtDistrict) === district)
    );
    await Promise.allSettled(recipients.map(officer => publishUserEvent(officer.id, {
      type: 'domain_invalidation',
      domain: 'post',
      action: 'report_created',
      postId: post.id,
      ts: Date.now()
    })));
  } catch (err) {
    log.warn({ mod: 'post' }, 'Report committed but government realtime invalidation failed:', err);
  }
}

// Push a lightweight feed invalidation to the author's followers. Fan-out is
// bounded and best-effort; feed content remains fetched through the normal
// visibility/privacy-filtered API rather than being copied into WS payloads.
async function publishFollowerFeedInvalidation(post) {
  if (!post.userId) return;
  try {
    const { publishUserEvent } = require('../../lib/redis');
    const followers = await prisma.follow.findMany({
      where: { followingId: post.userId },
      select: { followerId: true },
      take: 5000,
    });
    await Promise.allSettled(followers.map(row => publishUserEvent(row.followerId, {
      type: 'domain_invalidation', domain: 'post', action: 'post_created',
      postId: post.id, ts: Date.now(),
    })));
  } catch (err) {
    log.warn({ mod: 'post' }, 'Post committed but follower feed invalidation failed:', err && err.name);
  }
}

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
  const voiceSubmissionId = req.body && req.body.voiceSubmissionId;
  const clientRequestId = req.body && req.body.clientRequestId;
  let clientRequestHash = null;
  try {
    const userId = req.user.id;
    if (clientRequestId !== undefined && !isValidClientRequestId(clientRequestId)) {
      return res.status(400).json({ error: 'clientRequestId must be a valid UUID v4' });
    }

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
      evidenceMetadata,
      incidentAddress = "",
      locationSource = "gps_captured",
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
    if (evidenceMetadata !== undefined) {
      const evidenceError = validateEvidenceMetadata(evidenceMetadata, attachmentPaths.length + 1);
      if (evidenceError) return res.status(400).json({ error: evidenceError });
    }
    if (typeof incidentAddress !== 'string' || incidentAddress.length > 500) {
      return res.status(400).json({ error: 'incidentAddress must be a string of at most 500 characters' });
    }
    if (!['gps_captured', 'user_corrected_address', 'map_selected'].includes(locationSource)) {
      return res.status(400).json({ error: 'locationSource is invalid' });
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

    let confirmedVoiceSubmission = null;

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

    if (clientRequestId) {
      clientRequestHash = postRequestHash({
        imageUrl,
        attachments: extraAttachments,
        description,
        category,
        lat: latNum,
        lng: lngNum,
        state,
        district,
        pincode,
        isAnonymous: finalIsAnonymous,
        voiceSubmissionId: voiceSubmissionId || null,
        evidenceMetadata: evidenceMetadata || [],
        incidentAddress,
        locationSource,
      });
      const existing = await prisma.post.findUnique({
        where: { userId_clientRequestId: { userId, clientRequestId } },
        include: {
          attachments: {
            orderBy: { position: 'asc' },
            select: {
              position: true,
              upload: { select: { storageName: true, mimeType: true, sizeBytes: true } },
            },
          },
        },
      });
      if (existing) {
        if (existing.clientRequestHash !== clientRequestHash) {
          return res.status(409).json({ error: 'clientRequestId was already used for a different report' });
        }
        return res.json(publicPostView(existing));
      }
    }

    if (voiceSubmissionId !== undefined && voiceSubmissionId !== null) {
      if (typeof voiceSubmissionId !== 'string' || voiceSubmissionId.length > 128) {
        return res.status(400).json({ error: 'voiceSubmissionId must be a valid voice transcript ID' });
      }
      confirmedVoiceSubmission = await prisma.voiceSubmission.findFirst({
        where: { id: voiceSubmissionId, userId, status: 'confirmed', post: null },
        select: { id: true },
      });
      if (!confirmedVoiceSubmission) {
        // A concurrent retry may have committed the same request and attached
        // this transcript after our first idempotency lookup. Resolve that
        // winner before treating the transcript as already consumed.
        if (clientRequestId && clientRequestHash) {
          const winner = await prisma.post.findUnique({
            where: { userId_clientRequestId: { userId, clientRequestId } },
            include: {
              attachments: {
                orderBy: { position: 'asc' },
                select: {
                  position: true,
                  upload: { select: { storageName: true, mimeType: true, sizeBytes: true } },
                },
              },
            },
          });
          if (winner) {
            if (winner.clientRequestHash !== clientRequestHash) {
              return res.status(409).json({ error: 'clientRequestId was already used for a different report' });
            }
            return res.json(publicPostView(winner));
          }
        }
        return res.status(409).json({ error: 'Voice transcript must be confirmed and unused before it can be attached to an issue' });
      }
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
          voiceSubmissionId: confirmedVoiceSubmission ? confirmedVoiceSubmission.id : null,
          clientRequestId: clientRequestId || null,
          clientRequestHash,
          evidenceMetadata: evidenceMetadata || undefined,
          incidentAddress: incidentAddress || null,
          locationSource,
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
    // Realtime is best-effort and must never add latency to report creation.
    void publishGovernmentReportInvalidation(post);
    void publishFollowerFeedInvalidation(post);
    res.json(publicPostView(post));
  } catch (err) {
    if (clientRequestId && clientRequestHash && err && err.code === 'P2002') {
      try {
        const winner = await prisma.post.findUnique({
          where: { userId_clientRequestId: { userId: req.user.id, clientRequestId } },
          include: {
            attachments: {
              orderBy: { position: 'asc' },
              select: {
                position: true,
                upload: { select: { storageName: true, mimeType: true, sizeBytes: true } },
              },
            },
          },
        });
        if (winner) {
          if (winner.clientRequestHash !== clientRequestHash) {
            return res.status(409).json({ error: 'clientRequestId was already used for a different report' });
          }
          return res.json(publicPostView(winner));
        }
      } catch (lookupError) {
        log.error({ mod: 'post' }, 'Could not resolve concurrent idempotent post creation:', lookupError);
      }
    }
    if (voiceSubmissionId && err && err.code === 'P2002') {
      return res.status(409).json({ error: 'Voice transcript has already been attached to another issue' });
    }
    log.error({ mod: 'post' }, 'Error creating post:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts/duplicates?lat=&lng=&category=&description=&state=&district=
// Advisory-only duplicate discovery. A citizen may still submit a report.
router.get('/duplicates', sensitiveLimiter, async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !isInsideIndia(lat, lng)) {
      return res.status(400).json({ error: 'A valid location inside India is required' });
    }
    const categoryError = boundedText(req.query.category, {
      min: 1, max: LIMITS.postCategory, name: 'category'
    });
    if (categoryError) return res.status(400).json({ error: categoryError });
    const stateError = boundedText(req.query.state, { max: LIMITS.regionName, name: 'state', required: false });
    if (stateError) return res.status(400).json({ error: stateError });
    const districtError = boundedText(req.query.district, { max: LIMITS.regionName, name: 'district', required: false });
    if (districtError) return res.status(400).json({ error: districtError });
    const descriptionError = boundedText(req.query.description, {
      max: LIMITS.postDescription, name: 'description', required: false
    });
    if (descriptionError) return res.status(400).json({ error: descriptionError });

    const radiusMeters = 500;
    const latDelta = radiusMeters / 111320;
    const lngDelta = radiusMeters / (111320 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
    const where = {
      status: 'active',
      category: String(req.query.category).trim(),
      createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
      lat: { gte: lat - latDelta, lte: lat + latDelta },
      lng: { gte: lng - lngDelta, lte: lng + lngDelta }
    };
    if (req.query.state) where.state = String(req.query.state).trim();
    if (req.query.district) where.district = String(req.query.district).trim();

    const posts = await prisma.post.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        user: { select: { id: true, displayName: true, username: true, avatarPath: true } },
        _count: { select: { votes: true, comments: true } },
        attachments: {
          orderBy: { position: 'asc' },
          select: {
            position: true,
            upload: { select: { storageName: true, mimeType: true, sizeBytes: true } }
          }
        }
      }
    });
    const supportCounts = posts.length
      ? await prisma.postVote.groupBy({
          by: ['postId'],
          where: { postId: { in: posts.map(post => post.id) }, voteType: 1 },
          _count: { _all: true },
        })
      : [];
    const supportCountByPost = new Map(supportCounts.map(row => [row.postId, row._count._all]));
    const downvoteCounts = posts.length
      ? await prisma.postVote.groupBy({
          by: ['postId'],
          where: { postId: { in: posts.map(post => post.id) }, voteType: -1 },
          _count: { _all: true },
        })
      : [];
    const downvoteCountByPost = new Map(downvoteCounts.map(row => [row.postId, row._count._all]));
    const candidates = rankDuplicateCandidates(posts, {
      lat, lng,
      category: req.query.category,
      description: req.query.description,
      radiusMeters,
      maxResults: 5
    });
    return res.json(candidates.map(({ post, score }) => ({
      ...publicPostView({
        ...post,
        _count: { ...post._count, votes: supportCountByPost.get(post.id) ?? 0, downvotes: downvoteCountByPost.get(post.id) ?? 0 },
      }),
      duplicateScore: score
    })));
  } catch (err) {
    log.error({ mod: 'post', reqId: req.id }, 'Error finding possible duplicate reports:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts/user/:userId?limit=&offset=
// Profile activity. Private profiles expose no posts to non-owners/non-staff.
// Anonymous posts are visible only to their owner and administrators.
router.get('/user/:userId', optionalAuth, async (req, res) => {
  try {
    const owner = await prisma.user.findUnique({
      where: { id: req.params.userId },
      select: { id: true, profileVisibility: true },
    });
    if (!owner) return res.status(404).json({ error: 'User not found' });
    if (req.user && await hasBlockBetween(prisma, req.user.id, owner.id)) {
      return res.status(404).json({ error: 'User not found' });
    }
    const isOwner = !!req.user && req.user.id === owner.id;
    const isAdmin = !!req.user && String(req.user.role || '').toLowerCase() === 'admin';
    // Private accounts are discoverable, but their activity is only visible
    // to the account owner and administrators.
    if (owner.profileVisibility === 'private' && !isOwner && !isAdmin) {
      return res.json([]);
    }
    const canSeeAnonymous = isOwner || isAdmin;
    const page = parsePagination(req.query, { defaultLimit: 20 });
    if (!page.ok) return res.status(400).json({ error: page.error });
    const posts = await prisma.post.findMany({
      where: { status: 'active', userId: owner.id, ...(canSeeAnonymous ? {} : { isAnonymous: false }) },
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset,
      include: {
        user: { select: { id: true, displayName: true, username: true, avatarPath: true } },
        _count: { select: { votes: true, comments: true } },
        ...(req.user ? { votes: { where: { userId: req.user.id }, select: { voteType: true }, take: 1 } } : {}),
        attachments: {
          orderBy: { position: 'asc' },
          select: { position: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } },
        },
      },
    });
    const supportCounts = posts.length
      ? await prisma.postVote.groupBy({
          by: ['postId'],
          where: { postId: { in: posts.map(post => post.id) }, voteType: 1 },
          _count: { _all: true },
        })
      : [];
    const supportCountByPost = new Map(supportCounts.map(row => [row.postId, row._count._all]));
    const downvoteCounts = posts.length
      ? await prisma.postVote.groupBy({
          by: ['postId'],
          where: { postId: { in: posts.map(post => post.id) }, voteType: -1 },
          _count: { _all: true },
        })
      : [];
    const downvoteCountByPost = new Map(downvoteCounts.map(row => [row.postId, row._count._all]));
    return res.json(posts.map(post => {
      const safe = canSeeAnonymous ? ownerPostView(post) : publicPostView(post);
      const { votes, ...publicFields } = safe;
      return {
        ...publicFields,
        _count: { ...safe._count, votes: supportCountByPost.get(post.id) ?? 0, downvotes: downvoteCountByPost.get(post.id) ?? 0 },
        ...(req.user ? { myVote: votes?.[0]?.voteType ?? null } : {}),
      };
    }));
  } catch (err) {
    log.error({ mod: 'post', reqId: req.id }, 'Error listing profile reports:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts/following?limit=&offset=
// Authenticated social feed: only active reports from accounts the caller follows.
// The shared public serializer preserves anonymous-author and approximate-location privacy.
router.get('/following', authRequired, async (req, res) => {
  try {
    const page = parsePagination(req.query, { defaultLimit: 20 });
    if (!page.ok) return res.status(400).json({ error: page.error });

    const posts = await prisma.post.findMany({
      where: {
        status: 'active',
        user: { followers: { some: { followerId: req.user.id } } },
      },
      orderBy: { createdAt: 'desc' },
      take: page.limit,
      skip: page.offset,
      include: {
        user: { select: { id: true, displayName: true, username: true, avatarPath: true } },
        _count: { select: { votes: true, comments: true } },
        votes: { where: { userId: req.user.id }, select: { voteType: true }, take: 1 },
        attachments: {
          orderBy: { position: 'asc' },
          select: { position: true, upload: { select: { storageName: true, mimeType: true, sizeBytes: true } } },
        },
      },
    });
    const supportCounts = posts.length
      ? await prisma.postVote.groupBy({
          by: ['postId'],
          where: { postId: { in: posts.map(post => post.id) }, voteType: 1 },
          _count: { _all: true },
        })
      : [];
    const supportCountByPost = new Map(supportCounts.map(row => [row.postId, row._count._all]));
    const downvoteCounts = posts.length
      ? await prisma.postVote.groupBy({
          by: ['postId'],
          where: { postId: { in: posts.map(post => post.id) }, voteType: -1 },
          _count: { _all: true },
        })
      : [];
    const downvoteCountByPost = new Map(downvoteCounts.map(row => [row.postId, row._count._all]));
    return res.json(posts.map(post => {
      const safe = publicPostView(post);
      const { votes, ...publicFields } = safe;
      return {
        ...publicFields,
        _count: { ...safe._count, votes: supportCountByPost.get(post.id) ?? 0, downvotes: downvoteCountByPost.get(post.id) ?? 0 },
        myVote: votes?.[0]?.voteType ?? null,
      };
    }));
  } catch (err) {
    log.error({ mod: 'post', reqId: req.id }, 'Error listing followed-account reports:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// GET /posts?district=&state=&sort=&limit=&offset=
router.get('/', optionalAuth, async (req, res) => {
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
        ...(req.user ? { votes: { where: { userId: req.user.id }, select: { voteType: true }, take: 1 } } : {}),
        attachments: {
          orderBy: { position: 'asc' },
          select: {
            position: true,
            upload: { select: { storageName: true, mimeType: true, sizeBytes: true } }
          }
        }
      },
    });

    // Support counts represent positive support votes only, not every vote
    // record. Aggregate once for the page to avoid per-post queries.
    const supportCounts = posts.length
      ? await prisma.postVote.groupBy({
          by: ['postId'],
          where: { postId: { in: posts.map(post => post.id) }, voteType: 1 },
          _count: { _all: true },
        })
      : [];
    const supportCountByPost = new Map(supportCounts.map(row => [row.postId, row._count._all]));
    const downvoteCounts = posts.length
      ? await prisma.postVote.groupBy({
          by: ['postId'],
          where: { postId: { in: posts.map(post => post.id) }, voteType: -1 },
          _count: { _all: true },
        })
      : [];
    const downvoteCountByPost = new Map(downvoteCounts.map(row => [row.postId, row._count._all]));

    // Mask author info for anonymous posts and attach only the current caller's
    // own vote state. Never expose other users' vote records.
    const safePosts = posts.map(post => {
      const safe = publicPostView(post);
      const { votes, ...publicFields } = safe;
      const isOwner = !!(req.user && req.user.id === post.userId);
      const canDelete = !!(req.user && (isOwner || req.user.role === 'admin'));
      return {
        ...publicFields,
        _count: { ...safe._count, votes: supportCountByPost.get(post.id) ?? 0, downvotes: downvoteCountByPost.get(post.id) ?? 0 },
        ...(req.user ? { myVote: votes?.[0]?.voteType ?? null } : {}),
        canDelete,
      };
    });

    res.json(safePosts);
  } catch (err) {
    log.error({ mod: 'post' }, 'Error listing posts:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /posts/:id — owner-only soft delete. Non-active states stay hidden from feed/detail.
router.delete('/:id', authRequired, postWriteLimiter, async (req, res) => {
  try {
    // Citizens may remove only their own posts. Admin authority is derived
    // from the live database role populated by authRequired, never the client.
    const isAdmin = req.user.role === 'admin';
    const result = await prisma.post.updateMany({
      where: {
        id: req.params.id,
        ...(isAdmin ? {} : { userId: req.user.id }),
        status: isAdmin ? { not: 'deleted' } : 'active',
      },
      data: {
        status: 'deleted',
        reasonRemoved: isAdmin ? 'Removed by administrator' : 'Removed by author',
      },
    });
    if (result.count !== 1) return res.status(404).json({ error: 'Post not found or you do not have permission to delete it' });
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
// GET /posts/submissions/:clientRequestId
// Authenticated reconciliation for a mobile draft whose POST outcome was
// ambiguous (for example, the server committed but the response was lost).
router.get('/submissions/:clientRequestId', authRequired, async (req, res) => {
  const { clientRequestId } = req.params;
  if (!isValidClientRequestId(clientRequestId)) {
    return res.status(400).json({ error: 'clientRequestId must be a valid UUID v4' });
  }
  try {
    const post = await prisma.post.findUnique({
      where: { userId_clientRequestId: { userId: req.user.id, clientRequestId } },
      include: {
        user: { select: { id: true, displayName: true, username: true, avatarPath: true } },
        _count: { select: { votes: true, comments: true } },
        attachments: {
          orderBy: { position: 'asc' },
          select: {
            position: true,
            upload: { select: { storageName: true, mimeType: true, sizeBytes: true } },
          },
        },
      },
    });
    if (!post) return res.json({ found: false });
    return res.json({ found: true, post: publicPostView(post) });
  } catch (err) {
    log.error({ mod: 'post', reqId: req.id }, 'Error reconciling report submission:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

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
        ...(req.user ? { votes: { where: { userId: req.user.id }, select: { voteType: true }, take: 1 } } : {}),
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
    const [supportCount, downvoteCount] = await Promise.all([
      prisma.postVote.count({ where: { postId: post.id, voteType: 1 } }),
      prisma.postVote.count({ where: { postId: post.id, voteType: -1 } }),
    ]);
    const safe = isOwner ? ownerPostView(post) : publicPostView(post);
    const { votes, ...publicFields } = safe;
    const canDelete = !!(req.user && (isOwner || req.user.role === 'admin'));
    return res.json({
      ...publicFields,
      _count: { ...safe._count, votes: supportCount, downvotes: downvoteCount },
      ...(req.user ? { myVote: votes?.[0]?.voteType ?? null } : {}),
      canDelete,
    });
  } catch (err) {
    log.error({ mod: 'post' }, 'Error fetching post:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
