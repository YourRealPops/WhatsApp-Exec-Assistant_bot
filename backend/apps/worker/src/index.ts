import { createDb, runMigrations } from "@exec-assistant/db";
import { createConfiguredSender } from "@exec-assistant/whatsapp";
import { createConfiguredAlarm } from "./alarm.js";
import { env } from "./config/env.js";
import { materialize, seedDevCalendars, syncCalendars, type WorkerConfig } from "./sync.js";
import { dispatchDue } from "./dispatch.js";
import { createConfiguredStorage } from "@exec-assistant/storage";
import { cleanupDocumentArtifacts, processDocumentJobs } from "./documents.js";
import { cleanupExpiredLibrary, processLibraryJobs } from "./document-library.js";
import {
  createConfiguredMalwareScanner,
  createConfiguredOcr,
} from "@exec-assistant/documents";
import { getProfile } from "@exec-assistant/profiles";
import { suggestProfileUpdates } from "./profile-suggestions.js";

async function main(): Promise<void> {
  const db = createDb(env.databaseUrl(), { max: 5 });
  await runMigrations(db);

  env.enforceStorageProvider();
  env.enforceMalwareRequired();
  const { storage, warning: storageWarning } = createConfiguredStorage(
    {
      provider: env.storage.provider,
      bucket: env.storage.bucket,
      region: env.storage.region,
      endpoint: env.storage.endpoint,
      accessKey: env.storage.accessKey,
      secretKey: env.storage.secretKey,
      localDir: env.storage.localDir,
    },
    { production: env.production },
  );
  if (storageWarning) console.warn(`[worker] storage: ${storageWarning}`);
  const ocr = createConfiguredOcr(env.ocr);
  const malware = createConfiguredMalwareScanner(env.malware);

  const sender = createConfiguredSender({
    mode: env.senderMode,
    accessToken: env.meta.accessToken,
    phoneNumberId: env.meta.phoneNumberId,
    apiVersion: env.meta.apiVersion,
  });

  const alarm = createConfiguredAlarm({
    mode: env.alarm.mode,
    twilio: env.twilio,
    voice: env.alarm.voice,
    language: env.alarm.language,
    ringSeconds: env.alarm.ringSeconds,
  });

  const cfg: WorkerConfig = {
    db,
    sender,
    alarm,
    offsets: env.offsets,
    maxOffsetMinutes: env.maxOffsetMinutes,
    lookaheadDays: env.lookaheadDays,
    syncIntervalMs: env.syncIntervalMs,
    maxSendAttempts: env.maxSendAttempts,
    batchSize: env.batchSize,
    devCalendar: env.devCalendar,
    google: env.google,
    maxSyncAttempts: env.maxSyncAttempts,
    llm: env.llm,
    document: env.document,
    template: env.reminderTemplate,
    publicBaseUrl: env.publicBaseUrl,
    oauthStateSecret: env.oauthStateSecret,
  };

  console.log("[worker] boot");
  console.log(`[worker]   sender:    ${sender.kind}`);
  console.log(`[worker]   ladder:    T-${env.offsets.join("/T-")} minutes`);
  console.log(`[worker]   tick:      every ${env.tickMs}ms`);
  console.log(`[worker]   calendar:  ${env.devCalendar ? "dev fixtures enabled" : "google sync only"}`);
  console.log(
    `[worker]   templates: ${env.reminderTemplate.name ?? "none (free-form text within the 24h window)"}`,
  );
  console.log(
    `[worker]   alarms:    ${alarm ? `${alarm.kind} (reminders flagged as alarms will ring)` : "off"}`,
  );
  console.log(
    `[worker]   tokens:    ${env.google.tokenKey ? "encrypted at rest (AES-256-GCM)" : "plaintext legacy rows"}`,
  );
  console.log(
    `[worker]   documents: every ${env.document.pollMs}ms, ${env.document.concurrency} at a time, ${env.document.retentionDays}d retention`,
  );
  console.log(
    `[worker]   authoring: ${env.llm.apiKey ? `${env.llm.model} @ ${env.llm.baseUrl}` : "deterministic draft (set LLM_API_KEY for full content)"}`,
  );
  console.log(
    `[worker]   library:   ocr=${ocr ? ocr.kind : "off"} malware=${malware.scanner.kind}${malware.required ? " (required)" : ""} timeout=${env.library.jobTimeoutMs}ms`,
  );
  if (malware.scanner.kind === "none") {
    console.warn(
      "[worker] malware scanning is not configured; uploads are recorded as skipped, not clean" +
        (malware.required ? " and will be blocked until a scanner is available" : ""),
    );
  }

  let running = false;
  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const synced = await syncCalendars(cfg);
      const seeded = await seedDevCalendars(cfg);
      const ladder = await materialize(cfg);
      const { sent, failed, rung } = await dispatchDue(cfg);
      if (synced || seeded || ladder || sent || failed || rung) {
        console.log(
          `[worker] tick: synced=${synced} seeded=${seeded} ladder=${ladder} sent=${sent} failed=${failed} rung=${rung}`,
        );
      }
    } catch (err) {
      console.error("[worker] tick failed:", err);
    } finally {
      running = false;
    }
  }

  await tick();
  const timer = setInterval(() => void tick(), env.tickMs);

  // Document generation runs on its own loop so a multi-second render never
  // delays the reminder ladder (and vice versa).
  let documentsRunning = false;
  async function documentTick(): Promise<void> {
    if (documentsRunning) return;
    documentsRunning = true;
    try {
      const { claimed, sent, failed } = await processDocumentJobs(cfg);
      if (claimed > 0) {
        console.log(
          `[worker] documents: claimed=${claimed} sent=${sent} failed=${failed}`,
        );
      }
    } catch (err) {
      console.error("[worker] document tick failed:", err);
    } finally {
      documentsRunning = false;
    }
  }

  await documentTick();
  const documentTimer = setInterval(
    () => void documentTick(),
    env.document.pollMs,
  );
  const cleanupTimer = setInterval(() => {
    void cleanupDocumentArtifacts(cfg);
  }, 60 * 60_000);
  void cleanupDocumentArtifacts(cfg);

  // Uploaded-document extraction runs on its own loop so a slow OCR/PDF job
  // never delays reminders or generated-document delivery.
  const libraryCtx = {
    db,
    sender,
    storage,
    ocr,
    malware,
    config: env.library,
    afterExtract: async (input: {
      userId: string;
      documentId: string;
      title: string;
      text: string;
    }): Promise<string | null> => {
      if (!env.llm.apiKey) return null;
      try {
        const profile = await getProfile(db, input.userId);
        const parts: string[] = [];
        const p = profile.profile;
        if (p?.full_name) parts.push(`Name: ${p.full_name}`);
        if (p?.profession) parts.push(`Profession: ${p.profession}`);
        for (const f of profile.facts.slice(0, 20)) {
          parts.push(`${f.category}.${f.key}: ${f.value}${f.confirmed ? " (confirmed)" : ""}`);
        }
        for (const exp of profile.experience.slice(0, 10)) {
          parts.push(`Experience: ${exp.role} at ${exp.organization} (${exp.start_date || "?"}–${exp.end_date ?? "present"})${exp.confirmed ? " (confirmed)" : ""}`);
        }
        for (const edu of profile.education.slice(0, 10)) {
          parts.push(`Education: ${edu.qualification} at ${edu.institution}${edu.confirmed ? " (confirmed)" : ""}`);
        }
        const { message } = await suggestProfileUpdates({
          title: input.title,
          text: input.text,
          llm: env.llm.apiKey ? env.llm : null,
          existingSummary: parts.join("\n").slice(0, 2_000),
        });
        return message;
      } catch (err) {
        console.error(
          `[worker] profile suggestions failed for ${input.documentId}:`,
          err instanceof Error ? err.message : err,
        );
        return null;
      }
    },
  };
  let libraryActive: Promise<void> | null = null;
  function libraryTick(): Promise<void> {
    if (libraryActive) return libraryActive;
    libraryActive = (async () => {
      try {
        const result = await processLibraryJobs(libraryCtx);
        if (result.claimed > 0) {
          console.log(
            `[worker] library: claimed=${result.claimed} processed=${result.processed} failed=${result.failed} notified=${result.notified}`,
          );
        }
      } catch (err) {
        console.error("[worker] library tick failed:", err);
      } finally {
        libraryActive = null;
      }
    })();
    return libraryActive;
  }
  await libraryTick();
  const libraryTimer = setInterval(
    () => void libraryTick(),
    env.library.pollMs,
  );
  const libraryCleanupTimer = setInterval(() => {
    void cleanupExpiredLibrary({ db, storage });
  }, 60 * 60_000);
  void cleanupExpiredLibrary({ db, storage });

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[worker] ${signal} — shutting down`);
    clearInterval(timer);
    clearInterval(documentTimer);
    clearInterval(cleanupTimer);
    clearInterval(libraryTimer);
    clearInterval(libraryCleanupTimer);
    // Give an in-flight extraction a moment to finish. If it does not finish
    // in time, the job stays 'processing' and stuck-job recovery retries it.
    if (libraryActive) {
      await Promise.race([
        libraryActive.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ]);
    }
    await db.end().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[worker] failed to start:", err);
  process.exit(1);
});
