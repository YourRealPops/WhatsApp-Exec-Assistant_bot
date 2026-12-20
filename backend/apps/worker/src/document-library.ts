import type { Db } from "@exec-assistant/db";
import {
  bumpDocumentMetric,
  claimProcessingJobs,
  cleanupExpiredDocuments,
  completeExtractionJob,
  extractDocumentText,
  failExtractionJob,
  getDocumentDetail,
  logDocumentEvent,
  requeueStuckProcessingJobs,
  scanUpload,
  type MalwarePolicy,
  type MalwareScanResult,
  type OcrEngine,
  type ProcessingJobDetail,
} from "@exec-assistant/documents";
import type { DocumentStorage } from "@exec-assistant/storage";
import type { Sender } from "@exec-assistant/whatsapp";

export interface LibraryConfig {
  concurrency: number;
  pollMs: number;
  chunkSize: number;
  chunkOverlap: number;
  /** Hard timeout per job; a hung parser or OCR call fails the attempt. */
  jobTimeoutMs: number;
}

export interface LibraryContext {
  db: Db;
  sender: Sender;
  storage: DocumentStorage;
  config: LibraryConfig;
  ocr?: OcrEngine | null;
  malware: MalwarePolicy;
  /**
   * Optional post-extraction hook. Returns an extra user-facing note (for
   * example profile suggestions from a CV). It must never write confirmed
   * profile data and must never throw.
   */
  afterExtract?: (input: {
    userId: string;
    documentId: string;
    title: string;
    text: string;
  }) => Promise<string | null>;
}

function retryDelayMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(attempts - 1, 0), 5 * 60_000);
}

