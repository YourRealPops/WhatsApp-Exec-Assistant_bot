/**
 * Structured operational events for the document pipeline. Only identifiers
 * and counts are logged — never file contents, signed URLs, OAuth tokens or
 * personal data. One JSON object per line keeps production logs searchable.
 */
export type DocumentEventName =
  | "document_received"
  | "document_stored"
  | "document_rejected"
  | "document_duplicate"
  | "document_processed"
  | "document_ocr_required"
  | "document_processing_failed"
  | "document_quarantined"
  | "malware_scan"
  | "worker_retry"
  | "worker_stuck_recovered"
  | "storage_error"
  | "extraction_error"
  | "document_expired"
  | "deletion_failed";

export interface DocumentEventFields {
  userId?: string;
  documentId?: string;
  jobId?: string;
  status?: string;
  reason?: string;
  scanner?: string;
  attempts?: number;
  maxAttempts?: number;
  durationMs?: number;
  bytes?: number;
  count?: number;
  provider?: string;
}

export function logDocumentEvent(
  event: DocumentEventName,
  fields: DocumentEventFields = {},
): void {
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    component: "documents",
    event,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) entry[key] = value;
  }
  // One JSON line; avoids multi-line printf-style records that are hard to parse.
  console.log(JSON.stringify(entry));
}

const counters = new Map<string, number>();

/** In-process counters for tests and a future /metrics endpoint. */
export function bumpDocumentMetric(name: string, by = 1): void {
  counters.set(name, (counters.get(name) ?? 0) + by);
}

export function getDocumentMetrics(): Record<string, number> {
  return Object.fromEntries(counters);
}

export function resetDocumentMetrics(): void {
  counters.clear();
}
