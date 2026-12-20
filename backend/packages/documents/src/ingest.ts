/** Validation and file-signature checks for uploaded documents. */

export type UploadKind =
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "txt"
  | "csv"
  | "image"
  | "legacy_office"
  | "unknown";

export interface UploadValidationOk {
  ok: true;
  kind: Exclude<UploadKind, "unknown" | "legacy_office">;
  /** Normalised MIME type stored with the document. */
  mimeType: string;
  title: string;
}

export interface UploadValidationError {
  ok: false;
  reason: string;
  /** True for a type we recognise but cannot process yet. */
  unsupported?: boolean;
}

export type UploadValidation = UploadValidationOk | UploadValidationError;

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
  csv: "text/csv",
  md: "text/plain",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
};

export const SUPPORTED_MIME = new Set(Object.values(MIME_BY_EXT));

function extensionOf(filename: string): string {
  const leaf = filename.split(/[\\/]/).pop() ?? "";
  const dot = leaf.lastIndexOf(".");
  return dot > 0 ? leaf.slice(dot + 1).toLowerCase() : "";
}

function hasPrefix(buffer: Buffer, bytes: number[]): boolean {
  if (buffer.length < bytes.length) return false;
  return bytes.every((byte, index) => buffer[index] === byte);
}

function isZip(buffer: Buffer): boolean {
  return hasPrefix(buffer, [0x50, 0x4b, 0x03, 0x04]);
}

