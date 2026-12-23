-- Telegram anti-duplicate bot: initial schema (Supabase / PostgreSQL).
--
-- Idempotent: safe to run more than once. The bot applies it on startup (AUTO_MIGRATE=true), or
-- you can run it yourself in the Supabase SQL editor / with `supabase db push`.
--
-- Row Level Security is enabled on every table with NO policies, so Supabase's public REST/GraphQL
-- APIs (anon and authenticated keys) cannot read or write any of this data. The bot connects
-- directly to Postgres as the database owner, which bypasses RLS.

-- Per-group state: each group has its own toggle, settings and setup progress.
create table if not exists public.groups (
  id              bigint primary key,                 -- Telegram chat id
  title           text,
  username        text,
  type            text,
  active          boolean     not null default true,  -- false once the bot is removed
  enabled         boolean     not null default false, -- video processing toggle (/enable, /disable)
  setup_status    text        not null default 'needs_admin_rights',
  bot_is_admin    boolean     not null default false,
  bot_can_delete  boolean     not null default false,
  settings        jsonb       not null default '{"sensitivity":"balanced","groupNotices":true,"privateNotices":true}'::jsonb,
  added_by        bigint,
  added_at        timestamptz,
  setup_by        bigint,
  setup_at        timestamptz,
  enabled_by      bigint,
  enabled_at      timestamptz,
  disabled_by     bigint,
  disabled_at     timestamptz,
  removed_at      timestamptz,
  migrated_from   bigint,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

-- Users who opened a private chat with the bot (/start) and can receive approval requests.
create table if not exists public.users (
  id                 bigint primary key,              -- Telegram user id
  first_name         text,
  last_name          text,
  username           text,
  private_chat_open  boolean     not null default true,
  last_start_at      timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- Group-scoped video fingerprints. Metadata + frame hashes only, never the videos themselves.
-- Retention is intentionally not automatic (policy still open in the project plan).
create table if not exists public.media_fingerprints (
  id                    bigint generated always as identity primary key,
  group_id              bigint      not null,
  message_id            bigint      not null,
  file_id               text        not null,
  file_unique_id        text        not null,
  duration              double precision,
  width                 integer,
  height                integer,
  file_size             bigint,
  mime_type             text,
  uploader_id           bigint,
  message_date          timestamptz,
  status                text        not null default 'pending', -- pending | ready | unavailable
  frames                jsonb,                                  -- ordered array of 16-hex pHashes (null = uninformative frame)
  informative_frames    integer,
  unavailable_reason    text,
  deleted               boolean     not null default false,
  deleted_at            timestamptz,
  first_seen_at         timestamptz not null default clock_timestamp(),
  fingerprinted_at      timestamptz,
  migrated_from         bigint,
  message_id_before_migration bigint,
  unique (group_id, message_id)
);
create index if not exists media_fingerprints_exact_idx on public.media_fingerprints (group_id, file_unique_id);
create index if not exists media_fingerprints_candidates_idx on public.media_fingerprints (group_id, duration);

-- One approval request per suspected duplicate message.
create table if not exists public.approval_requests (
  id                    text primary key,
  group_id              bigint      not null,
  group_title           text,
  group_username        text,
  original_message_id   bigint      not null,
  duplicate_message_id  bigint      not null,
  uploader_id           bigint,
  uploader_name         text,
  detection_method      text        not null,  -- exact_file_id | visual_similarity
  score                 double precision,
  details               jsonb,
  status                text        not null default 'pending', -- pending | resolved | expired
  decision              text,                                   -- delete | keep
  decided_by            bigint,
  decided_by_name       text,
  decided_at            timestamptz,
  resolved_at           timestamptz,
  deletion_result       jsonb,
  recipients            jsonb       not null default '[]'::jsonb,
  notifications         jsonb       not null default '[]'::jsonb,
  created_at            timestamptz not null default now(),
  expires_at            timestamptz not null,
  purge_at              timestamptz,  -- set once resolved/expired; rows are purged after this time
  unique (group_id, duplicate_message_id)
);
create index if not exists approval_requests_due_idx on public.approval_requests (expires_at) where status = 'pending';
create index if not exists approval_requests_group_idx on public.approval_requests (group_id, created_at desc);
create index if not exists approval_requests_purge_idx on public.approval_requests (purge_at) where purge_at is not null;

-- Persistent analysis queue (survives restarts).
create table if not exists public.processing_jobs (
  id            text primary key,
  group_id      bigint      not null,
  message_id    bigint      not null,
  payload       jsonb       not null default '{}'::jsonb,
  status        text        not null default 'pending', -- pending | processing | completed | failed | skipped
  attempts      integer     not null default 0,
  run_after     timestamptz not null default now(),
  locked_at     timestamptz,
  worker_id     text,
  last_error    text,
  result        jsonb,
  duration_ms   integer,
  created_at    timestamptz not null default clock_timestamp(),
  updated_at    timestamptz not null default now(),
  finished_at   timestamptz,
  purge_at      timestamptz,
  unique (group_id, message_id)
);
create index if not exists processing_jobs_runnable_idx on public.processing_jobs (run_after, created_at) where status = 'pending';
create index if not exists processing_jobs_locked_idx on public.processing_jobs (locked_at) where status = 'processing';
create index if not exists processing_jobs_purge_idx on public.processing_jobs (purge_at) where purge_at is not null;

-- Append-only moderation history. Retention is intentionally not automatic.
create table if not exists public.audit_logs (
  id                    bigint generated always as identity primary key,
  group_id              bigint      not null,
  type                  text        not null,
  actor_id              bigint,
  original_message_id   bigint,
  duplicate_message_id  bigint,
  uploader_id           bigint,
  approval_id           text,
  detection_method      text,
  score                 double precision,
  action                text,
  deletion_result       jsonb,
  details               jsonb,
  created_at            timestamptz not null default clock_timestamp()
);
create index if not exists audit_logs_group_idx on public.audit_logs (group_id, created_at desc);

-- Lock the tables away from Supabase's public APIs (no policies = no access for anon/authenticated).
alter table public.groups             enable row level security;
alter table public.users              enable row level security;
alter table public.media_fingerprints enable row level security;
alter table public.approval_requests  enable row level security;
alter table public.processing_jobs    enable row level security;
alter table public.audit_logs         enable row level security;
