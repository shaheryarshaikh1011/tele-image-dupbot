import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// Telegram ids are 64-bit but always within JS's safe integer range, so read int8 as numbers.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../supabase/migrations');

/** snake_case row → camelCase object. */
export function camelRow(row) {
  if (!row) return null;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    out[key.replace(/_([a-z])/g, (_m, c) => c.toUpperCase())] = value;
  }
  return out;
}

/** Postgres unique-constraint violation. */
export function isUniqueViolation(err) {
  return err?.code === '23505';
}

/**
 * Supabase requires TLS. `DATABASE_SSL`:
 *   - "require" (default): encrypted, without verifying the server certificate chain
 *   - "verify": encrypted + verified (set DATABASE_SSL_CA to Supabase's CA certificate, PEM)
 *   - "disable": plain TCP (local development / tests only)
 */
export function sslOptions(config) {
  if (config.databaseSsl === 'disable') return false;
  if (config.databaseSsl === 'verify') return { rejectUnauthorized: true, ...(config.databaseSslCa ? { ca: config.databaseSslCa } : {}) };
  return { rejectUnauthorized: false };
}

/**
 * Thin wrapper over a pg Pool.
 * @returns {{ pool: pg.Pool, query: (text: string, params?: any[]) => Promise<any[]>, one: (text: string, params?: any[]) => Promise<any|null>, migrate: () => Promise<void>, close: () => Promise<void> }}
 */
export function createDb(config, logger) {
  // Strip sslmode from the URL: node-postgres would otherwise override the `ssl` option below.
  const url = new URL(config.databaseUrl);
  url.searchParams.delete('sslmode');
  const pool = new pg.Pool({
    connectionString: url.toString(),
    ssl: sslOptions(config),
    max: config.databasePoolSize,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    application_name: 'tele-dupbot',
  });
  pool.on('error', (err) => logger?.error('postgres pool error', { err }));

  const query = async (text, params) => (await pool.query(text, params)).rows.map(camelRow);
  const one = async (text, params) => (await query(text, params))[0] ?? null;

  return {
    pool,
    query,
    one,
    /** Apply every SQL file in supabase/migrations in name order. Files must be idempotent. */
    async migrate() {
      const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
      const client = await pool.connect();
      try {
        // Serialise concurrent starts (e.g. overlapping Railway deploys).
        await client.query('select pg_advisory_lock(727274)');
        for (const file of files) {
          // eslint-disable-next-line no-await-in-loop
          const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
          // eslint-disable-next-line no-await-in-loop
          await client.query(sql);
        }
      } finally {
        await client.query('select pg_advisory_unlock(727274)').catch(() => {});
        client.release();
      }
      logger?.info('database schema up to date', { migrations: files.length });
    },
    close: () => pool.end(),
  };
}

/**
 * Remove finished approval requests and jobs whose retention period has passed (Postgres has
 * no TTL indexes). Fingerprints and audit logs are deliberately never purged automatically.
 */
export async function purgeExpiredRecords(db) {
  const approvals = await db.query('delete from approval_requests where purge_at < now() returning id');
  const jobs = await db.query('delete from processing_jobs where purge_at < now() returning id');
  return { approvals: approvals.length, jobs: jobs.length };
}
