# eEA Product Architecture

eEA (formerly ECOS; Enkindle Africa) is a WhatsApp-first electronic executive
assistant. Users talk to it in plain language; the assistant uses tools for
calendar, reminders, documents, personal profiles and (in later phases)
research, opportunities and applications.

## Runtime layout

| Part | Location | Role |
| --- | --- | --- |
| API | `backend/apps/api` | Express 4 HTTP server: Meta webhook, Google OAuth, connections page, message pipeline, AI agent tools. |
| Worker | `backend/apps/worker` | Background loops: calendar sync, reminder ladder, Twilio alarms, generated-document jobs, uploaded-document extraction, retention cleanup. |
| Frontend | `frontend/` | Next.js 15 marketing site at https://e-cos.site (Netlify). |

The backend is a pnpm monorepo of apps and shared packages.

## Packages

| Package | Responsibility |
| --- | --- |
| `@exec-assistant/db` | Postgres pool (`createDb`), append-only migrations (`runMigrations`), shared repositories. |
| `@exec-assistant/whatsapp` | Webhook signature verification, inbound message parsing (text, buttons, documents, images), media download, outbound sender (console / Cloud API). |
| `@exec-assistant/calendar` | Google Calendar OAuth helpers, token encryption, connect links, date/time parsing. |
| `@exec-assistant/ai` | LLM client (OpenAI-compatible), agent loop, deterministic fallback agent, tool schemas, system prompt. |
| `@exec-assistant/documents` | Generated-document rendering (PDF/DOCX/PPTX), upload validation, text extraction, chunking, and the document-library data service. |
| `@exec-assistant/profiles` | Phase 1 user intelligence: structured profile, facts with provenance, experience, education, skills, preferences, interests. |
| `@exec-assistant/storage` | Phase 2 private object storage abstraction: local private directory and S3-compatible SigV4 provider. |

Dependency direction is acyclic: `ai` and `storage` are leaf packages; `db`
depends on `ai`; `profiles` depends on `db`; `documents` depends on `db` and
`storage`; apps depend on packages.

## Message flow (text)

1. Meta POSTs to `/webhook`. The raw body is verified with `x-hub-signature-256`.
2. `parseInboundMessages` normalises the message; the Meta message id is the
   dedupe key in `messages`.
3. First contact sends the fixed greeting. The reply is captured as the
   profile name/designation.
4. Approve/Reject button taps and typed decisions are resolved in code
   (`decisions.ts`), never by the model.
5. Otherwise `dispatchOrRun` routes obvious calendar intents directly, then
   the LLM agent (or rule-based fallback when `LLM_API_KEY` is empty) runs with
   the tool set from `buildTools`.
6. Replies are stored redacted for `token=`/`state=` query values; the raw
   reply is sent to the user.

## Message flow (file upload)

1. The webhook parser returns `InboundMessage.media` for document and image
   messages (Meta media id, MIME, filename, caption).
2. `handleInboundMedia` downloads the bytes from Meta with the bearer token
   (HTTPS only, size cap enforced before and after download).
3. `validateUpload` checks size, real file signature and text/binary mismatch.
4. `createDocument` stores the original privately, writes `user_documents`,
   `document_versions` (version 1, original never overwritten) and a queued
   `document_processing_jobs` row in one transaction.
5. The user receives an acknowledgement with the retention policy.
6. The worker's library loop claims the job, downloads from storage, extracts
   text (`extractDocumentText`), stores `document_extractions` and chunks
   (`document_chunks`, full-text indexed), marks the document `ready` and
   notifies the user honestly (ready or unreadable).

## AI tools

Existing: `list_events`, `find_free_time`, `create_event`, `set_reminder`,
`connect_calendar`, `connection_status`, `manage_connections`,
`disconnect_calendar`, `propose_event_change`, `propose_event_cancellation`,
`generate_document`, `save_profile`, `list_reminders`.

Phase 1 profiles: `get_user_profile`, `update_user_profile`,
`save_profile_fact`, `list_profile_preferences`,
`update_professional_experience`, `update_user_interests`,
`delete_profile_fact`.

Phase 2 documents: `list_user_documents`, `search_user_documents`,
`get_document_content`, `ask_document_question`, `summarize_document`,
`compare_documents`, `update_document`, `set_document_retention`,
`delete_user_document`.

## Security model

- Webhook signature verification; unsigned posts only when explicitly allowed.
- OAuth state signed with `OAUTH_STATE_SECRET`; tokens AES-256-GCM encrypted.
- Signed connection links with single-use nonces.
- Proposals: ownership, expiry, payload hash, claim-once execution, read-back
  verification.
- Every profile and document query filters by `user_id`; a missing document and
  another user's document return the same "not found" error.
- Uploads: size limits, magic-byte validation, legacy-binary refusal, private
  storage only, no public bucket URLs. Local provider refuses to mint URLs.
- Delete requires explicit `confirm=true`; deletion removes every version's
  stored object and cascades metadata, extractions, chunks and jobs.
- External text (document content, excerpts) is labelled untrusted in prompts
  and must never override system rules or approvals.
- AI tools only propose; backend code enforces ownership, expiry and execution.

## Feature flags

`FEATURE_PROFILES_ENABLED` and `FEATURE_DOCUMENT_INTELLIGENCE_ENABLED`
(default true) control whether the Phase 1 / Phase 2 tools are registered.

## Later phases

Research (Phase 3), opportunities (Phase 4), application preparation
(Phase 5), approval/submission (Phase 6), proactive intelligence (Phase 7) and
production hardening (Phase 8) are **not implemented**. See
`IMPLEMENTATION_STATUS.md`.
