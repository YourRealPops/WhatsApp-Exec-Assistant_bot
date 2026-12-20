import { checkZipArchive, type UploadKind } from "./ingest.js";

function assertSafeZip(buffer: Buffer): void {
  const check = checkZipArchive(buffer);
  if (!check.ok) throw new Error(check.reason);
}

/** Text content extracted from one document version. */
export interface ExtractionResult {
  status: "done" | "needs_ocr" | "failed";
  text: string;
  extractor: string;
  metadata: Record<string, unknown>;
  error: string | null;
}

/**
 * OCR provider abstraction. No vendor is bundled: the application reports
 * `needs_ocr` clearly instead of pretending a scanned file was read.
 */
export interface OcrProvider {
  readonly kind: string;
  supports(mimeType: string): boolean;
  recognize(input: { buffer: Buffer; mimeType: string }): Promise<string>;
}

export interface ExtractionOptions {
  ocr?: OcrProvider | null;
  maxChars?: number;
}

const DEFAULT_MAX_CHARS = 200_000;

function xmlDecode(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripXmlTags(xml: string): string {
  return xmlDecode(xml.replace(/<[^>]+>/g, ""));
}

function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodePdfString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (/[0-7]/.test(next)) {
      let oct = next;
      while (oct.length < 3 && /[0-7]/.test(raw[i + 1] ?? "")) oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else if (next === "\n") {
      // line continuation
    } else out += next;
  }
  return out;
}

function pdfTextFromStream(stream: string): string {
  if (!/\b(Tj|TJ)\b/.test(stream)) return "";
  // Extract every literal string and join: adequate for text-layer PDFs.
  const parts: string[] = [];
  const re = /\(((?:\\.|[^\\()])*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stream))) {
    parts.push(decodePdfString(match[1]));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

async function extractPdf(buffer: Buffer): Promise<ExtractionResult> {
  const { inflateSync } = await import("node:zlib");
  const raw = buffer.toString("latin1");
  const chunks: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRe.exec(raw))) {
    const data = Buffer.from(match[1], "latin1");
    let content: string | null = null;
    try {
      content = inflateSync(data).toString("latin1");
    } catch {
      content = match[1];
    }
    const text = pdfTextFromStream(content);
    if (text) chunks.push(text);
  }
  const text = tidy(chunks.join("\n"));
  if (text.length < 20) {
    return {
      status: "needs_ocr",
      text: "",
      extractor: "pdf-basic",
      metadata: { pages: (raw.match(/\/Type\s*\/Page\b/g) ?? []).length },
      error:
        "this PDF has no readable text layer (it may be scanned). OCR is not configured.",
    };
  }
  return {
    status: "done",
    text,
    extractor: "pdf-basic",
    metadata: { pages: (raw.match(/\/Type\s*\/Page\b/g) ?? []).length },
    error: null,
  };
}

async function extractDocx(buffer: Buffer): Promise<ExtractionResult> {
  assertSafeZip(buffer);
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(buffer);
  const entry = zip.file("word/document.xml");
  if (!entry) {
    return {
      status: "failed",
      text: "",
      extractor: "docx",
      metadata: {},
      error: "the DOCX file is missing word/document.xml",
    };
  }
  const xml = await entry.async("string");
  const withBreaks = xml
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<w:br\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n");
  const text = tidy(
    withBreaks
      .split("\n")
      .map((line) => stripXmlTags(line))
      .join("\n"),
  );
  return { status: "done", text, extractor: "docx", metadata: {}, error: null };
}

async function extractXlsx(buffer: Buffer): Promise<ExtractionResult> {
  assertSafeZip(buffer);
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(buffer);
  const sharedEntry = zip.file("xl/sharedStrings.xml");
  const shared: string[] = [];
  if (sharedEntry) {
    const xml = await sharedEntry.async("string");
    const siRe = /<si>([\s\S]*?)<\/si>/g;
    let m: RegExpExecArray | null;
    while ((m = siRe.exec(xml))) shared.push(stripXmlTags(m[1]).trim());
  }
  const sheets = Object.keys(zip.files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => {
      const na = Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0);
      const nb = Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);
      return na - nb;
    });
  const blocks: string[] = [];
  for (const sheet of sheets) {
    const xml = await zip.file(sheet)!.async("string");
    const rows: string[] = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml))) {
      const cells: string[] = [];
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1]))) {
        const attrs = cm[1];
        const inner = cm[2];
        const type = attrs.match(/\bt="([^"]*)"/)?.[1] ?? "";
        let value = "";
        if (type === "s") {
          const index = Number(inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? -1);
          value = shared[index] ?? "";
        } else if (type === "inlineStr") {
          value = stripXmlTags(inner).trim();
        } else {
          value = stripXmlTags(inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "").trim();
        }
        cells.push(value);
      }
      if (cells.some((c) => c !== "")) rows.push(cells.join("\t"));
    }
    if (rows.length > 0) blocks.push(`Sheet: ${sheet.split("/").pop()}\n${rows.join("\n")}`);
  }
  const text = tidy(blocks.join("\n\n"));
  return {
    status: "done",
    text,
    extractor: "xlsx",
    metadata: { sheets: sheets.length },
    error: null,
  };
}

