import { createHash, createHmac } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";

export interface StorageResult {
  key: string;
  size: number;
  contentType: string;
}

/**
 * Private object-storage abstraction. Binaries are never served from a public
 * bucket: callers either stream them through the application or mint a
 * short-lived signed URL.
 */
export interface DocumentStorage {
  readonly kind: string;
  upload(key: string, file: Buffer, contentType: string): Promise<StorageResult>;
  download(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  getSignedUrl(key: string, expiresInSeconds: number): Promise<string>;
}

export class StorageNotFoundError extends Error {
  constructor(key: string) {
    super(`stored object not found: ${key}`);
    this.name = "StorageNotFoundError";
  }
}

export class StorageConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageConfigError";
  }
}

/** Keys are relative, slash-separated, and can never escape the storage root. */
export function assertStorageKey(key: string): string {
  const clean = key.trim();
  if (!clean) throw new Error("storage key is required");
  if (clean.includes("\\") || clean.startsWith("/") || isAbsolute(clean)) {
    throw new Error("storage key must be a relative slash-separated path");
  }
  const parts = clean.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error("storage key contains an invalid path segment");
  }
  if (clean.length > 512) throw new Error("storage key is too long");
  return clean;
}

/** Build a predictable private key for one stored version. */
export function documentStorageKey(input: {
  userId: string;
  documentId: string;
  version: number;
  filename: string;
}): string {
  const safeUser = input.userId.replace(/[^a-zA-Z0-9-]/g, "");
  const safeDoc = input.documentId.replace(/[^a-zA-Z0-9-]/g, "");
  const leaf = input.filename.split(/[\\/]/).pop() ?? "";
  const base = leaf
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^[._]+/, "")
    .slice(0, 100);
  return assertStorageKey(
    `users/${safeUser}/documents/${safeDoc}/v${input.version}/${base || "file"}`,
  );
}

// ---------------------------------------------------------------------------
// Local private directory (development, tests, single-instance deployments)
// ---------------------------------------------------------------------------

export class LocalStorage implements DocumentStorage {
  readonly kind = "local";
  private readonly root: string;

  constructor(root: string) {
    if (!root || !root.trim()) throw new StorageConfigError("local storage root is required");
    this.root = resolve(root);
  }

