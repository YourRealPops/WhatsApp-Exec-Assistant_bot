# Research and Opportunities (Planned — Not Implemented)

Status: **not implemented** (Phase 3 and Phase 4). This document records the
agreed design so implementation can follow without rework.

## Research provider abstraction (Phase 3)

```ts
interface ResearchProvider {
  search(query: string, options?: SearchOptions): Promise<ResearchResult[]>;
  fetch(url: string): Promise<ResearchDocument>;
}
```

- Adapters are selected by `RESEARCH_PROVIDER` / `RESEARCH_API_KEY`; no
  provider is bundled yet.
- Each result keeps title, publisher, publication date (if available),
  retrieval date, URL and extracted findings.
- Reports distinguish facts from interpretation and never invent sources,
  quotes, dates or statistics. Old information is not presented as current.
- Scheduled research is queued as worker jobs, delivered through WhatsApp
  templates outside the 24-hour window, and deduplicated.

## Opportunity model (Phase 4)

`opportunities`, `opportunity_matches`, `opportunity_tracking`,
`opportunity_search_preferences` (not yet migrated).

Fields: id, title, organization, category, description, requirements,
eligibility, location, work arrangement, compensation, application deadline,
source URL, discovery/verification dates, status, related documents, metadata.

Categories include employment, freelance, consultancy, grants, scholarships,
fellowships, tenders, procurement, partnerships, research funding, training
and professional development.

Discovery uses configured search providers, official APIs where permitted,
trusted public sources, organization pages, user-forwarded links and uploaded
opportunity documents. Deduplication uses reliable identifiers and normalised
source data. Matching scores against the user's profile (Phase 1) and must
list met requirements, likely gaps, missing information, potential
disqualifiers and unverified requirements — a score is not proof of
eligibility.

## What already exists to build on

- Phase 1 profile data and provenance (`@exec-assistant/profiles`).
- Phase 2 document library and retrieval (`@exec-assistant/documents`).
- Worker job pattern with atomic claim, retries and backoff
  (`document_processing_jobs`, `document_jobs`).
- Proposal approval pattern (`proposals`) and WhatsApp templates.
- User preferences (`user_preferences.monitored_subjects`,
  `preferred_opportunities`, frequencies).
