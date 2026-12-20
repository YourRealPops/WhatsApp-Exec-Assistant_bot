import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** OCR provider abstraction. Extractors call this only when text is missing. */
export interface OcrEngine {
  readonly kind: string;
  /** True when the provider can read this MIME type. */
  supports(mimeType: string): boolean;
  recognize(input: { buffer: Buffer; mimeType: string }): Promise<string>;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
  opts: { timeoutMs: number },
) => Promise<CommandResult>;

const defaultRunner: CommandRunner = (command, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: opts.timeoutMs,
        maxBuffer: 20 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) reject(err);
        else resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

export interface TesseractConfig {
  /** Path/name of the tesseract binary (default "tesseract"). */
  command?: string;
  /** Path/name of pdftoppm used to rasterise PDF pages (default "pdftoppm"). */
  pdftoppm?: string;
  /** Tesseract language pack(s), e.g. "eng" (default "eng"). */
  language?: string;
  /** Maximum PDF pages rasterised per document (default 10). */
  maxPages?: number;
  /** Per-command timeout in milliseconds (default 60s). */
  timeoutMs?: number;
  /** Injectable for tests. */
  run?: CommandRunner;
}

/**
 * Self-hosted OCR using the Tesseract CLI. Images are read directly; PDF
 * pages are rasterised with pdftoppm first. Both binaries must be installed
 * on the worker host. Not verified against local binaries in this repo.
 */
export class TesseractOcrProvider implements OcrEngine {
  readonly kind = "tesseract";
  private readonly cfg: Required<Omit<TesseractConfig, "run">> & { run: CommandRunner };

  constructor(cfg: TesseractConfig = {}) {
    this.cfg = {
      command: cfg.command ?? "tesseract",
      pdftoppm: cfg.pdftoppm ?? "pdftoppm",
      language: cfg.language ?? "eng",
      maxPages: Math.max(1, Math.min(cfg.maxPages ?? 10, 50)),
      timeoutMs: cfg.timeoutMs ?? 60_000,
      run: cfg.run ?? defaultRunner,
    };
  }

  supports(mimeType: string): boolean {
    const mime = mimeType.split(";")[0].trim().toLowerCase();
    return (
      mime === "image/jpeg" ||
      mime === "image/png" ||
      mime === "application/pdf"
    );
  }

  async recognize(input: { buffer: Buffer; mimeType: string }): Promise<string> {
    const mime = input.mimeType.split(";")[0].trim().toLowerCase();
    if (mime === "application/pdf") return this.recognizePdf(input.buffer);
    if (mime === "image/jpeg" || mime === "image/png") {
      return this.recognizeImage(input.buffer, mime === "image/png" ? "png" : "jpg");
    }
    throw new Error(`tesseract cannot read ${mime || "this type"}`);
  }

  private async recognizeImage(buffer: Buffer, ext: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "eea-ocr-"));
    try {
      const path = join(dir, `page.${ext}`);
      await writeFile(path, buffer, { mode: 0o600 });
      const { stdout } = await this.cfg.run(
        this.cfg.command,
        [path, "stdout", "-l", this.cfg.language],
        { timeoutMs: this.cfg.timeoutMs },
      );
      return stdout;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async recognizePdf(buffer: Buffer): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "eea-ocr-pdf-"));
    try {
      const pdfPath = join(dir, "input.pdf");
      await writeFile(pdfPath, buffer, { mode: 0o600 });
      await this.cfg.run(
        this.cfg.pdftoppm,
        ["-png", "-r", "200", "-f", "1", "-l", String(this.cfg.maxPages), pdfPath, join(dir, "page")],
        { timeoutMs: this.cfg.timeoutMs },
      );
      const pages = (await readdir(dir))
        .filter((name) => name.startsWith("page") && name.endsWith(".png"))
        .sort();
      if (pages.length === 0) {
        throw new Error("pdftoppm produced no page images (scanned PDF could not be rasterised)");
      }
      const parts: string[] = [];
      for (const page of pages.slice(0, this.cfg.maxPages)) {
        const { stdout } = await this.cfg.run(
          this.cfg.command,
          [join(dir, page), "stdout", "-l", this.cfg.language],
          { timeoutMs: this.cfg.timeoutMs },
        );
        if (stdout.trim()) parts.push(stdout.trim());
      }
      return parts.join("\n\n");
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export interface OcrEnvConfig {
  provider?: string;
  command?: string;
  pdftoppm?: string;
  language?: string;
  maxPages?: number;
  timeoutMs?: number;
}

/**
 * Build the configured OCR provider. Returns null when OCR is off; unknown
 * providers fail fast at startup instead of silently disabling OCR.
 */
export function createConfiguredOcr(cfg: OcrEnvConfig): OcrEngine | null {
  const provider = (cfg.provider ?? "none").trim().toLowerCase();
  if (provider === "" || provider === "none" || provider === "disabled") return null;
  if (provider === "tesseract") {
    return new TesseractOcrProvider({
      command: cfg.command,
      pdftoppm: cfg.pdftoppm,
      language: cfg.language,
      maxPages: cfg.maxPages,
      timeoutMs: cfg.timeoutMs,
    });
  }
  throw new Error(`unknown OCR_PROVIDER: ${cfg.provider}`);
}