class JobTimeoutError extends Error {
  constructor(ms: number) {
    super(`document processing exceeded ${Math.round(ms / 1000)}s`);
    this.name = "JobTimeoutError";
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new JobTimeoutError(ms)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function notify(
  ctx: LibraryContext,
  job: ProcessingJobDetail,
  message: string,
): Promise<boolean> {
  if (!job.phone) return false;
  try {
    await ctx.sender.sendText(job.phone, message);
    return true;
  } catch (err) {
    // Outside the 24h window WhatsApp refuses free-form text; the document
    // is still stored, so a failed notification is not a job failure.
    console.error(
      `[worker] could not notify user about document ${job.document_id}:`,
      err instanceof Error ? err.message : err,
    );
    bumpDocumentMetric("notification_failed");
    return false;
  }
}

function readyMessage(title: string, extra: string | null): string {
  const base = `"${title}" has been processed successfully. You can now ask me questions about it, or tell me to summarize it.`;
  return extra ? `${base}\n\n${extra}` : base;
}

async function processLibraryJob(
  ctx: LibraryContext,
  job: ProcessingJobDetail,
): Promise<{ ok: boolean; notified: boolean }> {
  const startedAt = Date.now();
  try {
    const { document, versions } = await getDocumentDetail(
      ctx.db,
      job.user_id,
      job.document_id,
    );
    const version = versions.find((v) => v.id === job.version_id);
    if (!version) throw new Error("the document version no longer exists");

    const buffer = await ctx.storage.download(version.storage_key);
    bumpDocumentMetric("bytes_downloaded", buffer.length);

    // Malware scan runs before any parsing or extraction. An infected file is
    // never parsed and never exposed to AI tools.
    let scan: { allow: boolean; result: MalwareScanResult };
    try {
      scan = await withTimeout(
        scanUpload(ctx.malware, { buffer, filename: version.filename }),
        ctx.config.jobTimeoutMs,
      );
    } catch (err) {
      scan = {
        allow: !ctx.malware.required,
        result: {
          status: "error",
          scanner: ctx.malware.scanner.kind,
          detail: `scanner failed: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
    logDocumentEvent("malware_scan", {
      userId: job.user_id,
      documentId: job.document_id,
      jobId: job.id,
      status: scan.result.status,
      scanner: scan.result.scanner,
      reason: scan.result.detail ?? undefined,
    });
    bumpDocumentMetric(`malware_${scan.result.status}`);

    if (!scan.allow) {
      const quarantined = scan.result.status === "infected";
      const reason = quarantined
        ? "This file failed the security scan and was quarantined. It was not opened or indexed."
        : "Security scanning is required on this server, but the scanner is unavailable, so the file was not opened.";
      await completeExtractionJob(ctx.db, {
        jobId: job.id,
        userId: job.user_id,
        documentId: job.document_id,
        versionId: job.version_id,
        text: "",
        metadata: {
          malware: scan.result,
          ...(version.malware_detail ? { previousScan: version.malware_detail } : {}),
        },
        extractor: "none",
        status: "failed",
        error: reason,
        documentStatus: quarantined ? "quarantined" : "failed",
        malware: { status: scan.result.status, detail: scan.result.detail },
      });
      logDocumentEvent(quarantined ? "document_quarantined" : "document_processing_failed", {
        userId: job.user_id,
        documentId: job.document_id,
        jobId: job.id,
        status: scan.result.status,
        reason,
        durationMs: Date.now() - startedAt,
      });
      bumpDocumentMetric(quarantined ? "documents_quarantined" : "documents_blocked_unscanned");
      const message = quarantined
        ? `I received "${document.title}", but I couldn't process it because it did not pass a security check. I have not opened or indexed it. Please delete it from your library and send a clean copy.`
        : `I received "${document.title}", but I couldn't process it successfully because the security scanner is unavailable right now. Your original file has been retained. Please try again later.`;
      const notified = await notify(ctx, job, message);
      return { ok: true, notified };
    }

    const extraction = await withTimeout(
      extractDocumentText({
        buffer,
        kind: document.doc_type ?? "unknown",
        mimeType: version.mime_type,
        filename: version.filename,
        options: { ocr: ctx.ocr ?? null },
      }),
      ctx.config.jobTimeoutMs,
    );

    await completeExtractionJob(ctx.db, {
      jobId: job.id,
      userId: job.user_id,
      documentId: job.document_id,
      versionId: job.version_id,
      text: extraction.text,
      metadata: { ...extraction.metadata, malware: scan.result },
      extractor: extraction.extractor,
      status: extraction.status,
      error: extraction.error,
      chunkSize: ctx.config.chunkSize,
      chunkOverlap: ctx.config.chunkOverlap,
      malware: { status: scan.result.status, detail: scan.result.detail },
    });

    logDocumentEvent("document_processed", {
      userId: job.user_id,
      documentId: job.document_id,
      jobId: job.id,
      status: extraction.status,
      reason: extraction.error ?? undefined,
      durationMs: Date.now() - startedAt,
    });
    if (extraction.status === "done") bumpDocumentMetric("documents_processed");
    else if (extraction.status === "needs_ocr") bumpDocumentMetric("documents_ocr_required");
    else {
      bumpDocumentMetric("documents_extraction_failed");
      logDocumentEvent("extraction_error", {
        userId: job.user_id,
        documentId: job.document_id,
        jobId: job.id,
        reason: extraction.error ?? undefined,
      });
    }

    let message: string;
    if (extraction.status === "done") {
      let extra: string | null = null;
      if (ctx.afterExtract) {
        try {
          extra = await withTimeout(
            ctx.afterExtract({
              userId: job.user_id,
              documentId: job.document_id,
              title: document.title,
              text: extraction.text,
            }),
            Math.min(ctx.config.jobTimeoutMs, 30_000),
          );
        } catch (err) {
          console.error(
            `[worker] profile suggestion step failed for ${job.document_id}:`,
            err instanceof Error ? err.message : err,
          );
        }
      }
      message = readyMessage(document.title, extra);
    } else if (extraction.status === "needs_ocr") {
      message = `I received "${document.title}", but it looks like a scanned file. I need OCR processing before I can read its contents. The file is saved in your library.`;
    } else {
      message = `I received "${document.title}", but I couldn't process it successfully: ${
        extraction.error ?? "the file may be damaged or unsupported"
      }. Your original file has been retained where possible. You can try again or send another copy.`;
    }
    const notified = await notify(ctx, job, message);
    return { ok: true, notified };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const retry = job.attempts < job.max_attempts;
    const nextAttemptAt = retry ? new Date(Date.now() + retryDelayMs(job.attempts)) : null;
    await failExtractionJob(ctx.db, {
      jobId: job.id,
      documentId: job.document_id,
      userId: job.user_id,
      error: message,
      retry,
      nextAttemptAt,
    }).catch((e) => {
      console.error(
        `[worker] could not record failure for job ${job.id}:`,
        e instanceof Error ? e.message : e,
      );
    });
    logDocumentEvent(
      retry ? "worker_retry" : "document_processing_failed",
      {
        userId: job.user_id,
        documentId: job.document_id,
        jobId: job.id,
        status: retry ? "queued" : "failed",
        reason: message,
        attempts: job.attempts,
        maxAttempts: job.max_attempts,
        durationMs: Date.now() - startedAt,
      },
    );
    bumpDocumentMetric(retry ? "worker_retries" : "documents_failed");
    console.error(
      `[worker] document processing failed for ${job.document_id}: ${message}${
        retry ? " — will retry" : " — giving up"
      }`,
    );
    let notified = false;
    if (!retry) {
      notified = await notify(
        ctx,
        job,
        "I received your document, but I couldn't process it successfully. Your original file has been retained where possible. You can try again or send another copy.",
      );
    }
    return { ok: false, notified };
  }
}

export interface LibraryTickResult {
  claimed: number;
  processed: number;
  failed: number;
  notified: number;
}

/** Claim queued extraction jobs and process them in bounded parallel. */
export async function processLibraryJobs(
  ctx: LibraryContext,
): Promise<LibraryTickResult> {
  const recovered = await requeueStuckProcessingJobs(ctx.db, 30).catch((err) => {
    console.error("[worker] stuck document-job recovery failed:", err);
    logDocumentEvent("worker_stuck_recovered", {
      status: "error",
      reason: err instanceof Error ? err.message : String(err),
    });
    return 0;
  });
  if (recovered > 0) {
    console.warn(`[worker] recovered ${recovered} interrupted document job(s)`);
    logDocumentEvent("worker_stuck_recovered", { count: recovered });
    bumpDocumentMetric("stuck_jobs_recovered", recovered);
  }

  const jobs = await claimProcessingJobs(ctx.db, ctx.config.concurrency);
  if (jobs.length === 0) {
    return { claimed: 0, processed: 0, failed: 0, notified: 0 };
  }
  bumpDocumentMetric("jobs_claimed", jobs.length);
  const results = await Promise.allSettled(
    jobs.map((job) => processLibraryJob(ctx, job)),
  );
  let processed = 0;
  let failed = 0;
  let notified = 0;
  for (const result of results) {
    if (result.status === "fulfilled") {
      if (result.value.ok) processed += 1;
      else failed += 1;
      if (result.value.notified) notified += 1;
    } else {
      failed += 1;
      console.error("[worker] document job crashed outside its handler:", result.reason);
    }
  }
  return { claimed: jobs.length, processed, failed, notified };
}

/** Delete temporary documents whose expiry has passed, with their files. */
export async function cleanupExpiredLibrary(ctx: {
  db: Db;
  storage: DocumentStorage;
}): Promise<number> {
  const removed = await cleanupExpiredDocuments(ctx.db, ctx.storage).catch((err) => {
    console.error("[worker] expired document cleanup failed:", err);
    logDocumentEvent("deletion_failed", {
      reason: err instanceof Error ? err.message : String(err),
    });
    bumpDocumentMetric("cleanup_errors");
    return 0;
  });
  if (removed > 0) {
    console.log(`[worker] document library cleanup: ${removed} expired document(s)`);
    logDocumentEvent("document_expired", { count: removed });
    bumpDocumentMetric("documents_expired", removed);
  }
  return removed;
}
