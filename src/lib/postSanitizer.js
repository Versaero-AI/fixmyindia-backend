// src/lib/postSanitizer.js
// Shared response sanitiser for Post rows.
//
// Anonymous authorship is a privacy control (C-10 / PRIV-06): a post created
// with isAnonymous=true must never carry its author's identity in ANY
// response. Both identifiers are removed — the scalar `userId` and the nested
// `user` relation (`{id, displayName, username, avatarPath}`) — so neither a
// raw response read nor a client-side join can re-identify the author.
//
// Non-anonymous posts are returned untouched: `userId` and the author object
// stay exactly as before, so no existing consumer sees a shape change.
//
// The returned object is always a fresh copy for anonymous rows — the Prisma
// row is never mutated and the database record is never touched.
//
// Phase 1 audit (FUNCTIONAL_COMPLETENESS_AUDIT.md, findings S-1/S-2): the feed
// and detail endpoints masked anonymous authors inline, but POST /posts and
// GET /govt/posts returned the raw row. All four paths now share this helper
// so the two cannot drift apart again.

/**
 * @param {object|null} post a Prisma Post row (with or without `user`/`_count`)
 * @returns {object|null} the row, with author identity removed when anonymous
 */
function publicPost(post) {
  if (!post) return post;

  // PostAttachment stores upload IDs for authorization and ordering. Public
  // responses expose only a generated /files path plus verified media metadata.
  const withAttachments = Array.isArray(post.attachments)
    ? {
        ...post,
        attachments: post.attachments
          .filter(item => item && item.upload && item.upload.storageName)
          .map(item => ({
            position: item.position,
            path: '/files/' + item.upload.storageName,
            mimeType: item.upload.mimeType,
            sizeBytes: item.upload.sizeBytes
          }))
      }
    : post;

  const withoutVoiceReference = { ...withAttachments };
  delete withoutVoiceReference.voiceSubmissionId;
  // Exact capture GPS/address is sensitive evidence metadata. Never expose it
  // through public, owner, government, or feed serializers.
  delete withoutVoiceReference.evidenceMetadata;
  delete withoutVoiceReference.incidentAddress;
  delete withoutVoiceReference.locationSource;
  if (!post.isAnonymous) return withoutVoiceReference;
  const { userId, user, ...rest } = withoutVoiceReference;
  return { ...rest, user: null, userId: null };
}

module.exports = { publicPost };