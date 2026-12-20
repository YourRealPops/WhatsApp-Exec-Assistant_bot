# Phase 2 Technical Audit

Date: 2026-12-20. Scope: Phase 2 Document Intelligence and its integration with
Phase 1 profiles, WhatsApp, API, database and worker. This audit was done by
reading the code before changes, then verified by the tests listed at the end.

## Existing implementation (before stabilization)

- Migration 12 tables: `user_documents`, `document_versions`,
  `document_extractions`, `document_chunks`, `document_processing_jobs`.
- `@exec-assistant/storage`: local private directory and S3-compatible SigV4
  storage with presigned GET URLs.
- `@exec-assistant/documents`: upload validation, text extraction (TXT/CSV,
  DOCX, XLSX, PPTX, basic PDF), chunking, library service (create, list, read,
  search, retention, delete, cleanup, versioning, job claim/complete/fail).
- WhatsApp webhook parsing for document/image media and secure Graph API
  download.
- API pipeline `handleInboundMedia`: download, validate, store, queue job,
  acknowledge honestly.
- Worker `document-library`: claim jobs, extract, index, notify, retry with
  backoff, stuck-job recovery, hourly expiry cleanup.
- Nine document AI tools in `apps/api/src/document-tools.ts`.
- Phase 1 provenance rule in `@exec-assistant/profiles`.

## Verified working before changes

- Build, typecheck, unit tests and local migration upgrade tests passed.
- Duplicate WhatsApp message ids are deduplicated by the `messages` primary key
  before any media work.
- `validateUpload` checks real magic bytes, size, text/binary mismatch and
  legacy Office formats.
- Storage keys are traversal-safe, local files are private, S3 requests are
  signed without exposing the secret.
- Library SQL scopes every read/write to `user_id`.
- User confirmed profile facts cannot be overwritten by document/inferred
  values (logic and SQL upsert).

## Defects and gaps found

### High

1. **Malware scanning missing.** No provider interface, no scan state, no
   quarantine path. Any uploaded file went straight to extraction.
2. **Deletion could hide stored files.** `deleteDocument` deleted the database
   rows even when a storage `delete` failed, then threw. Expired cleanup then
   lost the record needed to retry.
3. **Concurrent document edits could collide.** `addDocumentVersion` read the
   max version outside a transaction and uploaded before inserting. Two edits
   could pick the same version number or overwrite the same storage key.
4. **No per-job processing timeout.** A hung parser or OCR call could hold a
   worker slot forever; stale recovery only ran after 30 minutes.
5. **Retry exhaustion gave the user no message, and stuck-job exhaustion did
   not mark the document failed.** A crashed worker could leave a document in
   `processing` forever.
6. **Production storage was not enforced.** `APP_ENV=production` could start
   with local single-instance storage and lose uploads across instances.
7. **Media download had no timeout and followed redirects.** A slow or
   redirected response was not bounded.

### Medium

8. **Archive bombs.** DOCX/XLSX/PPTX are ZIP files; decompression size was not
   checked before JSZip read them.
9. **No OCR adapter.** Interface existed only, so scanned files stayed
   unreadable with no way to enable OCR through configuration.
10. **Profile-document integration was absent.** Uploaded CVs did not produce
    profile suggestions, and no conflict presentation existed.
11. **Observability was plain text only.** No structured events or counters
    for received/rejected/processed/OCR/failed/quarantine/retry/expiry events.
12. **Search isolation and quality had no database tests.** Unit tests did not
    cover search or cross-user access.

### Low

13. S3 request errors were not mapped to a clear timeout message.
14. Local storage directory mode was not restricted to `0700`.
15. Prompt guard did not explicitly forbid revealing system instructions or
    secrets.

## Recommended corrections (implemented in this stabilization)

- Add provider abstractions and adapters for malware scanning and OCR, with
  explicit configuration and policy (`packages/documents/src/malware.ts`,
  `ocr.ts`).
- Add migration 13 (additive): malware columns on `document_versions` and
  `quarantined` document status.
- Worker scans before extraction, quarantines infected files, enforces job
  timeouts, sends terminal failure notifications, and fixes stuck-job status.
- Deletion removes stored objects before database rows; failures keep metadata
  so cleanup can retry.
- Version creation locks the document row in the transaction; uploads are
  cleaned up on failure.
- Media download adds timeout, redirect ban, media id validation.
- ZIP central directory size/entry guard before decompression.
- Production storage validation and S3 timeout/endpoint checks.
- Structured logs and in-process counters, no file contents or secrets.
- Profile suggestions from extracted text are presented to the user only;
  nothing is saved automatically.

## Dependencies and configuration requirements

- No new runtime dependency was added. Malware scanning uses a TCP connection to
  clamd; OCR uses local `tesseract` and `pdftoppm` binaries. Both adapters are
  unit-tested with injected fakes, not against live services.
- Production storage needs `STORAGE_*` (S3/R2/MinIO) and `APP_ENV=production`.
- Optional: `OCR_PROVIDER=tesseract`, `MALWARE_SCAN_PROVIDER=clamav`.
- External credentials not available in this environment: real S3 bucket,
  clamd daemon, tesseract/pdftoppm binaries, OCR vendor key (not used).
