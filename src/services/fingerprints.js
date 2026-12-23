import { durationWindow } from '../detection/compare.js';

export const FP_STATUS = Object.freeze({
  pending: 'pending', // metadata stored, frames not yet extracted (lazy — only done when needed)
  ready: 'ready', // frame hashes available
  unavailable: 'unavailable', // cannot be analysed (too large, download failed, undecodable)
});

/**
 * Group-scoped media fingerprints. Fingerprinting is lazy: a video is only downloaded and analysed
 * when another video with a compatible duration shows up in the same group.
 */
export function createFingerprintService({ db, config }) {
  const get = (groupId, messageId) =>
    db.one('select * from media_fingerprints where group_id = $1 and message_id = $2', [groupId, messageId]);

  return {
    get,

    /** Record a newly seen video. Idempotent per (groupId, messageId). */
    async recordSeen(media) {
      await db.query(
        `insert into media_fingerprints
           (group_id, message_id, file_id, file_unique_id, duration, width, height, file_size, mime_type, uploader_id, message_date)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (group_id, message_id) do nothing`,
        [
          media.groupId,
          media.messageId,
          media.fileId,
          media.fileUniqueId,
          media.duration ?? null,
          media.width ?? null,
          media.height ?? null,
          media.fileSize ?? null,
          media.mimeType ?? null,
          media.uploaderId ?? null,
          media.messageDate ?? null,
        ],
      );
      return get(media.groupId, media.messageId);
    },

    /** Stage 1: same Telegram media (file_unique_id) already posted in this group. */
    findExact(groupId, fileUniqueId, excludeMessageId) {
      return db.one(
        `select * from media_fingerprints
         where group_id = $1 and file_unique_id = $2 and not deleted and message_id <> $3
         order by first_seen_at asc, id asc limit 1`,
        [groupId, fileUniqueId, excludeMessageId],
      );
    },

    /**
     * Stage 2 candidates: earlier, non-deleted videos in the same group with a compatible duration.
     * Cheap metadata filtering keeps the number of expensive frame comparisons bounded.
     * Videos sent as files have no duration until fingerprinted, so they stay candidates.
     */
    findCandidates(groupId, messageId, duration, seenBefore = new Date()) {
      const hasDuration = Number.isFinite(duration) && duration > 0;
      const { min, max } = hasDuration
        ? durationWindow(duration, { toleranceSec: config.durationToleranceSec, tolerancePct: config.durationTolerancePct })
        : { min: null, max: null };
      return db.query(
        `select * from media_fingerprints
         where group_id = $1 and message_id <> $2 and first_seen_at <= $3
           and not deleted and status <> 'unavailable'
           and ($4::float8 is null or duration is null or duration between $4 and $5)
         order by first_seen_at desc, id desc
         limit $6`,
        [groupId, messageId, seenBefore, min, max, config.maxCandidates],
      );
    },

    async saveFrames(groupId, messageId, result) {
      await db.query(
        `update media_fingerprints set
           status = 'ready', frames = $3, informative_frames = $4, duration = $5, width = $6, height = $7,
           fingerprinted_at = now()
         where group_id = $1 and message_id = $2`,
        [groupId, messageId, JSON.stringify(result.frames), result.informativeFrames, result.duration, result.width, result.height],
      );
    },

    async markUnavailable(groupId, messageId, reason) {
      await db.query(
        `update media_fingerprints set status = 'unavailable', unavailable_reason = $3 where group_id = $1 and message_id = $2`,
        [groupId, messageId, reason],
      );
    },

    /** Deleted duplicates are excluded from future matching. */
    async markDeleted(groupId, messageId) {
      await db.query('update media_fingerprints set deleted = true, deleted_at = now() where group_id = $1 and message_id = $2', [
        groupId,
        messageId,
      ]);
    },
  };
}
