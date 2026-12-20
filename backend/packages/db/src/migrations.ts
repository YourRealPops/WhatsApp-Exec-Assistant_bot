import type { Db } from "./client.js";

/**
 * Migrations are append-only: never edit an applied entry, add a new one.
 * The runner takes a Postgres advisory lock inside one transaction, so the
 * API and the worker booting at the same time is safe.
 */
const MIGRATIONS: string[] = [
  `
  create table if not exists users (
    id uuid primary key default gen_random_uuid(),
    phone text not null unique,
    name text,
    timezone text not null default 'UTC',
    created_at timestamptz not null default now()
  );

  create table if not exists messages (
    id text primary key,
    user_id uuid not null references users(id) on delete cascade,
    direction text not null check (direction in ('inbound', 'outbound')),
    body text not null,
    channel text not null default 'whatsapp',
    created_at timestamptz not null default now()
  );
  create index if not exists messages_user_created_idx
    on messages (user_id, created_at desc, id desc);

  create table if not exists calendar_accounts (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null unique references users(id) on delete cascade,
    provider text not null default 'google',
    access_token text not null,
    refresh_token text,
    expires_at timestamptz,
    calendar_id text not null default 'primary',
    synced_at timestamptz,
    created_at timestamptz not null default now()
  );

  create table if not exists events (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    external_id text not null,
    title text not null,
    start_at timestamptz not null,
    end_at timestamptz not null,
    location text,
    description text,
    status text not null default 'confirmed',
    updated_at timestamptz not null default now(),
    unique (user_id, external_id)
  );
  create index if not exists events_user_start_idx on events (user_id, start_at);

  create table if not exists reminders (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    event_id uuid references events(id) on delete cascade,
    offset_minutes int,
    fire_at timestamptz not null,
    note text not null default '',
    status text not null default 'pending'
      check (status in ('pending', 'sending', 'sent', 'failed')),
    attempts int not null default 0,
    last_error text,
    sent_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (event_id, offset_minutes)
  );
  create index if not exists reminders_pending_idx
    on reminders (fire_at) where status = 'pending';
  create index if not exists reminders_user_idx on reminders (user_id, fire_at);
  create unique index if not exists reminders_adhoc_uniq
    on reminders (user_id, fire_at, note) where event_id is null;
  `,
  `
  -- Reminder alarms: ring the user's phone with a spoken reminder in addition
  -- to the WhatsApp message. The alarm flag marks which rows get a call; the
  -- ladder stays message-only unless a row opts in.
  alter table reminders
    add column if not exists alarm boolean not null default false,
    add column if not exists called_at timestamptz,
    add column if not exists call_sid text,
    add column if not exists call_error text;
  `,
  `
  -- A dead Google grant must become visible: the worker flags the account,
  -- stops syncing it and asks the user to reconnect. Cleared on reconnect.
  alter table calendar_accounts
    add column if not exists reauth_required_at timestamptz;
  `,
  `
  -- All-day events are dates, not instants: keep them off the 15/10/5/0
  -- ladder and let lists print "All day" instead of a clock time.
  alter table events
    add column if not exists all_day boolean not null default false;
  `,
  `
  -- ECOS opens with "can I know your name and designation?": keep both so
  -- every later reply can address the user by name until they change it.
  alter table users add column if not exists designation text;
  `,
  `
  -- A visible connection: which Google account, exactly what it granted, when
  -- it was linked and why the last sync failed (if it did).
  alter table calendar_accounts
    add column if not exists account_email text,
    add column if not exists scopes text[] not null default '{}',
    add column if not exists connected_at timestamptz,
    add column if not exists last_sync_error text;

  -- Reschedule proposals. ECOS never writes to Google on the model's say-so:
  -- it stores the exact intended change, asks, and executes only an approved
  -- proposal. payload_hash is the integrity check for "exactly what was
  -- approved is exactly what runs".
  create table if not exists proposals (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    kind text not null default 'reschedule'
      check (kind in ('reschedule')),
    payload jsonb not null,
    payload_hash text not null,
    status text not null default 'pending'
      check (status in ('pending', 'approved', 'rejected', 'expired',
                        'executing', 'succeeded', 'failed')),
    expires_at timestamptz not null,
    created_at timestamptz not null default now(),
    decided_at timestamptz,
    executed_at timestamptz,
    provider_result jsonb,
    error text
  );
  create index if not exists proposals_user_pending_idx
    on proposals (user_id, status, expires_at);
  create index if not exists proposals_expiry_idx
    on proposals (expires_at) where status = 'pending';

  -- Every transition, with a timestamp (masked, no message bodies).
  create table if not exists proposal_events (
    id bigserial primary key,
    proposal_id uuid not null references proposals(id) on delete cascade,
    from_status text,
    to_status text not null,
    detail text,
    created_at timestamptz not null default now()
  );
  create index if not exists proposal_events_proposal_idx
    on proposal_events (proposal_id, created_at);

  -- Single-use web actions (disconnect): a signed link can be replayed, a
  -- nonce can only be spent once.
  create table if not exists used_nonces (
    nonce text primary key,
    used_at timestamptz not null default now()
  );
  `,
  `
  -- Cancelling an event is a proposal too, so the kind check has to allow it
  -- as well as a reschedule. Dropped by name so both a fresh schema and an
  -- existing one end up with exactly the same constraint.
  alter table proposals drop constraint if exists proposals_kind_check;
  alter table proposals add constraint proposals_kind_check
    check (kind in ('reschedule', 'cancellation'));
  `,
  `
  -- The last calendar listing a user was shown. "Remove the 9 PM one" and
  -- "move the second meeting" refer to these rows, not to a guessed first
  -- search result: each listing replaces the previous one, and the stable
  -- Google event id is what a proposal ends up storing. focused_at records
  -- the event a proposal last pointed at, so "it" has one safe antecedent.
  create table if not exists event_references (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    position int not null,
    external_id text not null,
    title text not null,
    start_at timestamptz not null,
    end_at timestamptz not null,
    listed_at timestamptz not null default now(),
    focused_at timestamptz
  );
  create index if not exists event_references_user_idx
    on event_references (user_id, position);
  `,
  `
  -- Freshness-aware calendar sync. next_sync_at is when this account is next
  -- due (successful sync = now + interval, failure = backoff). sync_lock_at
  -- is claimed before a sync so two workers can never fetch the same account
  -- at once. sync_token is Google's incremental sync token; null means the
  -- next fetch is a full window sync.
  alter table calendar_accounts
    add column if not exists sync_token text,
    add column if not exists next_sync_at timestamptz,
    add column if not exists sync_lock_at timestamptz,
    add column if not exists sync_attempts int not null default 0;

  create index if not exists calendar_accounts_due_idx
    on calendar_accounts (next_sync_at) where reauth_required_at is null;
  `,
  `
  -- Asynchronous document generation. The payload is a snapshot of the
  -- calendar data the request was answered with, so a job can never render
  -- stale or fabricated events. request_message_id makes a webhook retry
  -- idempotent; the unique index is the duplicate guard.
  create table if not exists document_jobs (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    request_message_id text not null unique,
    kind text not null check (kind in ('pdf', 'docx', 'pptx')),
    title text not null,
    payload jsonb not null,
    status text not null default 'queued'
      check (status in ('queued', 'generating', 'uploading', 'sent', 'failed')),
    attempts int not null default 0,
    max_attempts int not null default 3,
    next_attempt_at timestamptz,
    error text,
    wa_media_id text,
    wa_message_id text,
    created_at timestamptz not null default now(),
    started_at timestamptz,
    completed_at timestamptz,
    updated_at timestamptz not null default now()
  );
  create index if not exists document_jobs_queue_idx
    on document_jobs (next_attempt_at) where status = 'queued';
  create index if not exists document_jobs_user_idx
    on document_jobs (user_id, created_at desc);
  `,
  `
  -- Phase 1: user intelligence. Structured personal and professional profile
  -- facts, kept separate from conversation history and document extracts.
  -- Provenance (source, confirmed, confirmed_at) lets service code protect
  -- user-confirmed facts from being overwritten by older extracted data.
  create table if not exists user_profiles (
    user_id uuid primary key references users(id) on delete cascade,
    full_name text,
    preferred_name text,
    email text,
    country text,
    location text,
    timezone text,
    language text,
    communication_preferences jsonb not null default '{}'::jsonb,
    profession text,
    industry text,
    career_objectives text,
    business_interests text,
    salary_expectation text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );

  create table if not exists profile_facts (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    category text not null,
    key text not null,
    value text not null,
    source text not null default 'user'
      check (source in ('user', 'conversation', 'document', 'inferred')),
    confirmed boolean not null default false,
    confirmed_at timestamptz,
    document_id uuid,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (user_id, category, key)
  );
  create index if not exists profile_facts_user_idx
    on profile_facts (user_id, category);

  create table if not exists professional_experience (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    organization text not null,
    role text not null,
    start_date text not null default '',
    end_date text,
    is_current boolean not null default false,
    description text,
    source text not null default 'user'
      check (source in ('user', 'conversation', 'document', 'inferred')),
    confirmed boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (user_id, organization, role, start_date)
  );

  create table if not exists professional_education (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    institution text not null,
    qualification text not null,
    field text,
    start_date text not null default '',
    end_date text,
    description text,
    source text not null default 'user'
      check (source in ('user', 'conversation', 'document', 'inferred')),
    confirmed boolean not null default false,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (user_id, institution, qualification, start_date)
  );

  create table if not exists professional_skills (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    name text not null,
    level text,
    source text not null default 'user'
      check (source in ('user', 'conversation', 'document', 'inferred')),
    confirmed boolean not null default false,
    created_at timestamptz not null default now(),
    unique (user_id, name)
  );

  create table if not exists user_preferences (
    user_id uuid primary key references users(id) on delete cascade,
    research_frequency text,
    notification_frequency text,
    document_retention text not null default 'temporary'
      check (document_retention in ('temporary', 'permanent')),
    monitored_subjects text[] not null default '{}',
    preferred_opportunities text[] not null default '{}',
    updated_at timestamptz not null default now()
  );

  create table if not exists user_interests (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    topic text not null,
    kind text not null default 'interest',
    source text not null default 'user'
      check (source in ('user', 'conversation', 'document', 'inferred')),
    created_at timestamptz not null default now(),
    unique (user_id, topic)
  );
  `,
  `
  -- Phase 2: personal document library. Binaries live in private object
  -- storage (storage_key); Postgres keeps metadata, versions, extracted text,
  -- search chunks and processing jobs. Originals are never overwritten: every
  -- revision is a new document_versions row.
  create table if not exists user_documents (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    title text not null,
    filename text not null,
    mime_type text not null,
    size_bytes bigint not null,
    doc_type text,
    purpose text,
    retention text not null default 'temporary'
      check (retention in ('temporary', 'permanent')),
    expires_at timestamptz,
    status text not null default 'uploaded'
      check (status in ('uploaded', 'processing', 'ready', 'failed', 'expired', 'deleted')),
    error text,
    current_version_id uuid,
    source text not null default 'whatsapp',
    source_message_id text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    deleted_at timestamptz
  );
  create unique index if not exists user_documents_source_msg_idx
    on user_documents (user_id, source_message_id)
    where source_message_id is not null;
  create index if not exists user_documents_user_idx
    on user_documents (user_id, created_at desc);
  create index if not exists user_documents_expiry_idx
    on user_documents (expires_at)
    where retention = 'temporary' and status not in ('expired', 'deleted');

  create table if not exists document_versions (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references user_documents(id) on delete cascade,
    version int not null check (version > 0),
    parent_version_id uuid references document_versions(id) on delete set null,
    filename text not null,
    mime_type text not null,
    size_bytes bigint not null,
    storage_key text not null,
    sha256 text,
    change_description text,
    created_by text not null default 'user',
    created_at timestamptz not null default now(),
    unique (document_id, version)
  );
  create index if not exists document_versions_doc_idx
    on document_versions (document_id, version desc);

  create table if not exists document_extractions (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references user_documents(id) on delete cascade,
    version_id uuid not null references document_versions(id) on delete cascade,
    text_content text not null default '',
    metadata jsonb not null default '{}'::jsonb,
    extractor text not null,
    status text not null default 'done'
      check (status in ('done', 'needs_ocr', 'failed')),
    error text,
    created_at timestamptz not null default now(),
    unique (version_id)
  );

  create table if not exists document_chunks (
    id uuid primary key default gen_random_uuid(),
    document_id uuid not null references user_documents(id) on delete cascade,
    version_id uuid not null references document_versions(id) on delete cascade,
    chunk_index int not null,
    content text not null,
    created_at timestamptz not null default now(),
    unique (version_id, chunk_index)
  );
  create index if not exists document_chunks_doc_idx
    on document_chunks (document_id, version_id);
  create index if not exists document_chunks_fts_idx
    on document_chunks using gin (to_tsvector('simple', content));

  create table if not exists document_processing_jobs (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references users(id) on delete cascade,
    document_id uuid not null references user_documents(id) on delete cascade,
    version_id uuid not null references document_versions(id) on delete cascade,
    kind text not null default 'extract' check (kind in ('extract', 'cleanup')),
    status text not null default 'queued'
      check (status in ('queued', 'processing', 'done', 'failed')),
    attempts int not null default 0,
    max_attempts int not null default 3,
    next_attempt_at timestamptz,
    error text,
    created_at timestamptz not null default now(),
    started_at timestamptz,
    completed_at timestamptz,
    updated_at timestamptz not null default now(),
    unique (document_id, version_id, kind)
  );
  create index if not exists document_processing_jobs_queue_idx
    on document_processing_jobs (next_attempt_at) where status = 'queued';
  `,
  `
  -- Phase 2 stabilization: malware scan state per document version and a
  -- quarantined document status so infected files are never extracted or
  -- exposed to AI tools. Additive only.
  alter table document_versions
    add column if not exists malware_status text not null default 'pending'
      check (malware_status in ('pending', 'clean', 'infected', 'skipped', 'error')),
    add column if not exists malware_detail text,
    add column if not exists malware_scanned_at timestamptz;

  alter table user_documents drop constraint if exists user_documents_status_check;
  alter table user_documents add constraint user_documents_status_check
    check (status in ('uploaded', 'processing', 'ready', 'failed', 'expired', 'deleted', 'quarantined'));
  `,
];

export const MIGRATION_COUNT = MIGRATIONS.length;

export async function runMigrations(
  db: Db,
  opts: { upTo?: number } = {}
): Promise<void> {
  // `upTo` exists so integration tests can build the previous schema and then
  // prove the upgrade path. Production always applies every migration.
  const limit = Math.min(opts.upTo ?? MIGRATIONS.length, MIGRATIONS.length);
  await db.begin(async (tx) => {
    // Serialises concurrent migrators (API + worker booting together).
    await tx`select pg_advisory_xact_lock(727272)`;
    await tx`
      create table if not exists schema_migrations (
        version int primary key,
        applied_at timestamptz not null default now()
      )`;
    const applied = await tx`select version from schema_migrations`;
    const done = new Set(applied.map((r) => Number(r.version)));
    for (let i = 0; i < limit; i++) {
      const version = i + 1;
      if (done.has(version)) continue;
      await tx.unsafe(MIGRATIONS[i]);
      await tx`insert into schema_migrations (version) values (${version})`;
    }
  });
}
