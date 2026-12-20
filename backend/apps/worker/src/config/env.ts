import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { config as dotenvConfig } from "dotenv";
import { parseTokenKey } from "@exec-assistant/calendar";

/**
 * Load env files up the directory chain: the monorepo root .env is canonical
 * (values from it win), nearer files only fill in gaps.
 */
function loadDotenv(): void {
  const files: string[] = [];
  let dir = process.cwd();
  for (let i = 0; i < 10; i++) {
    const candidate = join(dir, ".env");
    if (existsSync(candidate)) files.push(candidate);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (files.length === 0) {
    dotenvConfig();
    return;
  }
  for (const file of files.reverse()) {
    dotenvConfig({ path: file });
  }
}
loadDotenv();

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
}

function optional(key: string): string | undefined {
  const value = process.env[key]?.trim();
  return value ? value : undefined;
}

function bool(key: string, fallback: boolean): boolean {
  const value = optional(key);
  if (value === undefined) return fallback;
  return value === "true" || value === "1" || value === "yes";
}

function num(key: string, fallback: number): number {
  const value = Number(optional(key));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function parseOffsets(raw: string | undefined): number[] {
  const list = (raw ?? "15,10,5,0")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return list.length > 0 ? list : [15, 10, 5, 0];
}

const offsets = parseOffsets(optional("REMINDER_OFFSETS"));

/**
 * Explicit ALARM_MODE wins; otherwise alarms go live as soon as Twilio
 * credentials exist, mirroring how DEV_CALENDAR follows GOOGLE_CLIENT_ID.
 */
function alarmMode(): "off" | "console" | "twilio" {
  const raw = optional("ALARM_MODE")?.toLowerCase();
  if (raw === "off" || raw === "console" || raw === "twilio") return raw;
  const hasCreds =
    Boolean(optional("TWILIO_ACCOUNT_SID")) &&
    Boolean(optional("TWILIO_FROM_NUMBER")) &&
    Boolean(optional("TWILIO_AUTH_TOKEN") || optional("TWILIO_API_SECRET"));
  return hasCreds ? "twilio" : "console";
}

export const env = {
  databaseUrl(): string {
    return requireEnv("DATABASE_URL");
  },
  tickMs: num("TICK_MS", 15_000),
  syncIntervalMs: num("SYNC_INTERVAL_MIN", 5) * 60_000,
  offsets,
  maxOffsetMinutes: Math.max(...offsets),
  lookaheadDays: num("LOOKAHEAD_DAYS", 14),
  maxSendAttempts: num("MAX_SEND_ATTEMPTS", 3),
  batchSize: num("DISPATCH_BATCH", 50),
  defaultTimezone: optional("DEFAULT_TIMEZONE") ?? systemTimezone(),
  senderMode: (optional("SENDER") ?? "console") as "console" | "whatsapp",
  devCalendar: bool("DEV_CALENDAR", !optional("GOOGLE_CLIENT_ID")),
  google: {
    clientId: optional("GOOGLE_CLIENT_ID"),
    clientSecret: optional("GOOGLE_CLIENT_SECRET"),
    /**
     * At-rest token key. Required once the API stores encrypted v1: tokens:
     * the worker must decrypt before calling Google and re-encrypt refreshes.
     * A plaintext legacy row still works without it.
     */
    tokenKey: (() => {
      const raw = optional("TOKEN_ENCRYPTION_KEY");
      return raw ? parseTokenKey(raw) : null;
    })(),
  },
  maxSyncAttempts: num("MAX_SYNC_ATTEMPTS", 3),
  /** Same OpenAI-compatible settings as the API; powers general documents. */
  llm: {
    baseUrl: optional("LLM_BASE_URL") ?? "https://api.openai.com/v1",
    apiKey: optional("LLM_API_KEY") ?? "",
    model: optional("LLM_MODEL") ?? "gpt-4o-mini",
  },
  document: {
    concurrency: Math.min(num("DOCUMENT_CONCURRENCY", 2), 5),
    pollMs: num("DOCUMENT_POLL_MS", 5_000),
    retentionDays: num("DOCUMENT_RETENTION_DAYS", 7),
    maxBytes: num("DOCUMENT_MAX_BYTES", 16 * 1024 * 1024),
    maxEvents: num("DOCUMENT_MAX_EVENTS", 500),
    tmpDir: optional("DOCUMENT_TMP_DIR"),
  },
  /** Private object storage for uploaded documents (same vars as the API). */
  storage: {
    provider: optional("STORAGE_PROVIDER"),
    bucket: optional("STORAGE_BUCKET"),
    region: optional("STORAGE_REGION"),
    endpoint: optional("STORAGE_ENDPOINT"),
    accessKey: optional("STORAGE_ACCESS_KEY"),
    secretKey: optional("STORAGE_SECRET_KEY"),
    localDir: optional("STORAGE_LOCAL_DIR"),
  },
  /** Uploaded-document extraction jobs and chunking. */
  library: {
    concurrency: Math.min(num("DOCUMENT_LIBRARY_CONCURRENCY", 2), 5),
    pollMs: num("DOCUMENT_LIBRARY_POLL_MS", 5_000),
    chunkSize: num("DOCUMENT_CHUNK_SIZE", 1200),
    chunkOverlap: num("DOCUMENT_CHUNK_OVERLAP", 200),
    /** Hard timeout per extraction job (kills a hung parser/OCR call). */
    jobTimeoutMs: num("DOCUMENT_JOB_TIMEOUT_MS", 120_000),
  },
  /** OCR provider (none by default; tesseract CLI when configured). */
  ocr: {
    provider: optional("OCR_PROVIDER"),
    command: optional("OCR_TESSERACT_PATH"),
    pdftoppm: optional("OCR_PDFTOPPM_PATH"),
    language: optional("OCR_LANGUAGE"),
    maxPages: num("OCR_MAX_PAGES", 10),
    timeoutMs: num("OCR_TIMEOUT_MS", 60_000),
  },
  /** Malware scanner policy. */
  malware: {
    provider: optional("MALWARE_SCAN_PROVIDER"),
    clamavHost: optional("CLAMAV_HOST"),
    clamavPort: num("CLAMAV_PORT", 3310),
    required: bool("MALWARE_SCAN_REQUIRED", false),
  },
  production:
    (optional("APP_ENV") ?? optional("NODE_ENV") ?? "").toLowerCase() === "production",
  /**
   * Enforce that local storage is only used in development / test.
   * In staging or production the storage provider must be s3/r2/minio.
   */
  enforceStorageProvider: () => {
    const provider = optional("STORAGE_PROVIDER");
    const appEnv = (optional("APP_ENV") ?? optional("NODE_ENV") ?? "").toLowerCase();
    if (appEnv === "production" || appEnv === "staging") {
      if (!provider || provider === "local") {
        throw new Error(
          `APP_ENV=${appEnv} requires a non-local storage provider (s3, r2 or minio). Set STORAGE_PROVIDER to an S3-compatible provider and configure its bucket, region and credentials.`,
        );
      }
    }
  },
  /**
   * When MALWARE_SCAN_REQUIRED is true a clean scan must be established before extraction proceeds.
   */
  enforceMalwareRequired: () => {
    const required = bool("MALWARE_SCAN_REQUIRED", false);
    const provider = optional("MALWARE_SCAN_PROVIDER");
    if (required && (!provider || provider === "none")) {
      throw new Error(
        `MALWARE_SCAN_REQUIRED=true but no malware scanner provider configured. Set MALWARE_SCAN_PROVIDER to clamav and configure CLAMAV_HOST/CLAMAV_PORT.`,
      );
    }
  },
  /**
   * Grace period (ms) for orphan-object reconciliation. New objects are never
   * deleted before this period elapses.
   */
  orphanGracePeriodMs: num("ORPHAN_GRACE_PERIOD_MS", 86_400_000),
  /**
   * Reconnect links are minted here, so the worker needs the public URL and
   * the state secret too. Both are optional: if either is missing the worker
   * still syncs, but skips the proactive "reconnect" message.
   */
  publicBaseUrl: optional("PUBLIC_BASE_URL"),
  oauthStateSecret: optional("OAUTH_STATE_SECRET"),
  meta: {
    apiVersion: optional("META_API_VERSION") ?? "v21.0",
    accessToken: optional("META_ACCESS_TOKEN"),
    phoneNumberId: optional("META_PHONE_NUMBER_ID"),
  },
  /**
   * Proactive sends outside the 24h session window must use a pre-approved
   * utility template. Set REMINDER_TEMPLATE_NAME to switch the ladder to it;
   * params are [title, time] — design your template copy around that.
   */
  reminderTemplate: {
    name: optional("REMINDER_TEMPLATE_NAME"),
    language: optional("REMINDER_TEMPLATE_LANGUAGE") ?? "en",
  },
  /**
   * Reminder alarms: a reminder flagged as an alarm also rings the user's
   * phone and reads the reminder out loud. ALARM_MODE=off disables it.
   */
  alarm: {
    mode: alarmMode(),
    voice: optional("ALARM_VOICE") ?? "Polly.Joanna",
    language: optional("ALARM_LANGUAGE") ?? "en-US",
    ringSeconds: num("ALARM_RING_SECONDS", 30),
  },
  twilio: {
    accountSid: optional("TWILIO_ACCOUNT_SID"),
    apiKey: optional("TWILIO_API_KEY"),
    apiSecret: optional("TWILIO_API_SECRET"),
    authToken: optional("TWILIO_AUTH_TOKEN"),
    from: optional("TWILIO_FROM_NUMBER"),
  },
};
