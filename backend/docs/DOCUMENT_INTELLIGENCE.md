# Document Intelligence

## Scope (implemented)

- Inbound WhatsApp documents and images are received, validated, stored
  privately, extracted, chunked and indexed.
- Users can list, search, read, question, summarize, compare, revise (new
  version) and delete documents. Retention can be permanent or temporary.
- Originals are never overwritten. Every revision is a new version.

## Ingestion

1. `parseInboundMessages` (`packages/whatsapp/src/webhook.ts`) extracts
   `media: { id, kind, mimeType, filename, caption }` for `document`/`image`
   messages.
2. `handleInboundMedia` (`apps/api/src/pipeline.ts`):
   - requires `STORAGE_*` / local storage and `META_ACCESS_TOKEN`
   - downloads via `downloadWhatsAppMedia`: Graph API lookup, HTTPS-only URL,
     size checked from `file_size`, `content-length` and actual bytes
   - validates with `validateUpload` (`packages/documents/src/ingest.ts`)
   - chooses retention: user's `user_preferences.document_retention`, or
     permanent when the caption asks to keep it
   - calls `createDocument` and replies with an honest acknowledgement
3. `createDocument`:
   - de-duplicates on `(user_id, source_message_id)`
   - uploads the original to private storage under
     `users/<uid>/documents/<docId>/v1/<safe filename>`
   - inserts `user_documents`, `document_versions` row 1 with sha256 and
     `document_processing_jobs` (`extract`) in one transaction
   - removes the stored file if the transaction fails

## Validation and limits

- Empty files, oversized files (`DOCUMENT_MAX_BYTES`, default 16 MB) rejected.
- Real signature must match the extension/MIME: `%PDF-`, ZIP magic for
  DOCX/XLSX/PPTX, image signatures, OLE magic for legacy Office.
- Legacy `.doc/.xls/.ppt` are recognised but refused with a clear message to
  resend as `.docx/.xlsx/.pptx` or PDF.
- Text files containing NUL bytes are rejected as binary.
- Images require OCR; no OCR vendor is bundled (`needs_ocr` is reported).

## Extraction

`extractDocumentText` (`packages/documents/src/chunk.ts`) supports:

| Type | Extractor | Notes |
| --- | --- | --- |
| TXT, MD, JSON, CSV | plain UTF-8 | BOM stripped, whitespace tidied |
| DOCX | `docx` (JSZip + XML) | paragraphs/tabs/breaks preserved as text |
| XLSX | `xlsx` (JSZip) | shared strings + sheets as tab-separated rows |
| PPTX | `pptx` (JSZip) | slides in numeric order, text per paragraph |
| PDF | `pdf-basic` (zlib + text operators) | works for text-layer PDFs; scanned/image PDFs return `needs_ocr` |
| Images | OCR provider (none bundled) | without provider: `needs_ocr` |

Output is capped at 200,000 characters with a `truncated` metadata flag.
Failures return `status: "failed"` with a reason; they do not crash the job.

## Worker processing

`apps/worker/src/document-library.ts` runs on its own loop:

1. Recover jobs stuck in `processing` for 30 minutes. After the final attempt
   the job and document are marked `failed`.
2. Claim queued jobs with `FOR UPDATE SKIP LOCKED` (bounded by
   `DOCUMENT_LIBRARY_CONCURRENCY`).
3. Download the version from storage, then run the malware scan before any
   parsing. A version records `clean`, `skipped`, `error` or `infected`.
   Infected files are quarantined: no extraction, no chunks, no search, and
   the user is told it failed the security check.
4. Extract (with OCR when configured) inside `DOCUMENT_JOB_TIMEOUT_MS`, then
   call `completeExtractionJob` (extraction + chunks + document `ready`/
   `failed`/`quarantined` + job `done` in one transaction).
5. Notify the user honestly: ready, needs OCR, quarantined, or failed. When an
   LLM is configured, an extracted document may also produce profile
   suggestions in the ready message; nothing is saved until the user confirms.
6. Transient errors retry with exponential backoff up to `max_attempts`; the
   final failure marks the document `failed` and notifies the user.

