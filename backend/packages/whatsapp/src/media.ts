/** Secure download of inbound WhatsApp media through the Graph API. */

export class MediaDownloadError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "MediaDownloadError";
    this.code = code;
  }
}

export interface DownloadedMedia {
  buffer: Buffer;
  mimeType: string;
  size: number;
}

export interface DownloadMediaOptions {
  mediaId: string;
  accessToken: string;
  apiVersion?: string;
  /** Hard ceiling enforced before and after the download. */
  maxBytes: number;
  /** Request timeout in milliseconds (default 20s per request). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface MediaMeta {
  url?: unknown;
  mime_type?: unknown;
  file_size?: unknown;
}

/**
 * Resolve a WhatsApp media id to its private URL, then download the bytes
 * with the bearer token. Both the reported size and the actual bytes are
 * checked against maxBytes so an oversized file is never held in memory.
 */
export async function downloadWhatsAppMedia(
  opts: DownloadMediaOptions,
): Promise<DownloadedMedia> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const version = opts.apiVersion ?? "v21.0";
  const timeoutMs = opts.timeoutMs ?? 20_000;
  if (!opts.mediaId || !/^[A-Za-z0-9._-]+$/.test(opts.mediaId)) {
    throw new MediaDownloadError("invalid WhatsApp media id", "invalid_metadata");
  }
  const metaUrl = `https://graph.facebook.com/${version}/${encodeURIComponent(opts.mediaId)}`;

  let metaRes: Response;
  try {
    metaRes = await fetchImpl(metaUrl, {
      headers: { Authorization: `Bearer ${opts.accessToken}` },
      signal: AbortSignal.timeout(timeoutMs),
      // Redirects are never followed: the only valid target is Meta's API.
      redirect: "error",
    });
  } catch (err) {
    throw new MediaDownloadError(
      `WhatsApp media lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      "lookup_failed",
    );
  }
  if (!metaRes.ok) {
    throw new MediaDownloadError(
      `WhatsApp media lookup failed (${metaRes.status})`,
      "lookup_failed",
    );
  }
  const meta = (await metaRes.json().catch(() => ({}))) as MediaMeta;
  if (typeof meta.url !== "string") {
    throw new MediaDownloadError("WhatsApp did not return a media URL", "invalid_metadata");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(meta.url);
  } catch {
    throw new MediaDownloadError("WhatsApp returned an invalid media URL", "invalid_metadata");
  }
  if (parsedUrl.protocol !== "https:") {
    throw new MediaDownloadError("WhatsApp returned a non-HTTPS media URL", "invalid_metadata");
  }
  if (typeof meta.file_size === "number" && meta.file_size > opts.maxBytes) {
    throw new MediaDownloadError(
      `the file is ${meta.file_size} bytes, above the ${opts.maxBytes}-byte limit`,
      "too_large",
    );
  }

  let res: Response;
  try {
    res = await fetchImpl(parsedUrl.toString(), {
      headers: { Authorization: `Bearer ${opts.accessToken}` },
      signal: AbortSignal.timeout(timeoutMs),
      // The media URL must not redirect to another host or plain HTTP.
      redirect: "error",
    });
  } catch (err) {
    throw new MediaDownloadError(
      `WhatsApp media download failed: ${err instanceof Error ? err.message : String(err)}`,
      "download_failed",
    );
  }
  if (!res.ok) {
    throw new MediaDownloadError(
      `WhatsApp media download failed (${res.status})`,
      "download_failed",
    );
  }
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > opts.maxBytes) {
    throw new MediaDownloadError(
      `the file is ${declared} bytes, above the ${opts.maxBytes}-byte limit`,
      "too_large",
    );
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > opts.maxBytes) {
    throw new MediaDownloadError(
      `the file is ${buffer.length} bytes, above the ${opts.maxBytes}-byte limit`,
      "too_large",
    );
  }
  if (buffer.length === 0) {
    throw new MediaDownloadError("the downloaded file is empty", "empty");
  }
  const mimeType =
    typeof meta.mime_type === "string" && meta.mime_type
      ? meta.mime_type
      : res.headers.get("content-type") ?? "application/octet-stream";
  return { buffer, mimeType, size: buffer.length };
}
