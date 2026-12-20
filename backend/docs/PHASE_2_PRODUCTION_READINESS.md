# Phase 2 Production Readiness

Date: 2026-12-20.

## Classification

**Ready for controlled staging.**

Not ready for full production sign-off until the staging checks below pass
against real external services and the owner authorizes deployment.

## Acceptance criteria status

Legend: **Tested** = implemented and verified by automated tests against a real
Postgres schema; **Implemented, external unverified** = code and unit tests
exist, real provider not available here; **Partial**; **Not done**.

- [x] WhatsApp document ingestion works end to end — **Tested** with mocked Meta
  media endpoints and a real signed webhook route. Real Meta API not called.
- [x] Secure media downloading is verified — **Tested** for HTTPS, size checks,
  redirect ban, timeout signal, media id validation. Real Graph API unverified.
- [x] File validation works — **Tested** for signature, MIME, size, text/binary,
  legacy Office, ZIP bomb guard.
- [x] Duplicate events handled safely — **Tested** message dedupe, unique
  source message id, unique job constraint.
- [x] Documents stored privately — **Tested** with local storage; S3 adapter
  unit-tested with fake fetch. Real bucket unverified.
- [x] Worker processing and recovery — **Tested** retry, exhaustion, stuck job,
  timeout, graceful shutdown code.
- [x] Supported formats extract correctly — **Tested** TXT/CSV/DOCX/XLSX/PPTX,
  text-layer PDF.
- [x] OCR routing and limitations documented — **Tested** routing and
  `needs_ocr`; Tesseract adapter unit-tested, real binaries unverified.
- [x] Malware scanning policy implemented and documented — **Implemented,
  external unverified**. Default `none` records `skipped`; infected quarantine
  tested with fake scanner; real ClamAV unverified.
- [x] Search reliable and user-isolated — **Tested** phrase, case, multiple
  terms via PostgreSQL FTS/substring and cross-user denial.
- [x] Document Q&A respects ownership and treats content as untrusted —
  **Tested** ownership; untrusted prompt guard in code. LLM answer quality not
  tested.
- [x] Versioning preserves originals — **Tested** original retained, new
  versions, failed and concurrent updates.
- [x] Retention and deletion work — **Tested** temporary expiry, permanent
  survival, honest storage-delete failure, idempotent cleanup, two-step delete.
- [x] Profile-document integration preserves provenance — **Tested** suggestion
  parser/confirmation wording; Phase 1 precedence tests unchanged. No automatic
  profile writes.
- [x] Cross-user access tests pass — **Tested**.
- [x] Existing features continue to work — regression suites run.
- [x] Build passes.
- [x] Typecheck passes.
- [x] Unit tests pass.
- [x] Integration tests pass — 7/7 against isolated schema.
- [x] Migration tests pass — 3/3, schema at migration 13.
- [x] Required documentation complete — audit, security review, integration
  tests, operations guide, readiness, environment configuration, updates.

## Not ready for production until

1. **Real storage bucket test.** Run upload, download, delete, 404, signed URL
   expiry and invalid credentials against the production S3/R2/MinIO bucket.
   Confirm public access is blocked and lifecycle rules do not keep deleted
   objects unexpectedly.
2. **Malware scanner decision.** Either run ClamAV in staging and set
   `MALWARE_SCAN_REQUIRED=true`, or explicitly accept the documented policy
   where unscanned files are marked `skipped` and still extracted.
3. **OCR decision.** Install tesseract/pdftoppm on the worker and test a real
   scanned PDF and JPEG/PNG; or keep OCR off and accept `needs_ocr`.
4. **Real WhatsApp upload test.** Send a real document and image to the staging
   number, confirm download, acknowledgement, worker completion and notification.
5. **LLM test with a key.** Verify written answers, summaries, comparison,
   profile suggestions and document editing, including failure handling.
6. **Production env.** `APP_ENV=production`, S3 storage, `META_ACCESS_TOKEN`,
   `META_APP_SECRET`, `TOKEN_ENCRYPTION_KEY`, `OAUTH_STATE_SECRET` all set.
   No real secrets in the repo or docs.
7. **Owner authorization** before deploy. No deploy or commit was done here.

## Known limitations

- PDF extraction handles text-layer PDFs only; complex fonts/encodings may
  report `needs_ocr`.
- OCR adapter requires local binaries; no cloud OCR vendor is wired.
- `update_document` generates a clean DOCX/PDF/PPTX; it does not preserve
  original styling. It requires `LLM_API_KEY`.
- No semantic/vector search; full-text plus substring only.
- No signed-URL HTTP route. Documents are read through tools or sent on
  WhatsApp.
- SQL row-level security is not enabled; ownership is enforced by SQL
  predicates and covered by tests.
- A process crash between storage upload and database commit can leave an
  unreferenced object in storage.
- Local storage is single-instance only and refused in production mode.

## Recommended next step

Run the staging checks above against real services. Phase 3 research work is
not blocked by code correctness, but it should **not** begin until the owner
accepts the staging results and authorizes Phase 3, because Phase 3 depends on
document retrieval and profile data being reliable in the real environment.
