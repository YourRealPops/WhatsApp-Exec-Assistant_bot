import { createDb, encryptLegacyTokens, runMigrations } from "@exec-assistant/db";
import { createConfiguredSender } from "@exec-assistant/whatsapp";
import { env } from "./config/env.js";
import { createConfiguredStorage } from "@exec-assistant/storage";
import { createApp } from "./app.js";
import type { PipelineDeps } from "./pipeline.js";

async function main(): Promise<void> {
  const db = createDb(env.databaseUrl(), { max: 5 });
  await runMigrations(db);
  console.log("[api] migrations ok");

  const sender = createConfiguredSender({
    mode: env.senderMode,
    accessToken: env.meta.tryAccessToken(),
    phoneNumberId: env.meta.tryPhoneNumberId(),
    apiVersion: env.meta.apiVersion,
  });

  const llm = {
    baseUrl: env.llm.baseUrl,
    apiKey: env.llm.apiKey,
    model: env.llm.model,
  };

  // Backfill: rows written before encryption exists are rotated so the
  // database never holds plaintext OAuth tokens again. This block runs only
  // inside main(), where top-level await is legal.
  if (env.google.tokenKey) {
    const { encryptToken } = await import("@exec-assistant/calendar");
    const changed = await encryptLegacyTokens(db, {
      isEncrypted: (v) => v.startsWith("v1:"),
      encrypt: (value) => encryptToken(value, env.google.tokenKey!),
    });
    if (changed > 0) console.log(`[api] encrypted ${changed} legacy token row(s)`);
  }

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
  if (storageWarning) console.warn(`[api] storage: ${storageWarning}`);

  const pipeline: PipelineDeps = {
    db,
    sender,
    storage,
    meta: {
      accessToken: env.meta.tryAccessToken(),
      apiVersion: env.meta.apiVersion,
    },
    documentLibrary: env.documentLibrary,
    features: env.features,
    llm,
    devCalendar: env.devCalendar,
    defaultTimezone: env.defaultTimezone,
    publicBaseUrl: env.publicBaseUrl,
    oauthStateSecret: env.google.stateSecret,
    google: env.google.configured
      ? { clientId: env.google.clientId!, clientSecret: env.google.clientSecret!, tokenKey: env.google.tokenKey }
      : null,
    approvalTtlMinutes: env.approvalTtlMinutes,
    calendarFreshnessMs: env.calendarFreshnessMs,
    lookaheadDays: env.lookaheadDays,
    reminderOffsets: env.reminderOffsets,
    maxOffsetMinutes: env.maxOffsetMinutes,
    document: env.document,
  };

  const app = createApp({
    pipeline,
    db,
    webhook: {
      appSecret: env.meta.tryAppSecret(),
      verifyToken: env.meta.tryVerifyToken(),
      allowUnsigned: env.allowUnsignedWebhook,
    },
    auth: {
      db,
      clientId: env.google.clientId,
      clientSecret: env.google.clientSecret,
      redirectUri: env.google.redirectUri,
      configured: env.google.configured,
      stateSecret: env.google.stateSecret,
      debugRoutes: env.debugRoutes,
    },
    debug: env.debugRoutes,
  });

  const server = app.listen(env.port, () => {
    console.log(`[api] listening on port ${env.port}`);
    console.log(`[api]   sender:   ${sender.kind}`);
    console.log(
      `[api]   llm:      ${llm.apiKey ? `${llm.model} @ ${llm.baseUrl}` : "disabled (rule-based fallback)"}`,
    );
    console.log(
      `[api]   calendar: ${env.devCalendar ? "dev fixtures (set GOOGLE_* to go live)" : "google only"}`,
    );
    console.log(`[api]   webhook:  ${env.publicBaseUrl}/webhook`);
  });

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[api] ${signal} — shutting down`);
    server.close();
    await db.end().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[api] failed to start:", err);
  process.exit(1);
});
