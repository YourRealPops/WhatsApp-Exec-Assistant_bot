# Phase 2 Integration Tests

The end-to-end suite is at `apps/api/test/document-lifecycle.test.ts`. It uses
a unique temporary Postgres schema and a private temporary storage directory,
then drops both. It never touches the `public` schema or production data.

## How to run

From `backend/apps/api`:

```
node --import tsx --test test/document-lifecycle.test.ts
```

or `pnpm --filter @exec-assistant/api test:integration` (the test loads
`backend/.env` for `DATABASE_URL` when present; without it, tests skip).

## Scenarios and what is verified

| Scenario | Test | Verified |
| --- | --- | --- |
| A — DOCX upload | "scenario A" | Signed webhook POST accepted, bad signature rejected with 403, media downloaded through mocked Meta endpoints, stored privately, one queued job, honest acknowledgement, worker extraction, chunks, success notification, full-text search, read content, summarize tool, question tool excerpts |
| B — Scanned PDF | "scenario B" | Without OCR: `needs_ocr` stored, document `failed`, accurate user message. With OCR provider: text extracted with `ocr:` extractor, document `ready` |
| C — Duplicate webhook | "scenario C" | Same message id delivered twice creates one document, one job, one inbound message, one acknowledgement |
| D — Cross-user security | "scenario D" | Second user cannot read, search, list versions, download version, change retention, delete or add a version. Tool calls return no documents / not found. Owner's document unaffected |
| E — Worker failure | "scenario E" | Storage outage retries three times with no premature failure message, then fails the document and notifies. Stuck `processing` job recovered after a simulated crash. Corrupt DOCX fails extraction and reports honestly. Infected file is quarantined, not extracted or searchable |
| F — Versioning | "scenario F" | Update creates version 2 with parent, original version bytes still downloadable, search uses new version, failed upload leaves versions intact, two concurrent updates get distinct versions 3 and 4, edit tool refuses without `LLM_API_KEY` |
| G — Retention/delete | "scenario G" | Expired temporary cleanup removes row and file, cleanup idempotent, permanent row with old `expires_at` survives, failed storage delete keeps metadata for retry, two-step delete tool confirms then deletes |

## Unit suites added or extended

- `packages/documents/src/providers.test.ts`: malware policy, ClamAV adapter
  with fake stream, Tesseract provider with fake command runner (image, failure,
  scanned PDF via pdftoppm), startup validation.
- `packages/documents/src/ingest.test.ts`: ZIP bomb guard added.
- `packages/storage/src/storage.test.ts`: production storage refusal, S3 404
  mapping, delete 404, network error, presigned URL cap.
- `packages/whatsapp/src/media.test.ts`: unsafe media id rejection, redirect ban
  and timeout signal, lookup failure.
- `apps/worker/src/profile-suggestions.test.ts`: bounded suggestion parsing,
  confirmation wording, no-LLM no-op.

## Result on 2026-12-20

- Integration suite: 7 tests, 7 pass, 0 fail.
- Migration tests (local DB, isolated schema): 3 pass (fresh schema reaches
  migration 13, upgrade path, rollback-safe re-run).
- Unit suites: documents 36 pass, storage 8 pass, whatsapp 22 pass, worker 19
  pass; profiles, db, api, calendar suites pass with `pnpm test`.

## Not covered by automated tests

- Real Meta media download (Graph API) and real WhatsApp delivery.
- Real S3/R2/MinIO bucket. S3 client is tested with an injected fetch.
- Real clamd and real tesseract/pdftoppm binaries.
- Database outage during a job (error handling is reviewed, not simulated).
- Full LLM answers and LLM document editing (no LLM key in the test run).
- Browser/frontend flows (no frontend change).
