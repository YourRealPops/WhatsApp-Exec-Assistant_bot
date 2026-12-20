# Phase 2 Operations Guide

## Architecture in one view

WhatsApp webhook → API verifies signature → dedupes message → downloads media →
validates type/size/signature → stores original privately → inserts document,
version 1 and extraction job → replies honestly.

Worker loop → recovers stuck jobs → claims queued jobs → downloads version →
malware scan → extraction (with optional OCR) → chunks → marks ready/failed/
quarantined → notifies user → optional profile suggestion in the same notice.

Hourly worker cleanup → deletes expired temporary documents and their files.

## Environment checklist

Required for documents in production:

- `DATABASE_URL`
- `APP_ENV=production`
- `STORAGE_PROVIDER=s3|r2|minio` with bucket, region, access key, secret key and
  endpoint when not AWS
- `META_ACCESS_TOKEN`, `META_APP_SECRET`, `META_VERIFY_TOKEN`, `META_PHONE_NUMBER_ID`

Optional:

- `OCR_PROVIDER=tesseract` with `tesseract` and `pdftoppm` installed
- `MALWARE_SCAN_PROVIDER=clamav` with `CLAMAV_HOST`, `CLAMAV_PORT`,
  `MALWARE_SCAN_REQUIRED=true`
- `LLM_API_KEY` for written answers, comparisons, document editing and profile
  suggestions

See `ENVIRONMENT_CONFIGURATION.md` for all variables.

## Worker behaviour and recovery

- Concurrency: `DOCUMENT_LIBRARY_CONCURRENCY` (default 2, max 5).
- Timeout: `DOCUMENT_JOB_TIMEOUT_MS` (default 120s) fails one attempt.
- Retries: transient errors (storage/database/timeout) retry with exponential
  backoff (30s, 60s, 120s, capped at 5 min) up to `max_attempts` (default 3).
- Terminal states: extraction `failed`, `needs_ocr`, infected quarantine and
  retry exhaustion all send a user message. Retrying attempts send no message.
- Crash recovery: jobs left in `processing` for more than 30 minutes are requeued
  at the next worker tick. After the final attempt they are marked `failed` and
  the document is marked `failed`.
- Graceful shutdown: SIGINT/SIGTERM stops timers and waits up to 10s for an
  in-flight library tick. Unfinished jobs are recovered by stuck-job recovery.
- Export cleanup: hourly cleanup deletes expired temporary documents. Failed
  storage deletes keep metadata and are retried on the next sweep.
- A crash between storage upload and database commit leaves a temporary file in
  storage if the process dies before the cleanup handler runs. It holds no
  database reference and no public URL.

## Failure playbook

| Symptom | Check | Action |
| --- | --- | --- |
| Upload acknowledged, no completion message | Worker logs for `document_processing` events; `document_processing_jobs` status and `attempts` | Confirm worker is running and shares the same `DATABASE_URL` and storage settings |
| Documents stay `processing` | Stuck-job recovery log `worker_stuck_recovered`; job `updated_at` | Wait for the 30-minute threshold or restart the worker; recovery requeues automatically |
| Scanned file says needs OCR | `OCR_PROVIDER` and worker startup log | Set `OCR_PROVIDER=tesseract`, install binaries, restart worker, resend the file |
| "security scanner is unavailable" | `MALWARE_SCAN_PROVIDER` and `MALWARE_SCAN_REQUIRED` | Start clamd and configure it, or set required false to allow explicit `skipped` processing |
| Storage errors | `storage_error` or `deletion_failed` events; bucket permissions | Verify bucket exists, keys are valid, endpoint URL is correct and the key has Get/Put/Delete |
| Expired documents not removed | `deletion_failed` event | Fix storage access; cleanup retries hourly and keeps metadata until deletion succeeds |
| Worker does not start in production | Startup error about storage | Set `STORAGE_PROVIDER=s3|r2|minio` and required `STORAGE_*` values |

## Observability

Structured JSON lines are printed with `component: "documents"` and one of:

`document_received`, `document_rejected`, `document_stored`, `document_duplicate`,
`document_processed`, `document_ocr_required`, `document_processing_failed`,
`document_quarantined`, `malware_scan`, `worker_retry`,
`worker_stuck_recovered`, `storage_error`, `extraction_error`,
`document_expired`, `deletion_failed`.

Fields are ids, statuses, reasons, attempts, counts, byte sizes and durations.
They never include document text, tokens, signed URLs or storage keys.

In-process counters are available from `getDocumentMetrics()` in
`@exec-assistant/documents` (documents received/rejected/processed, OCR
required, malware outcomes, retries, storage errors, expired, failed deletions).

## Data guarantees

- **Soft delete is not used for user deletion.** `deleted_at` exists in the
  schema but the active path removes objects and rows.
- **Logical deletion:** the database row is removed only after every stored
  version object is deleted. A failure keeps the row so a retry can finish.
- **Physical deletion:** the stored object is deleted from local disk or S3
  (versioning or bucket replication, if enabled, may keep provider copies).
- **Backups:** Postgres backups and bucket backups/replication are controlled by
  the provider. eEA cannot delete copies already in backups.
- **Temporary retention:** `retention='temporary'` gets `expires_at`; the hourly
  sweep deletes expired temporary documents. Permanent documents are never
  swept, even if an old `expires_at` value exists.
- **Originals:** version 1 is never overwritten; edits add new versions.

## Cost and capacity notes

- The optional PDF parser loads the whole file in memory (max 16 MB by default).
- OCR page count is capped by `OCR_MAX_PAGES`.
- ZIP expansion is capped at 60 MB and 2000 entries.
- Search uses PostgreSQL `simple` full-text plus substring matching; no extra
  vector database is required at this stage.