### Malware scanning

`MALWARE_SCAN_PROVIDER=none` records scans as `skipped` with the reason; it is
never recorded as clean. `MALWARE_SCAN_REQUIRED=true` blocks extraction while
no scanner is available. `MALWARE_SCAN_PROVIDER=clamav` uses clamd INSTREAM on
`CLAMAV_HOST`/`CLAMAV_PORT`. The ClamAV adapter is unit-tested with a fake
stream, not a live daemon.

### OCR

`OCR_PROVIDER=tesseract` reads JPEG, PNG and scanned PDF (pages rasterised with
`pdftoppm`, up to `OCR_MAX_PAGES`). OCR results are stored as extraction text
with extractor `ocr:tesseract` and metadata flags. OCR failures return a clear
`failed` status. With OCR off, scanned files remain `needs_ocr`. Real binaries
were not available for verification here.

## Storage

`@exec-assistant/storage`:

- `LocalStorage`: private directory (`STORAGE_LOCAL_DIR`, default
  `./data/documents`), keys validated against traversal, no signed URLs.
- `S3Storage`: S3-compatible SigV4 PUT/GET/DELETE and presigned GET URLs
  (max 7 days), path-style for custom endpoints (R2/MinIO).
- `createConfiguredStorage`: `STORAGE_PROVIDER=s3|r2|minio` needs bucket,
  region, access key, secret; otherwise local with a startup warning.

Binaries are never served from a public bucket.

## Retention and deletion

- Temporary documents get `expires_at = now + DOCUMENT_TEMP_RETENTION_DAYS`
  (default 7). Permanent documents have no expiry.
- `cleanupExpiredDocuments` runs hourly in the worker and deletes expired
  temporary documents (stored objects for all versions + DB rows).
- `delete_user_document` is two-step: first call asks for confirmation,
  `confirm=true` deletes every version's stored object and cascades rows.
- If a stored object cannot be deleted, metadata is removed and the tool
  reports the failure instead of claiming full success.

## Versioning and editing

- `addDocumentVersion` uploads the new file, inserts the next version with
  `parent_version_id`, optionally stores extraction + chunks, and makes it
  current. Original versions stay intact.
- `update_document` requires `LLM_API_KEY`. It sends the current text and
  profile context to the model with explicit instructions not to invent
  facts, renders the revised text as DOCX/PDF/PPTX through the existing
  generator, validates the generated file, creates a new version and sends
  the file on WhatsApp when delivery succeeds.
- No silent overwrite: the original version and all earlier versions remain.

## Tools

- `list_user_documents`, `search_user_documents`, `get_document_content`
- `ask_document_question` (retrieval-augmented; untrusted-data prompt guard;
  honest extractive fallback without an LLM)
- `summarize_document`, `compare_documents`
- `update_document`, `set_document_retention`, `delete_user_document`

All tools scope queries to the calling user (passed by the pipeline, never by
the model).

## Deletion guarantees

Stored objects for every version are deleted before the database row. If any
storage delete fails, the database record is kept and the error is reported so
the delete or expiry cleanup can be retried. Cleanup is idempotent. Provider
backups are outside eEA control.

## Known limits

- OCR requires local `tesseract`/`pdftoppm`; no cloud OCR vendor is wired.
- PDF extraction is basic; complex encodings or CID fonts may yield little
  text and be reported as `needs_ocr`.
- ClamAV adapter requires a real `clamd`; default policy records scans as
  skipped (never clean) and still extracts unless `MALWARE_SCAN_REQUIRED=true`.
- No pgvector semantic search yet; retrieval uses PostgreSQL full-text search
  plus substring matching.
- Permanent-delete backup retention is governed by the storage provider and
  Postgres backups, not by eEA.

See `PHASE_2_AUDIT.md`, `PHASE_2_SECURITY_REVIEW.md`,
`PHASE_2_INTEGRATION_TESTS.md`, `PHASE_2_OPERATIONS_GUIDE.md` and
`PHASE_2_PRODUCTION_READINESS.md`.
