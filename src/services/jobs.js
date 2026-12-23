import crypto from 'node:crypto';

export const JOB_STATUS = Object.freeze({
  pending: 'pending',
  processing: 'processing',
  completed: 'completed',
  failed: 'failed',
  skipped: 'skipped',
});

/**
 * Postgres-backed, bounded job queue with a small in-process worker pool.
 *
 *  - Jobs are claimed with `FOR UPDATE SKIP LOCKED`, so a job is never processed twice concurrently,
 *    even if two bot instances overlap during a redeploy.
 *  - Job state lives in the database, so a Railway restart loses nothing: jobs left in `processing`
 *    by a dead worker are re-queued (or failed once out of attempts).
 *  - Failures are retried with exponential backoff up to `jobMaxAttempts`.
 *  - The queue is bounded: `enqueue` refuses new work beyond `maxQueueSize` outstanding jobs.
 */
export function createJobQueue({ db, config, logger, processJob, onPermanentFailure = async () => {} }) {
  const workerId = crypto.randomBytes(6).toString('hex');
  const retentionMs = config.recordRetentionDays * 86_400_000;
  let running = false;
  let active = 0;
  let pollTimer = null;
  let staleTimer = null;
  const inflight = new Set();

  async function outstanding() {
    const row = await db.one(`select count(*)::int as n from processing_jobs where status in ('pending', 'processing')`);
    return row.n;
  }

  function claim() {
    return db.one(
      `update processing_jobs set
         status = 'processing', locked_at = now(), worker_id = $1, attempts = attempts + 1, updated_at = now()
       where id = (
         select id from processing_jobs
         where status = 'pending' and run_after <= now()
         order by created_at
         limit 1
         for update skip locked
       )
       returning *`,
      [workerId],
    );
  }

  async function finish(job, status, { result = null, durationMs = null, lastError = null } = {}) {
    await db.query(
      `update processing_jobs set
         status = $3, result = $4, duration_ms = $5, last_error = coalesce($6, last_error),
         finished_at = now(), updated_at = now(), purge_at = $7
       where id = $1 and worker_id = $2`,
      [job.id, workerId, status, result == null ? null : JSON.stringify(result), durationMs, lastError, new Date(Date.now() + retentionMs)],
    );
  }

  async function handleFailure(job, err) {
    const error = String(err?.message ?? err).slice(0, 500);
    if (job.attempts >= config.jobMaxAttempts) {
      await finish(job, JOB_STATUS.failed, { lastError: error });
      return { final: true };
    }
    const backoffMs = Math.min(30_000 * 2 ** (job.attempts - 1), 15 * 60_000);
    await db.query(
      `update processing_jobs set status = 'pending', run_after = $3, last_error = $4, updated_at = now()
       where id = $1 and worker_id = $2`,
      [job.id, workerId, new Date(Date.now() + backoffMs), error],
    );
    return { final: false };
  }

  async function runJob(job) {
    const log = logger.child({ jobId: job.id, attempt: job.attempts });
    const started = Date.now();
    try {
      const result = await processJob(job);
      await finish(job, result?.skipped ? JOB_STATUS.skipped : JOB_STATUS.completed, {
        result: result ?? null,
        durationMs: Date.now() - started,
      });
      log.info('job finished', { durationMs: Date.now() - started, outcome: result?.outcome ?? null });
    } catch (err) {
      const { final } = await handleFailure(job, err);
      log.warn(final ? 'job failed permanently' : 'job failed, will retry', { err });
      if (final) await onPermanentFailure(job, err).catch((e) => log.error('failure hook error', { err: e }));
    }
  }

  /**
   * Start one worker slot if capacity allows. A slot that finds work immediately starts another
   * tick, so the pool ramps up to `workerConcurrency` only while there is a backlog; an idle queue
   * costs one cheap query per poll interval.
   */
  function tick() {
    if (!running || active >= config.workerConcurrency) return;
    active += 1;
    const p = claim()
      .then(async (job) => {
        if (!job) return false;
        tick(); // more work may be waiting — let another slot look while this one runs
        await runJob(job);
        return true;
      })
      .catch((err) => {
        logger.error('job queue error', { err });
        return false;
      })
      .then((didWork) => {
        active -= 1;
        inflight.delete(p);
        if (didWork) tick();
      });
    inflight.add(p);
  }

  /**
   * Move jobs stuck in `processing` back to `pending`. On startup every job not owned by this worker
   * is considered orphaned; afterwards only jobs locked longer than `jobStaleAfterMs`.
   */
  async function recoverStale({ startup = false } = {}) {
    const stuck = startup
      ? `status = 'processing' and worker_id is distinct from $1::text`
      : `status = 'processing' and locked_at < now() - ($1::int * interval '1 millisecond')`;
    const params = startup ? [workerId] : [config.jobStaleAfterMs];
    const failed = await db.query(
      `update processing_jobs set
         status = 'failed', last_error = 'worker stopped while processing (out of attempts)',
         finished_at = now(), updated_at = now(), purge_at = now() + ($${params.length + 1}::int * interval '1 day')
       where ${stuck} and attempts >= $${params.length + 2}
       returning id`,
      [...params, config.recordRetentionDays, config.jobMaxAttempts],
    );
    const requeued = await db.query(
      `update processing_jobs set status = 'pending', run_after = now(), updated_at = now()
       where ${stuck}
       returning id`,
      params,
    );
    if (failed.length || requeued.length) logger.warn('recovered stale jobs', { requeued: requeued.length, failed: failed.length });
    return { requeued: requeued.length, failed: failed.length };
  }

  return {
    workerId,

    /** @returns {Promise<'queued'|'duplicate'|'queue_full'>} */
    async enqueue({ groupId, messageId, payload = {} }) {
      if ((await outstanding()) >= config.maxQueueSize) return 'queue_full';
      const inserted = await db.one(
        `insert into processing_jobs (id, group_id, message_id, payload)
         values ($1, $2, $3, $4)
         on conflict do nothing
         returning id`,
        [`${groupId}:${messageId}`, groupId, messageId, JSON.stringify(payload)],
      );
      if (!inserted) return 'duplicate';
      tick();
      return 'queued';
    },

    async start() {
      if (running) return;
      running = true;
      await recoverStale({ startup: true });
      pollTimer = setInterval(tick, config.workerPollIntervalMs);
      staleTimer = setInterval(() => {
        recoverStale().catch((err) => logger.error('stale job recovery failed', { err }));
      }, Math.max(10_000, Math.floor(config.jobStaleAfterMs / 2)));
      pollTimer.unref?.();
      staleTimer.unref?.();
      tick();
    },

    /** Stop claiming new jobs and wait (bounded) for in-flight jobs to finish. */
    async stop({ timeoutMs = 20_000 } = {}) {
      running = false;
      clearInterval(pollTimer);
      clearInterval(staleTimer);
      await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, timeoutMs).unref?.())]);
    },

    recoverStale,
    outstanding,
    /** For tests and scripts: process everything currently runnable, sequentially. */
    async drain() {
      let processed = 0;
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const job = await claim();
        if (!job) return processed;
        // eslint-disable-next-line no-await-in-loop
        await runJob(job);
        processed += 1;
      }
    },
  };
}
