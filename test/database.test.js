import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { purgeExpiredRecords, sslOptions } from '../src/db.js';
import { createJobQueue } from '../src/services/jobs.js';
import { silentLogger } from '../src/logger.js';
import { createHarness, GROUP, MEMBER } from './helpers/harness.js';

describe('Supabase / Postgres schema', () => {
  let h;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(() => h.close());

  test('migration is idempotent', async () => {
    await h.db.migrate();
    await h.db.migrate();
    const tables = await h.rows(`select tablename from pg_tables where schemaname = 'public' order by tablename`);
    assert.deepEqual(
      tables.map((t) => t.tablename),
      ['approval_requests', 'audit_logs', 'groups', 'media_fingerprints', 'processing_jobs', 'users'],
    );
  });

  test('row level security is on for every table (blocks Supabase anon/authenticated API access)', async () => {
    const rows = await h.rows(`select tablename, rowsecurity from pg_tables where schemaname = 'public'`);
    for (const r of rows) assert.equal(r.rowsecurity, true, r.tablename);
    const policies = await h.one(`select count(*)::int as n from pg_policies where schemaname = 'public'`);
    assert.equal(policies.n, 0, 'no policies → no API access');
  });

  test('purge removes only finished records past their retention date', async () => {
    await h.rows(
      `insert into processing_jobs (id, group_id, message_id, status, purge_at) values
         ('old', -1, 1, 'completed', now() - interval '1 day'),
         ('recent', -1, 2, 'completed', now() + interval '1 day'),
         ('live', -1, 3, 'pending', null)`,
    );
    await h.rows(
      `insert into approval_requests (id, group_id, original_message_id, duplicate_message_id, detection_method, status, expires_at, purge_at) values
         ('oldreq', -1, 1, 2, 'exact_file_id', 'resolved', now(), now() - interval '1 day'),
         ('pending', -1, 1, 3, 'exact_file_id', 'pending', now() + interval '1 hour', null)`,
    );
    assert.deepEqual(await purgeExpiredRecords(h.db), { approvals: 1, jobs: 1 });
    assert.deepEqual((await h.rows('select id from processing_jobs order by id')).map((r) => r.id), ['live', 'recent']);
    assert.deepEqual((await h.rows('select id from approval_requests')).map((r) => r.id), ['pending']);
  });

  test('stats come from the audit log, so they survive purging old requests', async () => {
    await h.setupEnabledGroup();
    await h.postVideo(MEMBER, { fileId: 'a1', fileUniqueId: 'same' });
    await h.postVideo(MEMBER, { fileId: 'a2', fileUniqueId: 'same' });
    const req = await h.lastApproval();
    await h.click({ id: 1, is_bot: false, first_name: 'Olivia' }, `ap:${req.id}:keep`);
    await h.rows(`update approval_requests set purge_at = now() - interval '1 second'`);
    await purgeExpiredRecords(h.db);
    const stats = await h.app.services.stats.forGroup(GROUP.id);
    assert.equal(stats.detected, 1);
    assert.equal(stats.kept, 1);
    assert.equal(stats.pending, 0);
  });

  test('two workers never claim the same job (FOR UPDATE SKIP LOCKED)', async () => {
    const processed = [];
    const make = () =>
      createJobQueue({
        db: h.db,
        config: h.config,
        logger: silentLogger,
        processJob: async (job) => {
          processed.push(job.id);
          await new Promise((r) => setTimeout(r, 5));
          return { outcome: 'ok' };
        },
      });
    const q1 = make();
    for (let i = 1; i <= 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await q1.enqueue({ groupId: -1, messageId: i });
    }
    const q2 = make();
    const [a, b] = await Promise.all([q1.drain(), q2.drain()]);
    assert.equal(a + b, 20);
    assert.equal(processed.length, 20);
    assert.equal(new Set(processed).size, 20, 'no job processed twice');
    assert.ok(a > 0 && b > 0, `both workers took work (${a}/${b})`);
    assert.equal(await h.count('processing_jobs', `status = 'completed'`), 20);
  });
});

describe('database config', () => {
  test('accepts SUPABASE_DB_URL as an alias and validates DATABASE_SSL', () => {
    const c = loadConfig({ BOT_TOKEN: 'x', SUPABASE_DB_URL: 'postgresql://u:p@h:5432/postgres' });
    assert.equal(c.databaseUrl, 'postgresql://u:p@h:5432/postgres');
    assert.equal(c.databaseSsl, 'require');
    assert.equal(c.autoMigrate, true);
    assert.throws(() => loadConfig({ BOT_TOKEN: 'x', DATABASE_URL: 'p', DATABASE_SSL: 'maybe' }), /DATABASE_SSL/);
  });

  test('TLS options', () => {
    assert.deepEqual(sslOptions({ databaseSsl: 'require' }), { rejectUnauthorized: false });
    assert.equal(sslOptions({ databaseSsl: 'disable' }), false);
    assert.deepEqual(sslOptions({ databaseSsl: 'verify', databaseSslCa: 'PEM' }), { rejectUnauthorized: true, ca: 'PEM' });
  });
});
