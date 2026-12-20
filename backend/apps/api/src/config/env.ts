import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { config as dotenvConfig } from "dotenv";
import { MIN_OAUTH_STATE_SECRET_LENGTH, parseTokenKey } from "@exec-assistant/calendar";

/**
 * Load env files up the directory chain: the monorepo root .env is canonical
 * (values from it win), nearer files like apps/api/.env only fill in gaps.
 * First loaded wins because dotenv never overrides an existing key.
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
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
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





function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Same ladder format as the worker: "15,10,5,0". */
function parseOffsets(raw: string | undefined): number[] {
  const list = (raw ?? "15,10,5,0")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return list.length > 0 ? list : [15, 10, 5, 0];
}

const reminderOffsets = parseOffsets(optional("REMINDER_OFFSETS"));

const port = Number(process.env.PORT ?? 3000);
const publicBaseUrl = optional("PUBLIC_BASE_URL") ?? `http://localhost:${port}`;
const googleClientId = optional("GOOGLE_CLIENT_ID");
const googleClientSecret = optional("GOOGLE_CLIENT_SECRET");
const oauthStateSecret = optional("OAUTH_STATE_SECRET");

// The connect/callback state is only trustworthy if it is signed, so Google
// OAuth is unusable without a secret: fail at boot rather than at the first
// consent screen.
if (googleClientId && googleClientSecret) {
  if (!oauthStateSecret || oauthStateSecret.length < MIN_OAUTH_STATE_SECRET_LENGTH) {
    throw new Error(
      `OAUTH_STATE_SECRET must be set to at least ${MIN_OAUTH_STATE_SECRET_LENGTH} characters when GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are configured (generate one with: openssl rand -base64 32). See .env.example.`,
    );
  }
}

