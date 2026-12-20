# Database Design

PostgreSQL via `postgres.js`. Migrations are append-only in
`backend/packages/db/src/migrations.ts`. `runMigrations` takes an advisory lock
in one transaction, so API and worker can boot together safely.

## Existing tables (migrations 1–10)

- `users` (id, phone unique, name, designation, timezone, created_at)
- `messages` (id = Meta message id, user_id, direction, body, channel, created_at)
- `calendar_accounts` (encrypted tokens, scopes, sync cursor, reauth flag)
- `events` (user calendar copy, external_id unique per user, all_day)
- `reminders` (event ladder and ad-hoc reminders, alarm call state)
- `proposals`, `proposal_events` (approve/reject/reschedule/cancel workflow)
- `used_nonces` (single-use web actions)
- `event_references` (last calendar listing context)
- `document_jobs` (asynchronous generated PDF/DOCX/PPTX delivery)

## Phase 1 migration (version 11): User intelligence

All tables own rows by `user_id uuid references users(id) on delete cascade`.

| Table | Key columns | Notes |
| --- | --- | --- |
| `user_profiles` | `user_id` PK, `full_name`, `preferred_name`, `email`, `country`, `location`, `timezone`, `language`, `communication_preferences jsonb`, `profession`, `industry`, `career_objectives`, `business_interests`, `salary_expectation`, timestamps | Scalar structured fields. `users.name` is kept in step with preferred/full name for the assistant prompt. |
| `profile_facts` | `id` PK, `user_id`, `category`, `key`, `value`, `source` check (`user`, `conversation`, `document`, `inferred`), `confirmed`, `confirmed_at`, `document_id`, timestamps | `unique (user_id, category, key)`. Provenance protects user-confirmed facts. Index `(user_id, category)`. |
| `professional_experience` | `id`, `user_id`, `organization`, `role`, `start_date`, `end_date`, `is_current`, `description`, `source`, `confirmed` | `unique (user_id, organization, role, start_date)`. |
| `professional_education` | `id`, `user_id`, `institution`, `qualification`, `field`, `start_date`, `end_date`, `description`, `source`, `confirmed` | `unique (user_id, institution, qualification, start_date)`. |
| `professional_skills` | `id`, `user_id`, `name`, `level`, `source`, `confirmed` | `unique (user_id, name)`. |
| `user_preferences` | `user_id` PK, `research_frequency`, `notification_frequency`, `document_retention` check (`temporary`, `permanent`), `monitored_subjects text[]`, `preferred_opportunities text[]` | Defaults used by ingestion and later phases. |
| `user_interests` | `id`, `user_id`, `topic`, `kind`, `source` | `unique (user_id, topic)`. |

### Provenance rule

`packages/profiles/src/logic.ts` (`shouldReplaceFact`) and the SQL upsert in
`saveProfileFact` both enforce: a `source = 'user'` fact (confirmed) is never
replaced by `conversation`, `document` or `inferred` data. A new `user` value
always replaces.

## Phase 2 migration (version 12): Document intelligence

| Table | Key columns | Notes |
| --- | --- | --- |
| `user_documents` | `id`, `user_id`, `title`, `filename`, `mime_type`, `size_bytes bigint`, `doc_type`, `purpose`, `retention` check (`temporary`, `permanent`), `expires_at`, `status` check (`uploaded`, `processing`, `ready`, `failed`, `expired`, `deleted`), `error`, `current_version_id`, `source`, `source_message_id`, timestamps | Unique partial index on `(user_id, source_message_id)` prevents duplicate ingestion of one WhatsApp message. Indexes on `(user_id, created_at desc)` and expiry. |
| `document_versions` | `id`, `document_id`, `version`, `parent_version_id`, `filename`, `mime_type`, `size_bytes`, `storage_key`, `sha256`, `change_description`, `created_by`, `created_at` | `unique (document_id, version)`. Originals are never overwritten; each revision is a new row with a parent. |
| `document_extractions` | `id`, `document_id`, `version_id` unique, `text_content`, `metadata jsonb`, `extractor`, `status` check (`done`, `needs_ocr`, `failed`), `error` | One extraction per version. |
| `document_chunks` | `id`, `document_id`, `version_id`, `chunk_index`, `content` | `unique (version_id, chunk_index)`. GIN index on `to_tsvector('simple', content)` for search. |
| `document_processing_jobs` | `id`, `user_id`, `document_id`, `version_id`, `kind` (`extract`, `cleanup`), `status` (`queued`, `processing`, `done`, `failed`), `attempts`, `max_attempts`, `next_attempt_at`, `error`, timestamps | `unique (document_id, version_id, kind)` for idempotency. Partial queue index on `next_attempt_at where status = 'queued'`. |

### Ownership and deletion

- Repositories in `packages/profiles/src/service.ts` and
  `packages/documents/src/library.ts` always include `user_id = $user` in
  reads, updates and deletes.
- Deleting a document removes stored objects for every version and deletes the
  `user_documents` row; versions, extractions, chunks and jobs cascade.
- PostgreSQL row-level security is **not** enabled yet; ownership is enforced
  in the service layer. RLS can be added later without changing the schema.

## Indexes and integrity

- Foreign keys cascade for all user-owned rows.
- Text search uses `simple` dictionaries so names and identifiers match.
- `size_bytes` is `bigint`; application views coerce it to `number`.

## Migration verification

`packages/db/src/migrations.test.ts` proves: a fresh schema applies all
migrations, an upgrade from version 8 keeps data, and re-running is idempotent.
The integration tests require `DATABASE_URL`; they skip when it is unset.
