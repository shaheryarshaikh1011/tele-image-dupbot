export const AUDIT = Object.freeze({
  groupAdded: 'group_added',
  groupRemoved: 'group_removed',
  setupCompleted: 'setup_completed',
  processingEnabled: 'processing_enabled',
  processingDisabled: 'processing_disabled',
  settingChanged: 'setting_changed',
  duplicateDetected: 'duplicate_detected',
  decisionDelete: 'decision_delete',
  decisionKeep: 'decision_keep',
  deletionResult: 'deletion_result',
  requestExpired: 'request_expired',
  analysisFailed: 'analysis_failed',
});

const json = (v) => (v == null ? null : JSON.stringify(v));

/**
 * Append-only moderation history. Stores metadata only — never copies of users' videos.
 */
export function createAuditService({ db, logger }) {
  return {
    async record(event) {
      const params = [
        event.groupId,
        event.type,
        event.actorId ?? null,
        event.originalMessageId ?? null,
        event.duplicateMessageId ?? null,
        event.uploaderId ?? null,
        event.approvalId ?? null,
        event.detectionMethod ?? null,
        event.score ?? null,
        event.action ?? null,
        json(event.deletionResult),
        json(event.details),
      ];
      try {
        return await db.one(
          `insert into audit_logs (group_id, type, actor_id, original_message_id, duplicate_message_id, uploader_id,
                                   approval_id, detection_method, score, action, deletion_result, details)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning *`,
          params,
        );
      } catch (err) {
        // Auditing must never break moderation, but a failure is worth shouting about.
        logger.error('audit write failed', { err, event: { ...event, details: undefined } });
        return null;
      }
    },

    recent(groupId, limit = 10) {
      return db.query('select * from audit_logs where group_id = $1 order by created_at desc, id desc limit $2', [groupId, limit]);
    },
  };
}
