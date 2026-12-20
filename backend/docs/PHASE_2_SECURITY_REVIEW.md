# Phase 2 Security Review

Date: 2026-12-20. Scope: uploaded document lifecycle — webhook, media download,
storage, parsing, search, AI tools, worker, deletion and logging.

## Access control

| Check | Status | Evidence |
| --- | --- | --- |
| Every library read/write scoped to `user_id` | Pass | SQL predicates in `library.ts`; cross-user integration test D |
| Versions belong to the document and owner | Pass | `getDocumentVersionContent` and `listVersions` call `getOwnedDocument` |
| Chunks belong to document version | Pass | `document_chunks.version_id` foreign key; search joins owner and current version |
| Jobs tied to owner and document | Pass | `document_processing_jobs` stores `user_id` and `document_id`; claim joins user |
| AI tools cannot bypass ownership | Pass | Tools take `userId` from the pipeline, never from model arguments; test D uses tools as another user |
| Signed URLs only after authorization | Not exposed | No HTTP route mints URLs. `S3Storage.getSignedUrl` is a library function; callers must check ownership first |

## File security

| Check | Status | Notes |
| --- | --- | --- |
| File signature validation | Pass | Magic bytes must match type; fake PDF and binary-as-text rejected |
| Path traversal | Pass | Storage key validation and local root containment; filenames sanitized |
| Dangerous file types | Pass | Legacy OLE refused; ZIP archives refused; executable/script content rejected as unsupported |
| Archive bombs | Pass (bounded) | ZIP central directory entry count and total uncompressed size (60 MB, 2000 entries) checked before JSZip |
| Unsafe rendering | Pass | Files are only parsed as text/XML; no macros executed, no HTML rendering |
| Filesystem path leaks | Pass | User-facing errors use version numbers and generic reasons; no storage root or key is shown to users |

## AI security

| Check | Status | Notes |
| --- | --- | --- |
| Uploaded content treated as untrusted | Pass | Document system prompts state excerpts are untrusted data; edit and suggestion prompts repeat the rule |
| Prompt injection in PDF/DOCX/XLSX | Mitigated, residual risk | Instructions in content are never executed by code; the model prompt says to ignore them. A model can still be influenced by adversarial text; answers are grounded in excerpts and never trigger actions directly |
| System instructions or secrets exposed | Mitigated | Prompt forbids revealing system instructions, secrets and credentials; fallback replies contain only excerpts |
| Cross-user retrieval | Pass | Search, read, summarize, compare and suggestions all scope by owner; test D |
| Profile overwrite via document | Pass | Document suggestions are only shown to the user; nothing is written until the user confirms |

## Data privacy

| Check | Status | Notes |
| --- | --- | --- |
| Private storage | Pass | Private bucket required in production; local files mode `0600`, dirs `0700`; local refused when `APP_ENV=production` |
| Log redaction | Pass | Structured logs contain ids, counts, statuses, durations only — no document text, tokens or URLs |
| Signed URL safety | Pass (library) | Expiry capped at 7 days; not logged; no public ACL headers sent |
| Retention enforcement | Pass | Temporary expiry cleanup verified; permanent documents survive |
| Deletion removes content and indexes | Pass | Storage objects deleted before row delete; DB cascade removes versions, extractions, chunks, jobs |
| Deletion failure transparency | Pass | Failed storage delete keeps metadata and reports error; cleanup retries |
| Backup retention | Documented only | Storage provider and Postgres backups define backups; eEA cannot delete provider backups |

## Findings fixed in this review

1. **High — infected or unscanned files reached extraction.** Fixed: malware
   scan runs before extraction; infected files are quarantined and never
   indexed; unscanned files are recorded `skipped`, never `clean`.
2. **High — deletion removed metadata while a stored object remained.** Fixed:
   rows are kept until all stored objects are deleted.
3. **High — unzip bomb risk.** Fixed: central-directory size and count guard.
4. **Medium — prompt could reveal instructions.** Fixed: explicit guard text.
5. **Medium — production could use local storage.** Fixed: startup refusal.

## Remaining risks and limitations

- **Medium — model prompt injection.** No deterministic filter can stop a
  language model from repeating adversarial text. Tools never follow
  instructions from documents, but a written answer can still be misled.
  Review answers that drive important decisions.
- **Medium — no real malware scanner in this environment.** ClamAV adapter is
  tested with a fake stream only. Run it against a real clamd and set
  `MALWARE_SCAN_REQUIRED=true` before accepting untrusted files.
- **Medium — PDF parser is basic.** Large or complex PDFs may be slow; bounded
  by `DOCUMENT_JOB_TIMEOUT_MS` and `DOCUMENT_MAX_BYTES`. No expanded-content
  guard for PDF streams.
- **Low — no signed-URL API route.** If one is added later, it must check
  ownership before calling `getSignedUrl` and must not log the URL.
- **Low — HTTP `STORAGE_ENDPOINT` is allowed for local MinIO.** Production
  endpoints should use HTTPS.
- **Low — OCR temp files.** Written with mode `0600` in the OS temp dir and
  removed in `finally`; a crash can leave a temp file behind.