  private pathFor(key: string): string {
    const safe = assertStorageKey(key);
    const full = resolve(join(this.root, normalize(safe)));
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new Error("storage key escapes the storage root");
    }
    return full;
  }

  async upload(key: string, file: Buffer, contentType: string): Promise<StorageResult> {
    const full = this.pathFor(key);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    await writeFile(full, file, { mode: 0o600 });
    return { key, size: file.length, contentType };
  }

  async download(key: string): Promise<Buffer> {
    const full = this.pathFor(key);
    try {
      return await readFile(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new StorageNotFoundError(key);
      }
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    const full = this.pathFor(key);
    await rm(full, { force: true });
  }

  async getSignedUrl(key: string, _expiresInSeconds: number): Promise<string> {
    // The local provider is not an HTTP service, so there is no URL to hand out.
    throw new StorageConfigError(
      `the local storage provider cannot mint signed URLs for ${assertStorageKey(key)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// S3-compatible private object storage (SigV4, no extra dependency)
// ---------------------------------------------------------------------------

export interface S3StorageConfig {
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  endpoint?: string;
  /** Force path-style URLs (needed by MinIO, R2 and most S3-compatible hosts). */
  forcePathStyle?: boolean;
  /** Per-request timeout in milliseconds (default 30s). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function amzDate(date: Date): { stamp: string; short: string } {
  const iso = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return { stamp: iso, short: iso.slice(0, 8) };
}

function encodeKey(key: string): string {
  return assertStorageKey(key)
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

export class S3Storage implements DocumentStorage {
  readonly kind = "s3";
  private readonly cfg: S3StorageConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(cfg: S3StorageConfig) {
    if (!cfg.bucket || !cfg.region || !cfg.accessKey || !cfg.secretKey) {
      throw new StorageConfigError(
        "S3 storage requires STORAGE_BUCKET, STORAGE_REGION, STORAGE_ACCESS_KEY and STORAGE_SECRET_KEY",
      );
    }
    if (cfg.endpoint) {
      let parsed: URL;
      try {
        parsed = new URL(cfg.endpoint);
      } catch {
        throw new StorageConfigError("STORAGE_ENDPOINT must be a valid URL");
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new StorageConfigError("STORAGE_ENDPOINT must use http or https");
      }
    }
    this.cfg = cfg;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.now = cfg.now ?? (() => new Date());
  }

  private endpoint(): string {
    const raw = this.cfg.endpoint?.trim();
    if (raw) return raw.replace(/\/$/, "");
    return `https://s3.${this.cfg.region}.amazonaws.com`;
  }

  private pathFor(key: string): string {
    const encoded = encodeKey(key);
    const pathStyle = this.cfg.forcePathStyle ?? !!this.cfg.endpoint;
    return pathStyle
      ? `/${encodeURIComponent(this.cfg.bucket)}/${encoded}`
      : `/${encoded}`;
  }

  private host(): string {
    const endpoint = this.endpoint();
    const url = new URL(endpoint);
    if (!(this.cfg.forcePathStyle ?? !!this.cfg.endpoint)) {
      return `${this.cfg.bucket}.${url.host}`;
    }
    return url.host;
  }

  private canonicalUri(key: string): string {
    const pathStyle = this.cfg.forcePathStyle ?? !!this.cfg.endpoint;
    return pathStyle
      ? `/${encodeURIComponent(this.cfg.bucket)}/${encodeKey(key)}`
      : `/${encodeKey(key)}`;
  }

  /** SigV4-signed HTTP request against the bucket. */
  private async request(
    method: "GET" | "PUT" | "DELETE",
    key: string,
    body?: Buffer,
    contentType?: string,
  ): Promise<Response> {
    const date = this.now();
    const { stamp, short } = amzDate(date);
    const host = this.host();
    const uri = this.canonicalUri(key);
    const payloadHash = sha256Hex(body ?? Buffer.alloc(0));
    const headers: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": stamp,
      ...(contentType ? { "content-type": contentType } : {}),
    };
    const headerKeys = Object.keys(headers).sort();
    const canonicalHeaders = headerKeys
      .map((name) => `${name}:${headers[name].trim()}\n`)
      .join("");
    const signedHeaders = headerKeys.join(";");
    const canonicalRequest = [
      method,
      uri,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");
    const scope = `${short}/${this.cfg.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      stamp,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const kDate = hmac(`AWS4${this.cfg.secretKey}`, short);
    const kRegion = hmac(kDate, this.cfg.region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    const authorization = `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const url = `${this.endpoint()}${uri}`;
    const timeoutMs = this.cfg.timeoutMs ?? 30_000;
    try {
      return await this.fetchImpl(url, {
        method,
        headers: { ...headers, Authorization: authorization },
        body: body ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch (err) {
      throw new Error(
        `object storage request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async upload(key: string, file: Buffer, contentType: string): Promise<StorageResult> {
    assertStorageKey(key);
    const res = await this.request("PUT", key, file, contentType);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`object storage upload failed (${res.status}): ${text.slice(0, 200)}`);
    }
    return { key, size: file.length, contentType };
  }

  async download(key: string): Promise<Buffer> {
    assertStorageKey(key);
    const res = await this.request("GET", key);
    if (res.status === 404) throw new StorageNotFoundError(key);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`object storage download failed (${res.status}): ${text.slice(0, 200)}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    assertStorageKey(key);
    const res = await this.request("DELETE", key);
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new Error(`object storage delete failed (${res.status}): ${text.slice(0, 200)}`);
    }
  }

  /** Presigned GET URL, valid for at most 7 days (S3's hard limit). */
  async getSignedUrl(key: string, expiresInSeconds: number): Promise<string> {
    assertStorageKey(key);
    const expires = Math.min(Math.max(Math.trunc(expiresInSeconds), 1), 604_800);
    const date = this.now();
    const { stamp, short } = amzDate(date);
    const host = this.host();
    const uri = this.canonicalUri(key);
    const scope = `${short}/${this.cfg.region}/s3/aws4_request`;
    const params: Record<string, string> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.cfg.accessKey}/${scope}`,
      "X-Amz-Date": stamp,
      "X-Amz-Expires": String(expires),
      "X-Amz-SignedHeaders": "host",
    };
    const canonicalQuery = Object.keys(params)
      .sort()
      .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params[name])}`)
      .join("&");
    const canonicalRequest = [
      "GET",
      uri,
      canonicalQuery,
      `host:${host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      stamp,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const kDate = hmac(`AWS4${this.cfg.secretKey}`, short);
    const kRegion = hmac(kDate, this.cfg.region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    return `${this.endpoint()}${uri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface StorageEnvConfig {
  provider?: string;
  bucket?: string;
  region?: string;
  endpoint?: string;
  accessKey?: string;
  secretKey?: string;
  localDir?: string;
}

/**
 * Choose the storage provider from configuration. When no provider is set the
 * local private directory is used and a warning is returned so the operator
 * knows uploads are single-instance only.
 */
export function createConfiguredStorage(
  cfg: StorageEnvConfig,
  opts: { production?: boolean } = {},
): {
  storage: DocumentStorage;
  warning: string | null;
} {
  const provider = (cfg.provider ?? "").trim().toLowerCase();
  if (provider === "s3" || provider === "r2" || provider === "minio") {
    return {
      storage: new S3Storage({
        bucket: cfg.bucket ?? "",
        region: cfg.region ?? "",
        accessKey: cfg.accessKey ?? "",
        secretKey: cfg.secretKey ?? "",
        endpoint: cfg.endpoint,
      }),
      warning: null,
    };
  }
  if (provider && provider !== "local") {
    throw new StorageConfigError(`unknown STORAGE_PROVIDER: ${cfg.provider}`);
  }
  // Local storage is single-instance only. In production it could split
  // uploads across instances or lose them on redeploy, so refuse to start.
  if (opts.production) {
    throw new StorageConfigError(
      "STORAGE_PROVIDER must be set to s3, r2 or minio in production; local storage is single-instance only and is not safe for multi-instance deployments",
    );
  }
  const dir = cfg.localDir?.trim() || join(process.cwd(), "data", "documents");
  return {
    storage: new LocalStorage(dir),
    warning:
      provider === "local"
        ? null
        : "STORAGE_PROVIDER is not set — using local private directory storage (single instance only)",
  };
}
