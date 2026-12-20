# Deployment Guide

No production deployment was performed as part of this work. This page
describes the safe procedure for later deployment.

## Services

- API: Render web service from `backend` (build `pnpm install && pnpm build`,
  start `node apps/api/dist/index.js` or `pnpm start:all`).
- Worker: Render background worker from `backend` (build the same, start
  `node apps/worker/dist/index.js`).
- Database: existing PostgreSQL (`DATABASE_URL`).
- Frontend: Netlify at https://e-cos.site (no changes made in this phase).

## Migrations

Both API and worker call `runMigrations(db)` at boot. Migrations are
append-only and idempotent; they take an advisory lock so concurrent boots are
safe. New migrations in this change are additive only (versions 11 and 12):
no existing table is dropped or altered destructively.

Before deploying, review the new SQL in
`backend/packages/db/src/migrations.ts`. Take a database backup first if the
provider supports it.

## Pre-deploy checklist

1. `cd backend && pnpm install --frozen-lockfile`
2. `pnpm build`
3. `pnpm typecheck`
4. `pnpm test` (set `DATABASE_URL` to run the DB integration tests too)
5. Confirm environment variables (see `ENVIRONMENT_CONFIGURATION.md`):
   - `STORAGE_PROVIDER=s3` and bucket/region/keys, or accept the local
     warning only on a single instance with a persistent disk.
   - `DOCUMENT_MAX_BYTES`, retention and chunk settings.
   - Existing `META_*`, `GOOGLE_*`, `LLM_*`, `OAUTH_STATE_SECRET`,
     `TOKEN_ENCRYPTION_KEY`.
6. Ensure the storage bucket is private and the key has only Get/Put/Delete
   on that bucket.
7. Obtain explicit owner authorization before production deployment.

## Deploy order

1. Back up the database.
2. Deploy API and worker together (migrations run on boot; additive changes
   are compatible with the old application code, so a rolling restart is safe).
3. Check API logs: migration ok, storage provider line, tool/agent startup.
4. Health check: `GET /health` returns `{"status":"ok"}`.
5. Smoke test on a test WhatsApp number: text message, calendar query, upload
   a small PDF, confirm acknowledgement, wait for "ready" message, ask a
   question, delete with confirmation.

## Rollback

- Application code: redeploy the previous Render release. New tables and
  columns are additive, so old code keeps working against the migrated schema.
- Do not drop the new tables unless data loss is intended; they are not read
  by the previous version.
- Storage: files are written under `users/<uid>/documents/...`; the previous
  version never deletes them. Clean up manually only with owner approval.

## Operational notes

- Local storage on Render is lost on redeploy without a persistent disk. Use
  S3-compatible storage in production.
- WhatsApp free-form messages only work inside the 24-hour window; the library
  notification is best-effort and logs a failure without failing the job.
- Generated (not uploaded) documents still use the existing `document_jobs`
  pipeline unchanged.
