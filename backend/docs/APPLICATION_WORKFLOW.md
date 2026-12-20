# Application Workflow (Planned — Not Implemented)

Status: **not implemented** (Phase 5 and Phase 6). No application preparation,
approval or submission code exists yet. Nothing can be submitted on a user's
behalf today.

## Required lifecycle (to implement)

```text
draft → preparing → ready_for_review → awaiting_approval → approved
      → submitting → submitted
      (also: rejected, expired, failed, withdrawn)
```

Transitions must be enforced in backend code, not only in prompts.

## Preparation (Phase 5)

1. Load the opportunity and the user's profile and relevant stored documents.
2. Compare requirements with qualifications and list missing information.
3. Generate tailored materials (CV, cover letter, expression of interest,
   technical/financial proposal, personal statement, questionnaire answers)
   from real profile/document facts only — never invent qualifications,
   dates, employers, achievements or certifications.
4. Build the application package for review. Nothing is submitted in Phase 5.

## Approval and submission (Phase 6)

- Present: opportunity title, organization, submission destination,
  application details, final documents, answers, personal information and
  declarations.
- Require explicit, application-specific, time-limited approval bound to the
  final content version and destination. A general "you can apply for me" is
  never approval.
- Changing approved content invalidates the approval and asks again.
- Store payload hash, single-use execution claim, idempotency key and audit
  events; verify the actual result before reporting success.
- Submission methods: official API adapters where available and permitted, or
  assisted submission with clear manual steps. Never bypass CAPTCHA, access
  controls or platform restrictions.
- Report failures honestly; never retry a possibly-successful submission
  without checking whether it already happened.

## Existing mechanisms to reuse

- Proposal integrity pattern: hash, claim-once SQL update, expiry, ownership,
  read-back verification (`proposals.ts`, `decisions.ts`).
- Deterministic decision handling before the AI agent (`handleDecision`).
- WhatsApp interactive buttons for explicit approval, with typed fallback.
- Worker jobs for asynchronous preparation and verification.
- Document versioning and private storage from Phase 2.

## Planned tables

`applications`, `application_documents`, `application_approvals`,
`application_submissions`, `application_events` — not yet migrated.