export const env = {
  port,
  publicBaseUrl,
  databaseUrl(): string {
    return requireEnv("DATABASE_URL");
  },
  senderMode: (optional("SENDER") ?? "console") as "console" | "whatsapp",
  allowUnsignedWebhook: bool("ALLOW_UNSIGNED_WEBHOOK", false),
  debugRoutes: bool("DEBUG_ROUTES", false),
  defaultTimezone: optional("DEFAULT_TIMEZONE") ?? systemTimezone(),
  // Fixture calendar (standup / investor call / gym) until Google is connected.
  devCalendar: bool("DEV_CALENDAR", !googleClientId),
  // Read lazily so `pnpm dev:api` still boots with a blank .env — they only
  // throw the moment the code path actually needs them.
  meta: {
    get appSecret() {
      return requireEnv("META_APP_SECRET");
    },
    get verifyToken() {
      return requireEnv("META_VERIFY_TOKEN");
    },
    get accessToken() {
      return requireEnv("META_ACCESS_TOKEN");
    },
    get phoneNumberId() {
      return requireEnv("META_PHONE_NUMBER_ID");
    },
    apiVersion: optional("META_API_VERSION") ?? "v21.0",
    /** Non-throwing variants for dev-mode paths. */
    tryAppSecret: () => optional("META_APP_SECRET"),
    tryVerifyToken: () => optional("META_VERIFY_TOKEN"),
    tryAccessToken: () => optional("META_ACCESS_TOKEN"),
    tryPhoneNumberId: () => optional("META_PHONE_NUMBER_ID"),
  },

  intro: {
    templateName: optional("INTRO_TEMPLATE_NAME"),
    templateLanguage: optional("INTRO_TEMPLATE_LANGUAGE") ?? "en",
  },

  llm: {
    baseUrl: optional("LLM_BASE_URL") ?? "https://api.openai.com/v1",
    apiKey: optional("LLM_API_KEY") ?? "",
    model: optional("LLM_MODEL") ?? "gpt-4o-mini",
  },

  google: {
    clientId: googleClientId,
    clientSecret: googleClientSecret,
    redirectUri: `${publicBaseUrl}/auth/google/callback`,
    configured: !!(googleClientId && googleClientSecret),
    stateSecret: oauthStateSecret,
    /** AES-256-GCM key (32 bytes) for tokens at rest.
     *
     * `env.google.tokenKey` used to self-reference (it read `env.tokenKey`
     * from the same object), which produced both a circular initialiser and
     * an implicit `any`. This is the only field whose value is not known
     * while the module is initialising, so its value is resolved on first
     * read and cached. The accessor reads the canonical environment variable
     * `TOKEN_ENCRYPTION_KEY` (see `crypto.ts` for the key-generation command)
     * and rejects anything that is not a 32-byte key, which is the correct
     * fail-fast behaviour for the first boot that does configure it.
     */
    get tokenKey(): Buffer {
      if (googleTokenKeyCache !== undefined) return googleTokenKeyCache;
      const raw = process.env.TOKEN_ENCRYPTION_KEY;
      if (raw === undefined) {
        throw new Error(
          "TOKEN_ENCRYPTION_KEY is not set — generate one with: openssl rand -base64 32",
        );
      }
      googleTokenKeyCache = parseTokenKey(raw);
      return googleTokenKeyCache;
    },
  },
  approvalTtlMinutes: num("APPROVAL_TTL_MINUTES", 15),
  /**
   * On-demand calendar reads refresh from Google when the local copy is older
   * than this. 0 (the default) refreshes on every calendar read, so an event
   * created directly in Google is visible on the next request. Set a positive
   * number to batch reads and accept up to that much staleness.
   */
  calendarFreshnessMs: nonNegativeNum("CALENDAR_FRESHNESS_MIN", 0) * 60_000,
  lookaheadDays: num("LOOKAHEAD_DAYS", 14),
  reminderOffsets,
  maxOffsetMinutes: Math.max(...reminderOffsets),
  document: {
    maxEvents: num("DOCUMENT_MAX_EVENTS", 500),
    maxDays: num("DOCUMENT_MAX_DAYS", 31),
  },
  /** Private object storage for uploaded documents (Phase 2). */
  storage: {
    provider: optional("STORAGE_PROVIDER"),
    bucket: optional("STORAGE_BUCKET"),
    region: optional("STORAGE_REGION"),
    endpoint: optional("STORAGE_ENDPOINT"),
    accessKey: optional("STORAGE_ACCESS_KEY"),
    secretKey: optional("STORAGE_SECRET_KEY"),
    localDir: optional("STORAGE_LOCAL_DIR"),
  },
  /** OCR is not bundled; without a provider scanned files report needs_ocr. */
  ocr: {
    provider: optional("OCR_PROVIDER"),
    command: optional("OCR_TESSERACT_PATH"),
    pdftoppm: optional("OCR_PDFTOPPM_PATH"),
    language: optional("OCR_LANGUAGE"),
    maxPages: num("OCR_MAX_PAGES", 10),
    timeoutMs: num("OCR_TIMEOUT_MS", 60_000),
  },
  /** Malware scanning: none (default), or clamav (private clamd). */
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
  /** Personal document library limits and retention. */
  documentLibrary: {
    maxBytes: num("DOCUMENT_MAX_BYTES", 16 * 1024 * 1024),
    retentionDays: num("DOCUMENT_TEMP_RETENTION_DAYS", 7),
    chunkSize: num("DOCUMENT_CHUNK_SIZE", 1200),
    chunkOverlap: num("DOCUMENT_CHUNK_OVERLAP", 200),
  },
  /** Phase feature flags (default on). */
  features: {
    profiles: bool("FEATURE_PROFILES_ENABLED", true),
    documents: bool("FEATURE_DOCUMENT_INTELLIGENCE_ENABLED", true),
  },
};

/** Cache for the lazily resolved AES-256-GCM token key (see `env.google.tokenKey`).
 *
 * `env.google.tokenKey` used to self-reference (it read `env.tokenKey` from
 * the same object), which produced both a circular initialiser and an
 * implicit `any`. This is the only field whose value is not known while the
 * module is initialising, so its value is computed once on first read and
 * then shared by every reader (the getter, `index.ts` and `routes/auth.ts`).
 *
 * `parseTokenKey` is imported once here from `@exec-assistant/calendar`,
 * the module that already defines it, so the exported `env` object has no
 * circular self-reference and every reader after the first gets the same
 * stable key.
 */
let googleTokenKeyCache: Buffer | undefined;

function num(key: string, fallback: number): number {
  const value = Number(optional(key));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeNum(key: string, fallback: number): number {
  const raw = optional(key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
