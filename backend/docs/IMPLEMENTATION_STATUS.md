# Implementation Status

Last updated: 2026-12-20 (Phase 2 stabilization). Honest status per phase.
Only Phases 0–2 are implemented; Phases 3–8 are not started.

## Phase 0 — Audit and baseline

- Baseline before changes: `pnpm typecheck`, `pnpm build`, `pnpm test` all
  passed (API 77 tests, plus package suites; DB integration tests skipped
  without `DATABASE_URL`).
- Existing security mechanisms preserved (webhook signature, OAuth state,
  encrypted tokens, signed links, nonces, proposals, dedupe, redaction).
- Fixed: `.env.example` had a filled-in `OAUTH_STATE_SECRET` (line 77) and a
  duplicate entry; replaced with one placeholder line.
- Fixed: upgrade-path test now uses a fixed previous migration version (8)
  instead of `MIGRATION_COUNT - 2`, so it stays valid as migrations append.
- Architectural risks found: local single-process assumptions in dev; OCR and
  semantic search not present; Render storage must be configured.

## Phase 1 — User intelligence: IMPLEMENTED

Implemented:

- Migration 11: `user_profiles`, `profile_facts`,
  `professional_experience`, `professional_education`,
  `professional_skills`, `user_preferences`, `user_interests`.
- New package `@exec-assistant/profiles` (types, validation/precedence logic,
  service with ownership checks on every query).
- Provenance rule: user facts/confirmed facts are not overwritten by
  document/inferred data; a newer user statement always wins.
- AI tools: `get_user_profile`, `update_user_profile`, `save_profile_fact`,
  `list_profile_preferences`, `update_professional_experience`,
  `update_user_interests`, `delete_profile_fact`.
- System prompt guidance; no-LLM fallback for profile questions and document
  listing.
- `FEATURE_PROFILES_ENABLED` flag.

Tests: 11 passing unit tests in `packages/profiles/src/profiles.test.ts`
(precedence, provenance save, overwrite protection, correction, ownership on
delete, validation, topics, timezone).

Not done in this phase: conversational profile extraction from arbitrary
chat without an LLM (fallback supports explicit name/designation only);
confirmation flow is via AI prompt/instructions, not a separate UI.

## Phase 2 — Document intelligence: STABILIZED (ready for controlled staging)

Stabilization added on 2026-12-20:

- Migration 13 (additive): malware scan columns on `document_versions`;
  `quarantined` document status.
- Malware scan abstraction (`NoopMalwareScanner`, `ClamAvScanner`, policy
  `MALWARE_SCAN_REQUIRED`). Worker scans before extraction; infected files are
  quarantined and never indexed; unscanned files are recorded `skipped`, not
  clean. Real ClamAV not verified.
- OCR provider abstraction with `TesseractOcrProvider` (JPEG/PNG/scanned PDF via
  `pdftoppm`). Real binaries not verified; without configuration `needs_ocr`
  is retained.
- Worker hardening: hard job timeout, retry exhaustion and stuck-job status
  fixed, terminal failure notifications, graceful shutdown wait.
- Deletion integrity: stored files are deleted before database rows; failed
  delete keeps metadata for retry. Cleanup stays idempotent.
- Versioning concurrency: document row locked; failed upload cleaned up;
  original versions retained; `getDocumentVersionContent` added.
- Media download: timeout, redirect ban, media id validation.
- Storage: production refuses local/missing storage; S3 request timeout and
  endpoint checks; local dirs mode 0700.
- ZIP archive-bomb guard (entry count and total uncompressed size).
- Profile-document integration: uploaded document text can produce profile
  suggestions shown to the user in the completion notice. Nothing is saved
  without user confirmation; confirmed facts stay protected.
- Structured JSON document events and counters (`observability.ts`).
- End-to-end integration tests for scenarios A–G in
  `apps/api/test/document-lifecycle.test.ts` (7/7 pass against an isolated
  Postgres schema).
- New docs: `PHASE_2_AUDIT.md`, `PHASE_2_SECURITY_REVIEW.md`,
  `PHASE_2_INTEGRATION_TESTS.md`, `PHASE_2_OPERATIONS_GUIDE.md`,
  `PHASE_2_PRODUCTION_READINESS.md`.

Implemented earlier:

- Migration 12: `user_documents`, `document_versions`,
  `document_extractions`, `document_chunks` (GIN full-text index),
  `document_processing_jobs`.