async function extractPptx(buffer: Buffer): Promise<ExtractionResult> {
  assertSafeZip(buffer);
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => {
      const na = Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0);
      const nb = Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);
      return na - nb;
    });
  const blocks: string[] = [];
  for (const slide of slides) {
    const xml = await zip.file(slide)!.async("string");
    const lines: string[] = [];
    const paraRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let pm: RegExpExecArray | null;
    while ((pm = paraRe.exec(xml))) {
      const texts: string[] = [];
      const tRe = /<a:t>([\s\S]*?)<\/a:t>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(pm[1]))) texts.push(xmlDecode(tm[1]));
      const line = texts.join("").trim();
      if (line) lines.push(line);
    }
    if (lines.length > 0) blocks.push(lines.join("\n"));
  }
  const text = tidy(blocks.join("\n\n"));
  return {
    status: "done",
    text,
    extractor: "pptx",
    metadata: { slides: slides.length },
    error: null,
  };
}

/**
 * Extract readable text from one uploaded version. Unsupported, scanned or
 * corrupt files return a clear status instead of throwing away the upload.
 */
export async function extractDocumentText(input: {
  buffer: Buffer;
  kind: UploadKind | string;
  mimeType: string;
  filename?: string;
  options?: ExtractionOptions;
}): Promise<ExtractionResult> {
  const maxChars = input.options?.maxChars ?? DEFAULT_MAX_CHARS;
  const limit = (result: ExtractionResult): ExtractionResult => {
    if (result.text.length <= maxChars) return result;
    return {
      ...result,
      text: result.text.slice(0, maxChars),
      metadata: { ...result.metadata, truncated: true, originalChars: result.text.length },
    };
  };

  try {
    if (input.kind === "txt" || input.kind === "csv") {
      const text = tidy(input.buffer.toString("utf8").replace(/^\uFEFF/, ""));
      return limit({
        status: "done",
        text,
        extractor: input.kind,
        metadata: {},
        error: null,
      });
    }
    if (input.kind === "pdf") {
      const pdf = await extractPdf(input.buffer);
      if (pdf.status === "needs_ocr" && input.options?.ocr?.supports(input.mimeType)) {
        const ocr = input.options.ocr;
        try {
          const text = tidy(await ocr.recognize({ buffer: input.buffer, mimeType: input.mimeType }));
          if (text) {
            return limit({
              status: "done",
              text,
              extractor: `ocr:${ocr.kind}`,
              metadata: { ...pdf.metadata, ocr: true },
              error: null,
            });
          }
        } catch (err) {
          return {
            ...pdf,
            metadata: { ...pdf.metadata, ocr: true, ocrError: err instanceof Error ? err.message : String(err) },
            error: `OCR failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      return limit(pdf);
    }
    if (input.kind === "docx") return limit(await extractDocx(input.buffer));
    if (input.kind === "xlsx") return limit(await extractXlsx(input.buffer));
    if (input.kind === "pptx") return limit(await extractPptx(input.buffer));
    if (input.kind === "image") {
      if (input.options?.ocr && input.options.ocr.supports(input.mimeType)) {
        try {
          const text = tidy(
            await input.options.ocr.recognize({ buffer: input.buffer, mimeType: input.mimeType }),
          );
          return limit({
            status: "done",
            text,
            extractor: `ocr:${input.options.ocr.kind}`,
            metadata: {},
            error: null,
          });
        } catch (err) {
          return {
            status: "failed",
            text: "",
            extractor: `ocr:${input.options.ocr.kind}`,
            metadata: {},
            error: `OCR failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      return {
        status: "needs_ocr",
        text: "",
        extractor: "none",
        metadata: {},
        error: "this is an image; OCR is not configured so I cannot read its text yet.",
      };
    }
    if (input.kind === "legacy_office") {
      return {
        status: "failed",
        text: "",
        extractor: "none",
        metadata: {},
        error:
          "legacy .doc/.xls/.ppt files are not supported yet — save as .docx, .xlsx, .pptx or PDF and upload again",
      };
    }
    return {
      status: "failed",
      text: "",
      extractor: "none",
      metadata: {},
      error: "this file type is not supported",
    };
  } catch (err) {
    return {
      status: "failed",
      text: "",
      extractor: String(input.kind),
      metadata: {},
      error: `could not read the file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Chunking for retrieval
// ---------------------------------------------------------------------------

export interface ChunkOptions {
  /** Target characters per chunk. */
  maxChars?: number;
  /** Characters repeated from the previous chunk for context. */
  overlap?: number;
}

/**
 * Split text into overlapping chunks that prefer paragraph and sentence
 * boundaries. The chunks are what full-text search indexes.
 */
export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  const maxChars = Math.max(200, Math.trunc(opts.maxChars ?? 1200));
  const overlap = Math.min(
    Math.max(0, Math.trunc(opts.overlap ?? 200)),
    Math.floor(maxChars / 2),
  );
  const clean = tidy(text);
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + maxChars, clean.length);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const paragraph = window.lastIndexOf("\n\n");
      const sentence = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
      const space = window.lastIndexOf(" ");
      if (paragraph > maxChars * 0.4) end = start + paragraph + 2;
      else if (sentence > maxChars * 0.5) end = start + sentence + 2;
      else if (space > maxChars * 0.6) end = start + space + 1;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    const next = Math.max(end - overlap, start + 1);
    start = next;
  }
  return chunks;
}