function isOle(buffer: Buffer): boolean {
  return hasPrefix(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
}

function isTexty(buffer: Buffer): boolean {
  // Reject binary content that claims to be text.
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  return !sample.includes(0x00);
}

export interface ZipLimits {
  maxEntries: number;
  maxUncompressedBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 2_000,
  maxUncompressedBytes: 60 * 1024 * 1024,
};

/**
 * Read the ZIP central directory and reject archive bombs before any
 * decompression happens. Works for any ZIP container (DOCX/XLSX/PPTX).
 */
export function checkZipArchive(
  buffer: Buffer,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): { ok: true } | { ok: false; reason: string } {
  const min = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer[i] === 0x50 && buffer[i + 1] === 0x4b && buffer[i + 2] === 0x05 && buffer[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return { ok: false, reason: "the archive is damaged (no ZIP directory)" };
  const entries = buffer.readUInt16LE(eocd + 10);
  const dirSize = buffer.readUInt32LE(eocd + 12);
  const dirOffset = buffer.readUInt32LE(eocd + 16);
  if (entries > limits.maxEntries) {
    return { ok: false, reason: `the archive has too many files (${entries})` };
  }
  if (dirOffset + dirSize > buffer.length) {
    return { ok: false, reason: "the archive directory is invalid" };
  }
  let offset = dirOffset;
  let total = 0;
  let seen = 0;
  while (offset + 46 <= dirOffset + dirSize && seen < entries) {
    if (
      buffer[offset] !== 0x50 || buffer[offset + 1] !== 0x4b ||
      buffer[offset + 2] !== 0x01 || buffer[offset + 3] !== 0x02
    ) {
      return { ok: false, reason: "the archive directory is damaged" };
    }
    const uncompressed = buffer.readUInt32LE(offset + 24);
    if (uncompressed === 0xffffffff) {
      return { ok: false, reason: "the archive is too large (ZIP64 is not supported)" };
    }
    total += uncompressed;
    if (total > limits.maxUncompressedBytes) {
      return {
        ok: false,
        reason: `the archive expands to more than ${limits.maxUncompressedBytes} bytes`,
      };
    }
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    offset += 46 + nameLen + extraLen + commentLen;
    seen += 1;
  }
  if (seen !== entries) return { ok: false, reason: "the archive directory is incomplete" };
  return { ok: true };
}

/** Plain, safe title derived from the filename, with no path or extension. */
export function titleFromFilename(filename: string): string {
  const leaf = (filename.split(/[\\/]/).pop() ?? "document").trim();
  const base = leaf.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim();
  return (base || "Document").slice(0, 120);
}

/**
 * Validate an inbound file before anything is stored or parsed. Rejects empty,
 * oversized and mismatched files and refuses binary content disguised as text.
 */
export function validateUpload(input: {
  buffer: Buffer;
  mimeType?: string | null;
  filename?: string | null;
  maxBytes: number;
}): UploadValidation {
  const { buffer } = input;
  const filename = (input.filename ?? "document").trim() || "document";
  const declaredMime = (input.mimeType ?? "").split(";")[0].trim().toLowerCase();
  const ext = extensionOf(filename);
  const extMime = MIME_BY_EXT[ext];

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, reason: "the file is empty" };
  }
  if (buffer.length > input.maxBytes) {
    return {
      ok: false,
      reason: `the file is ${buffer.length} bytes, above the ${input.maxBytes}-byte limit`,
    };
  }

  // Legacy Office binary formats are recognised but not extracted yet.
  if (isOle(buffer)) {
    if (["doc", "xls", "ppt"].includes(ext) || declaredMime.includes("ms-") || declaredMime.includes("msword")) {
      return {
        ok: false,
        unsupported: true,
        reason:
          "legacy .doc/.xls/.ppt files are not supported yet — save the file as .docx, .xlsx, .pptx or PDF and upload it again",
      };
    }
    return { ok: false, reason: "this file is a legacy binary format and cannot be read safely" };
  }

  if (isZip(buffer)) {
    const kind =
      ext === "docx" || declaredMime.includes("wordprocessingml")
        ? "docx"
        : ext === "xlsx" || declaredMime.includes("spreadsheetml")
          ? "xlsx"
          : ext === "pptx" || declaredMime.includes("presentationml")
            ? "pptx"
            : declaredMime.includes("zip") || ext === "zip"
              ? "unknown"
              : null;
    if (!kind) return { ok: false, reason: "unsupported file type" };
    if (kind === "unknown") return { ok: false, reason: "zip archives are not supported — send the document itself" };
    const zipCheck = checkZipArchive(buffer);
    if (!zipCheck.ok) return { ok: false, reason: zipCheck.reason };
    const mimeType = MIME_BY_EXT[kind];
    return { ok: true, kind, mimeType, title: titleFromFilename(filename) };
  }

  if (hasPrefix(buffer, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return {
      ok: true,
      kind: "pdf",
      mimeType: "application/pdf",
      title: titleFromFilename(filename),
    };
  }

  const isImage =
    hasPrefix(buffer, [0xff, 0xd8, 0xff]) ||
    hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47]) ||
    hasPrefix(buffer, [0x47, 0x49, 0x46, 0x38]) ||
    (hasPrefix(buffer, [0x52, 0x49, 0x46, 0x46]) &&
      buffer.subarray(8, 12).toString("latin1") === "WEBP");
  if (isImage) {
    const mimeType = hasPrefix(buffer, [0xff, 0xd8, 0xff])
      ? "image/jpeg"
      : hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47])
        ? "image/png"
        : hasPrefix(buffer, [0x47, 0x49, 0x46, 0x38])
          ? "image/gif"
          : "image/webp";
    return { ok: true, kind: "image", mimeType, title: titleFromFilename(filename) };
  }

  const claimsPdf = declaredMime === "application/pdf" || ext === "pdf";
  if (claimsPdf) {
    return { ok: false, reason: "the file claims to be a PDF but its content is not a PDF" };
  }

  const claimsText =
    declaredMime.startsWith("text/") ||
    declaredMime === "application/json" ||
    ["txt", "csv", "md", "json"].includes(ext);
  if (claimsText) {
    if (!isTexty(buffer)) {
      return { ok: false, reason: "the file contains binary data and is not readable text" };
    }
    const kind = ext === "csv" || declaredMime === "text/csv" ? "csv" : "txt";
    return {
      ok: true,
      kind,
      mimeType: kind === "csv" ? "text/csv" : "text/plain",
      title: titleFromFilename(filename),
    };
  }

  if (extMime) {
    return {
      ok: false,
      reason: `the file content does not match its type (${ext})`,
    };
  }
  return { ok: false, reason: "this file type is not supported" };
}