- New package `@exec-assistant/storage`: `DocumentStorage` interface,
  `LocalStorage` (private dir, traversal-safe, no URLs), `S3Storage`
  (SigV4 PUT/GET/DELETE + presigned GET), `createConfiguredStorage`.
- Document validation (`validateUpload`) with real magic-byte checks, size
  limits, binary/text mismatch rejection, legacy Office refusal.
- Text extraction (`extractDocumentText`) for TXT/CSV/MD, DOCX, XLSX, PPTX,
  basic text-layer PDF; `needs_ocr` for scanned PDFs/images; failure reporting
  for corrupt files. Chunking with overlap (`chunkText`).
- WhatsApp parser extended for document/image media (`InboundMessage.media`)
  and secure media download (`downloadWhatsAppMedia`: HTTPS only, size cap
  before and after).
- Pipeline media ingestion (`handleInboundMedia`): download → validate →
  store privately → queue extraction → honest acknowledgement with retention
  policy; permanent intent from caption or user preference.
- Library service (`packages/documents/src/library.ts`): duplicate guard on
  source message id, owner-scoped reads, versioning, search, retention,
  deletion, expiry cleanup, processing job claim/complete/retry.
- Worker library loop (`apps/worker/src/document-library.ts`): extraction,
  chunk indexing, user notification, retry with backoff, stuck-job recovery,
  hourly expired-document cleanup.
- AI tools: `list_user_documents`, `search_user_documents`,
  `get_document_content`, `ask_document_question`, `summarize_document`,
  `compare_documents`, `update_document`, `set_document_retention`,
  `delete_user_document` (two-step confirm).
- Editing creates a new version (original preserved), validates the generated
  file and delivers it on WhatsApp; requires `LLM_API_KEY`.
- Characterisation: prompt injection guard for document excerpts.

Tests: documents 36 passing (validation, signatures, extraction, ZIP bomb
guard, malware policy/ClamAV adapter, Tesseract OCR adapter); storage 8
passing; whatsapp 22 passing; worker 19 passing (including profile suggestion
parser); profiles 11 passing; migration tests pass against the real DB (3/3,
schema at migration 13); end-to-end integration suite 7/7 passing against an
isolated postgres schema (see `PHASE_2_INTEGRATION_TESTS.md`).

Not done / limitations:

- OCR adapter requires local `tesseract`/`pdftoppm`; it was not run against
  real binaries here. Scanned files still report `needs_ocr` when OCR is off.
- Malware ClamAV adapter was not run against a real clamd. Default policy
  records scans as `skipped` and still extracts; set `MALWARE_SCAN_REQUIRED=true`
  to block when no scanner is available.
- No pgvector semantic retrieval (PostgreSQL full-text + substring only).
- No document download-from-library link/page; `getSignedUrl` exists on the
  storage interface but no API route exposes it.
- S3/R2/MinIO storage is unit-tested with a fake fetch, not against a real
  bucket; real Meta WhatsApp media download not tested.
- Integration tests cover the DOCX upload journey with mocked Meta media
  endpoints; LLM editing was only checked for its no-key refusal.
- `update_document` loses rich original formatting (renders a clean DOCX/PDF/
  PPTX from the revised plain text), not a format-preserving editor.
- Database outage during a job is reviewed, not simulated in tests.

## Phases 3–8: NOT IMPLEMENTED

- Phase 3 Research: not started (design in `RESEARCH_AND_OPPORTUNITIES.md`).
- Phase 4 Opportunities: not started (design in same doc).
- Phase 5 Application preparation: not started (design in
  `APPLICATION_WORKFLOW.md`).
- Phase 6 Approval/submission: not started. No submission capability exists.
- Phase 7 Proactive intelligence: not started.
- Phase 8 Production hardening: not started beyond existing mechanisms;
  no deployment performed.

## Required human configuration

- Production storage: S3-compatible bucket + `STORAGE_*` variables (API and
  worker), and `APP_ENV=production`. Local storage is refused in production.
- Optional OCR: `OCR_PROVIDER=tesseract` with `tesseract` and `pdftoppm`
  installed on the worker host.
- Optional malware scanning: `MALWARE_SCAN_PROVIDER=clamav` with `CLAMAV_HOST`,
  `CLAMAV_PORT`; set `MALWARE_SCAN_REQUIRED=true` to fail closed.
- Existing Meta, Google OAuth, LLM and Twilio credentials remain as
  documented in `.env.example`.

See `PHASE_2_OPERATIONS_GUIDE.md` and `PHASE_2_PRODUCTION_READINESS.md`.
