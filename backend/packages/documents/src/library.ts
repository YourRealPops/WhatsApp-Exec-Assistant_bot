import { createHash, randomUUID } from "node:crypto";
import type { Db } from "@exec-assistant/db";
import {
  documentStorageKey,
  type DocumentStorage,
} from "@exec-assistant/storage";
import { chunkText } from "./chunk.js";
import { bumpDocumentMetric, logDocumentEvent } from "./observability.js";

export type DocumentRetention = "temporary" | "permanent";
export type DocumentStatus =
  | "uploaded"
  | "processing"
  | "ready"
  | "failed"
  | "expired"
  | "deleted";

export interface UserDocument {
  id: string;
  user_id: string;
  title: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  doc_type: string | null;
  purpose: string | null;
  retention: DocumentRetention;
  expires_at: Date | null;
  status: DocumentStatus;
  error: string | null;
  current_version_id: string | null;
  source: string;
  source_message_id: string | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface DocumentVersion {
  id: string;
  document_id: string;
  version: number;
  parent_version_id: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  sha256: string | null;
  change_description: string | null;
  created_by: string;
  malware_status?: "pending" | "clean" | "infected" | "skipped" | "error";
  malware_detail?: string | null;
  malware_scanned_at?: Date | null;
  created_at: Date;
}

export interface DocumentExtraction {
  id: string;
  document_id: string;
  version_id: string;
  text_content: string;
  metadata: Record<string, unknown>;
  extractor: string;
  status: "done" | "needs_ocr" | "failed";
  error: string | null;
  created_at: Date;
}

export interface DocumentChunkMatch {
  documentId: string;
  title: string;
  filename: string;
  chunkIndex: number;
  content: string;
}

export interface ProcessingJob {
  id: string;
  user_id: string;
  document_id: string;
  version_id: string;
  kind: string;
  status: "queued" | "processing" | "done" | "failed";
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date | null;
  error: string | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  updated_at: Date;
}

export interface ProcessingJobDetail extends ProcessingJob {
  phone: string | null;
  user_name: string | null;
  user_timezone: string | null;
}

/** Raised for a missing document and for another user's document alike. */
export class DocumentNotFoundError extends Error {
  constructor() {
    super("document not found");
    this.name = "DocumentNotFoundError";
  }
}

function jsonb(db: { json: Db["json"] }, value: unknown): ReturnType<Db["json"]> {
  return db.json(value as Parameters<Db["json"]>[0]);
}

function normaliseDoc(row: Record<string, unknown>): UserDocument {
  return { ...(row as unknown as UserDocument), size_bytes: Number(row.size_bytes) };
}

function normaliseVersion(row: Record<string, unknown>): DocumentVersion {
  return { ...(row as unknown as DocumentVersion), size_bytes: Number(row.size_bytes) };
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function expiryFor(retention: DocumentRetention, retentionDays: number): Date | null {
  if (retention === "permanent") return null;
  const days = Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 7;
  return new Date(Date.now() + days * 86_400_000);
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

/**
 * Store one uploaded file privately and queue extraction. The original is
 * version 1 and is never modified. A repeated WhatsApp message id returns the
 * existing document instead of creating a duplicate.
 */
export async function createDocument(
  db: Db,
  storage: DocumentStorage,
  input: {
    userId: string;
    filename: string;
    mimeType: string;
    buffer: Buffer;
    kind: string;
    title?: string;
    docType?: string | null;
    purpose?: string | null;
    retention?: DocumentRetention;
    retentionDays?: number;
    source?: string;
    sourceMessageId?: string | null;
  },
): Promise<{ document: UserDocument; version: DocumentVersion; duplicate: boolean }> {
  if (input.sourceMessageId) {
    const existing = await db`
      select * from user_documents
      where user_id = ${input.userId} and source_message_id = ${input.sourceMessageId}`;
    if (existing[0]) {
      const doc = normaliseDoc(existing[0] as Record<string, unknown>);
      const versionRows = await db`
        select * from document_versions where id = ${doc.current_version_id}`;
      const version = versionRows[0]
        ? normaliseVersion(versionRows[0] as Record<string, unknown>)
        : null;
      if (version) return { document: doc, version, duplicate: true };
    }
  }

  const id = randomUUID();
  const versionId = randomUUID();
  const retention: DocumentRetention =
    input.retention === "permanent" ? "permanent" : "temporary";
  const expiresAt = expiryFor(retention, input.retentionDays ?? 7);
  const filename = input.filename || "document";
  const title = (input.title?.trim() || filename.replace(/\.[^.]+$/, "")).slice(0, 200);
  const key = documentStorageKey({
    userId: input.userId,
    documentId: id,
    version: 1,
    filename,
  });

  await storage.upload(key, input.buffer, input.mimeType);

  try {
    const result = await db.begin(async (tx) => {
      const docRows = await tx`
        insert into user_documents
          (id, user_id, title, filename, mime_type, size_bytes, doc_type, purpose,
           retention, expires_at, status, source, source_message_id, updated_at)
        values
          (${id}, ${input.userId}, ${title}, ${filename}, ${input.mimeType},
           ${input.buffer.length}, ${input.docType ?? input.kind},
           ${input.purpose ?? null}, ${retention}, ${expiresAt}, 'processing',
           ${input.source ?? "whatsapp"}, ${input.sourceMessageId ?? null}, now())
        returning *`;
      const versionRows = await tx`
        insert into document_versions
          (id, document_id, version, parent_version_id, filename, mime_type,
           size_bytes, storage_key, sha256, change_description, created_by)
        values
          (${versionId}, ${id}, 1, null, ${filename}, ${input.mimeType},
           ${input.buffer.length}, ${key}, ${sha256(input.buffer)},
           'Original upload', 'user')
        returning *`;
      await tx`
        update user_documents
        set current_version_id = ${versionId}, updated_at = now()
        where id = ${id}`;
      await tx`
        insert into document_processing_jobs
          (user_id, document_id, version_id, kind)
        values (${input.userId}, ${id}, ${versionId}, 'extract')
        on conflict (document_id, version_id, kind) do nothing`;
      return {
        document: { ...normaliseDoc(docRows[0]), current_version_id: versionId },
        version: normaliseVersion(versionRows[0]),
      };
    });
    return { ...result, duplicate: false };
  } catch (err) {
    // Do not leave an orphaned binary behind when the metadata write fails.
    await storage.delete(key).catch(() => {});
    // A concurrent webhook retry can win the unique (user, source message id)
    // race after our first read. Return the winner instead of an error.
    const code = (err as { code?: string } | null)?.code;
    if (input.sourceMessageId && code === "23505") {
      const existing = await db`
        select * from user_documents
        where user_id = ${input.userId} and source_message_id = ${input.sourceMessageId}`;
      if (existing[0]) {
        const doc = normaliseDoc(existing[0] as Record<string, unknown>);
        const versionRows = await db`
          select * from document_versions where id = ${doc.current_version_id}`;
        if (versionRows[0]) {
          return {
            document: doc,
            version: normaliseVersion(versionRows[0] as Record<string, unknown>),
            duplicate: true,
          };
        }
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export async function listDocuments(
  db: Db,
  userId: string,
  opts: { limit?: number } = {},
): Promise<UserDocument[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const rows = await db`
    select * from user_documents
    where user_id = ${userId} and status <> 'deleted'
    order by created_at desc
    limit ${limit}`;
  return (rows as unknown as Record<string, unknown>[]).map(normaliseDoc);
}

export async function getOwnedDocument(
  db: Db,
  userId: string,
  documentId: string,
): Promise<UserDocument> {
  const rows = await db`
    select * from user_documents
    where id = ${documentId} and user_id = ${userId} and status <> 'deleted'`;
  if (!rows[0]) throw new DocumentNotFoundError();
  return normaliseDoc(rows[0] as unknown as Record<string, unknown>);
}

export async function listVersions(
  db: Db,
  userId: string,
  documentId: string,
): Promise<DocumentVersion[]> {
  await getOwnedDocument(db, userId, documentId);
  const rows = await db`
    select * from document_versions
    where document_id = ${documentId}
    order by version desc`;
  return (rows as unknown as Record<string, unknown>[]).map(normaliseVersion);
}

export async function getDocumentDetail(
  db: Db,
  userId: string,
  documentId: string,
): Promise<{
  document: UserDocument;
  versions: DocumentVersion[];
  extraction: DocumentExtraction | null;
}> {
  const document = await getOwnedDocument(db, userId, documentId);
  const versions = await listVersions(db, userId, documentId);
  let extraction: DocumentExtraction | null = null;
  if (document.current_version_id) {
    const rows = await db`
      select * from document_extractions
      where document_id = ${documentId} and version_id = ${document.current_version_id}`;
    extraction = (rows[0] as unknown as DocumentExtraction) ?? null;
  }
  return { document, versions, extraction };
}

export async function getDocumentText(
  db: Db,
  userId: string,
  documentId: string,
  opts: { maxChars?: number } = {},
): Promise<{ document: UserDocument; text: string; extraction: DocumentExtraction | null }> {
  const { document, extraction } = await getDocumentDetail(db, userId, documentId);
  if (!extraction) {
    return { document, text: "", extraction: null };
  }
  const max = Math.min(Math.max(opts.maxChars ?? 20_000, 200), 100_000);
  return {
    document,
    text: String(extraction.text_content ?? "").slice(0, max),
    extraction,
  };
}

/**
 * Full-text search over the chunks of the current ready version, scoped to
 * the owner. Falls back to substring matching for short queries.
 */
export async function searchChunks(
  db: Db,
  userId: string,
  query: string,
  opts: { limit?: number } = {},
): Promise<DocumentChunkMatch[]> {
  const q = query.trim().slice(0, 200);
  if (!q) return [];
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 20);
  const rows = await db`
    select c.document_id, d.title, d.filename, c.chunk_index, c.content
    from document_chunks c
    join user_documents d on d.id = c.document_id
    where d.user_id = ${userId}
      and d.status = 'ready'
      and c.version_id = d.current_version_id
      and (
        to_tsvector('simple', c.content) @@ plainto_tsquery('simple', ${q})
        or c.content ilike '%' || ${q} || '%'
      )
    order by
      ts_rank(to_tsvector('simple', c.content), plainto_tsquery('simple', ${q})) desc,
      c.chunk_index
    limit ${limit}`;
  return (rows as unknown as Record<string, unknown>[]).map((row) => ({
    documentId: String(row.document_id),
    title: String(row.title),
    filename: String(row.filename),
    chunkIndex: Number(row.chunk_index),
    content: String(row.content),
  }));
}

// ---------------------------------------------------------------------------
// Retention and deletion
// ---------------------------------------------------------------------------

export async function setRetention(
  db: Db,
  userId: string,
  documentId: string,
  retention: DocumentRetention,
  opts: { retentionDays?: number; expiresAt?: Date | null } = {},
): Promise<UserDocument> {
  const doc = await getOwnedDocument(db, userId, documentId);
  let expiresAt: Date | null = null;
  if (retention === "temporary") {
    expiresAt =
      opts.expiresAt ?? expiryFor("temporary", opts.retentionDays ?? 7);
  }
  const rows = await db`
    update user_documents
    set retention = ${retention}, expires_at = ${expiresAt}, updated_at = now()
    where id = ${doc.id} and user_id = ${userId}
    returning *`;
  return normaliseDoc(rows[0] as unknown as Record<string, unknown>);
}

/**
 * Delete a document and everything derived from it. Stored objects for every
 * version are deleted first. The database row (which cascades versions,
 * extractions, chunks and jobs) is removed only when every stored object was
 * deleted, so metadata never claims a file is gone while it still exists.
 * A failed storage delete throws and leaves the record so a retry can finish.
 */
export async function deleteDocument(
  db: Db,
  storage: DocumentStorage,
  userId: string,
  documentId: string,
): Promise<number> {
  const doc = await getOwnedDocument(db, userId, documentId);
  const versions = await listVersions(db, userId, documentId);
  let removed = 0;
  const failures: string[] = [];
  for (const version of versions) {
    try {
      await storage.delete(version.storage_key);
      removed += 1;
    } catch (err) {
      failures.push(
        `version ${version.version}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `could not delete ${failures.length} stored file(s); document metadata was kept so deletion can be retried: ${failures.join("; ")}`,
    );
  }
  await db`
    delete from user_documents where id = ${doc.id} and user_id = ${userId}`;
  return removed;
}

/**
 * Retention sweep: temporary documents past their expiry are deleted together
 * with their stored files and derived rows.
 */
export async function cleanupExpiredDocuments(
  db: Db,
  storage: DocumentStorage,
  now: Date = new Date(),
): Promise<number> {
  const rows = await db`
    select id, user_id from user_documents
    where retention = 'temporary'
      and expires_at is not null
      and expires_at <= ${now}
      and status not in ('expired', 'deleted')`;
  let removed = 0;
  for (const row of rows) {
    try {
      await deleteDocument(db, storage, String(row.user_id), String(row.id));
      removed += 1;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[documents] expired document cleanup failed for ${row.id}: ${reason}`);
      logDocumentEvent("deletion_failed", {
        userId: String(row.user_id),
        documentId: String(row.id),
        reason,
      });
      bumpDocumentMetric("failed_deletions");
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Versions (editing never overwrites an existing version)
// ---------------------------------------------------------------------------

/**
 * Add a new version to a document. The parent is the previous current
 * version; the new version becomes current only when requested. When an
 * extraction is supplied it is stored and indexed in the same transaction.
 */
export async function addDocumentVersion(
  db: Db,
  storage: DocumentStorage,
  input: {
    userId: string;
    documentId: string;
    buffer: Buffer;
    filename: string;
    mimeType: string;
    kind: string;
    changeDescription: string;
    createdBy?: string;
    makeCurrent?: boolean;
    extraction?: {
      text: string;
      metadata: Record<string, unknown>;
      extractor: string;
      status: "done" | "needs_ocr" | "failed";
      error: string | null;
    } | null;
    chunkSize?: number;
    chunkOverlap?: number;
  },
): Promise<DocumentVersion> {
  let uploadedKey: string | null = null;
  try {
    // Lock the document row so two concurrent edits allocate distinct version
    // numbers instead of racing on (document_id, version).
    const rows = await db.begin(async (tx) => {
      const docRows = await tx`
        select * from user_documents
        where id = ${input.documentId} and user_id = ${input.userId} and status <> 'deleted'
        for update`;
      if (!docRows[0]) throw new DocumentNotFoundError();
      const doc = normaliseDoc(docRows[0] as Record<string, unknown>);
      const latestRows = await tx`
        select coalesce(max(version), 0) as max_version from document_versions
        where document_id = ${doc.id}`;
      const nextVersion = Number(latestRows[0]?.max_version ?? 0) + 1;
      const versionId = randomUUID();
      const key = documentStorageKey({
        userId: input.userId,
        documentId: doc.id,
        version: nextVersion,
        filename: input.filename,
      });
      await storage.upload(key, input.buffer, input.mimeType);
      uploadedKey = key;
      const inserted = await tx`
        insert into document_versions
          (id, document_id, version, parent_version_id, filename, mime_type,
           size_bytes, storage_key, sha256, change_description, created_by)
        values
          (${versionId}, ${doc.id}, ${nextVersion}, ${doc.current_version_id ?? null},
           ${input.filename}, ${input.mimeType}, ${input.buffer.length}, ${key},
           ${sha256(input.buffer)}, ${input.changeDescription},
           ${input.createdBy ?? "user"})
        returning *`;
      if (input.extraction) {
        const ext = input.extraction;
        await tx`
          insert into document_extractions
            (document_id, version_id, text_content, metadata, extractor, status, error)
          values
            (${doc.id}, ${versionId}, ${ext.text}, ${jsonb(tx, ext.metadata)},
             ${ext.extractor}, ${ext.status}, ${ext.error})
          on conflict (version_id) do update set
            text_content = excluded.text_content,
            metadata = excluded.metadata,
            extractor = excluded.extractor,
            status = excluded.status,
            error = excluded.error`;
        const chunks = chunkText(ext.text, {
          maxChars: input.chunkSize ?? 1200,
          overlap: input.chunkOverlap ?? 200,
        });
        for (let i = 0; i < chunks.length; i++) {
          await tx`
            insert into document_chunks
              (document_id, version_id, chunk_index, content)
            values (${doc.id}, ${versionId}, ${i}, ${chunks[i]})`;
        }
      }
      if (input.makeCurrent !== false) {
        await tx`
          update user_documents
          set current_version_id = ${versionId},
              filename = ${input.filename},
              mime_type = ${input.mimeType},
              size_bytes = ${input.buffer.length},
              status = case when status in ('deleted', 'expired', 'quarantined') then status else 'ready' end,
              error = null,
              updated_at = now()
          where id = ${doc.id} and user_id = ${input.userId}`;
      }
      return inserted;
    });
    return normaliseVersion(rows[0] as unknown as Record<string, unknown>);
  } catch (err) {
    if (uploadedKey) await storage.delete(uploadedKey).catch(() => {});
    throw err;
  }
}

/** Download one stored version (latest when `version` is omitted) for an owner. */
export async function getDocumentVersionContent(
  db: Db,
  storage: DocumentStorage,
  userId: string,
  documentId: string,
  version?: number,
): Promise<{ version: DocumentVersion; buffer: Buffer }> {
  await getOwnedDocument(db, userId, documentId);
  const rows = version
    ? await db`
        select * from document_versions
        where document_id = ${documentId} and version = ${version}`
    : await db`
        select * from document_versions
        where document_id = ${documentId}
        order by version desc limit 1`;
  if (!rows[0]) throw new DocumentNotFoundError();
  const row = normaliseVersion(rows[0] as Record<string, unknown>);
  const buffer = await storage.download(row.storage_key);
  return { version: row, buffer };
}

// ---------------------------------------------------------------------------
// Processing jobs (worker)
// ---------------------------------------------------------------------------

export async function claimProcessingJobs(
  db: Db,
  limit: number,
): Promise<ProcessingJobDetail[]> {
  const rows = await db`
    with claimed as (
      update document_processing_jobs
      set status = 'processing',
          attempts = attempts + 1,
          started_at = now(),
          updated_at = now()
      where id in (
        select j.id from document_processing_jobs j
        where j.status = 'queued'
          and (j.next_attempt_at is null or j.next_attempt_at <= now())
          and j.attempts < j.max_attempts
        order by j.created_at
        limit ${limit}
        for update skip locked
      )
      returning *
    )
    select c.*, u.phone, u.name as user_name, u.timezone as user_timezone
    from claimed c
    join users u on u.id = c.user_id
    order by c.created_at`;
  return rows as unknown as ProcessingJobDetail[];
}

export async function completeExtractionJob(
  db: Db,
  input: {
    jobId: string;
    userId: string;
    documentId: string;
    versionId: string;
    text: string;
    metadata: Record<string, unknown>;
    extractor: string;
    status: "done" | "needs_ocr" | "failed";
    error: string | null;
    chunkSize?: number;
    chunkOverlap?: number;
    /** Document status override ("quarantined" for infected files). */
    documentStatus?: "ready" | "failed" | "quarantined";
    malware?: {
      status: "pending" | "clean" | "infected" | "skipped" | "error";
      detail: string | null;
    };
  },
): Promise<void> {
  const chunks = input.documentStatus === "quarantined" ? [] : chunkText(input.text, {
    maxChars: input.chunkSize ?? 1200,
    overlap: input.chunkOverlap ?? 200,
  });
  const docStatus =
    input.documentStatus ?? (input.status === "done" ? "ready" : "failed");
  await db.begin(async (tx) => {
    if (input.malware) {
      await tx`
        update document_versions
        set malware_status = ${input.malware.status},
            malware_detail = ${input.malware.detail},
            malware_scanned_at = now()
        where id = ${input.versionId} and document_id = ${input.documentId}`;
    }
    await tx`
      insert into document_extractions
        (document_id, version_id, text_content, metadata, extractor, status, error)
      values
        (${input.documentId}, ${input.versionId}, ${input.text},
         ${jsonb(tx, input.metadata)}, ${input.extractor}, ${input.status},
         ${input.error})
      on conflict (version_id) do update set
        text_content = excluded.text_content,
        metadata = excluded.metadata,
        extractor = excluded.extractor,
        status = excluded.status,
        error = excluded.error`;
    await tx`delete from document_chunks where version_id = ${input.versionId}`;
    for (let i = 0; i < chunks.length; i++) {
      await tx`
        insert into document_chunks
          (document_id, version_id, chunk_index, content)
        values (${input.documentId}, ${input.versionId}, ${i}, ${chunks[i]})`;
    }
    await tx`
      update user_documents
      set status = ${docStatus},
          error = ${input.error},
          updated_at = now()
      where id = ${input.documentId} and user_id = ${input.userId}`;
    await tx`
      update document_processing_jobs
      set status = 'done', completed_at = now(), error = null, updated_at = now()
      where id = ${input.jobId}`;
  });
}

export async function failExtractionJob(
  db: Db,
  input: {
    jobId: string;
    documentId: string;
    userId: string;
    error: string;
    retry: boolean;
    nextAttemptAt?: Date | null;
  },
): Promise<void> {
  await db.begin(async (tx) => {
    await tx`
      update document_processing_jobs
      set status = ${input.retry ? "queued" : "failed"},
          error = ${input.error},
          next_attempt_at = ${input.nextAttemptAt ?? null},
          completed_at = ${input.retry ? null : new Date()},
          updated_at = now()
      where id = ${input.jobId}`;
    if (!input.retry) {
      await tx`
        update user_documents
        set status = 'failed', error = ${input.error}, updated_at = now()
        where id = ${input.documentId} and user_id = ${input.userId}`;
    }
  });
}

export async function requeueStuckProcessingJobs(
  db: Db,
  olderThanMinutes = 30,
): Promise<number> {
  const rows = await db`
    update document_processing_jobs
    set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
        error = case when attempts >= max_attempts
                     then 'worker died mid-job' else error end,
        next_attempt_at = now(),
        completed_at = case when attempts >= max_attempts then now() else completed_at end,
        updated_at = now()
    where status = 'processing'
      and updated_at < now() - make_interval(mins => ${olderThanMinutes})
    returning id, document_id, user_id, status`;
  for (const row of rows) {
    if (String(row.status) !== "failed") continue;
    await db`
      update user_documents
      set status = case when status in ('deleted', 'expired', 'quarantined') then status else 'failed' end,
          error = 'worker died mid-job before the document could be processed',
          updated_at = now()
      where id = ${String(row.document_id)} and user_id = ${String(row.user_id)}`.catch((err) => {
      console.error(
        `[documents] could not mark exhausted document ${String(row.document_id)} failed:`,
        err instanceof Error ? err.message : err,
      );
    });
  }
  return rows.length;
}
