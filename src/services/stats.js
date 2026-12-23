/**
 * Group statistics. Moderation counts come from the append-only audit log (kept indefinitely),
 * not from approval_requests, whose finished rows are purged after RECORD_RETENTION_DAYS.
 */
export function createStatsService({ db }) {
  return {
    async forGroup(groupId) {
      const [fp, audit, pending] = await Promise.all([
        db.one(
          `select count(*)::int as videos_tracked,
                  count(*) filter (where status = 'ready')::int as videos_fingerprinted
           from media_fingerprints where group_id = $1`,
          [groupId],
        ),
        db.one(
          `select count(*) filter (where type = 'duplicate_detected')::int as detected,
                  count(*) filter (where type = 'duplicate_detected' and detection_method = 'exact_file_id')::int as exact,
                  count(*) filter (where type = 'request_expired')::int as expired,
                  count(*) filter (where type = 'deletion_result' and (deletion_result->>'ok')::boolean)::int as deleted,
                  count(*) filter (where type = 'deletion_result' and not (deletion_result->>'ok')::boolean)::int as delete_failures,
                  count(*) filter (where type = 'decision_keep')::int as kept
           from audit_logs where group_id = $1`,
          [groupId],
        ),
        db.one(`select count(*)::int as pending from approval_requests where group_id = $1 and status = 'pending'`, [groupId]),
      ]);
      return { ...fp, ...audit, ...pending, visual: audit.detected - audit.exact };
    },
  };
}
