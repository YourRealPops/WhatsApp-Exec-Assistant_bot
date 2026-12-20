import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ClamAvScanner,
  NoopMalwareScanner,
  TesseractOcrProvider,
  createConfiguredMalwareScanner,
  createConfiguredOcr,
  extractDocumentText,
  scanUpload,
} from "./index.js";

test("noop scanner reports skipped and is never treated as clean", async () => {
  const policy = createConfiguredMalwareScanner({ provider: "none" });
  const allowed = await scanUpload(policy, { buffer: Buffer.from("x"), filename: "a.txt" });
  assert.equal(allowed.allow, true);
  assert.equal(allowed.result.status, "skipped");

  const required = createConfiguredMalwareScanner({ provider: "none", required: true });
  const blocked = await scanUpload(required, { buffer: Buffer.from("x"), filename: "a.txt" });
  assert.equal(blocked.allow, false);
  assert.equal(blocked.result.status, "skipped");
});

test("an infected scan always blocks, even when scanning is optional", async () => {
  const policy = { scanner: { kind: "fake", scan: async () => ({ status: "infected" as const, scanner: "fake", detail: "EICAR" }) }, required: false };
  const result = await scanUpload(policy, { buffer: Buffer.from("x"), filename: "bad.pdf" });
  assert.equal(result.allow, false);
  assert.equal(result.result.status, "infected");
});

test("a scanner error is not reported as clean", async () => {
  const policy = { scanner: { kind: "fake", scan: async () => { throw new Error("down"); } }, required: false };
  const result = await scanUpload(policy, { buffer: Buffer.from("x"), filename: "a.txt" });
  assert.equal(result.result.status, "error");
  assert.equal(result.allow, true);
  const required = { ...policy, required: true };
  const blocked = await scanUpload(required, { buffer: Buffer.from("x"), filename: "a.txt" });
  assert.equal(blocked.allow, false);
});

test("unknown malware or OCR providers fail at startup", () => {
  assert.throws(() => createConfiguredMalwareScanner({ provider: "magic" }), /unknown MALWARE_SCAN_PROVIDER/);
  assert.equal(createConfiguredOcr({ provider: "none" }), null);
  assert.throws(() => createConfiguredOcr({ provider: "magic" }), /unknown OCR_PROVIDER/);
});

test("ClamAV adapter parses clean and infected replies over an injected stream", async () => {
  const make = (reply: string) => {
    const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
    const stream = {
      write: () => true,
      end: () => {},
      destroy: () => {},
      on: (event: string, listener: (...args: unknown[]) => void) => {
        listeners[event] ??= [];
        listeners[event].push(listener);
        if (event === "connect") {
          queueMicrotask(() => {
            for (const fn of listeners.connect ?? []) fn();
            for (const fn of listeners.data ?? []) fn(reply);
          });
        }
        return stream;
      },
    };
    return stream;
  };
  const clean = new ClamAvScanner({ host: "127.0.0.1", port: 3310, connectImpl: () => make("stream: OK\0") as never });
  assert.equal((await clean.scan({ buffer: Buffer.from("data") })).status, "clean");
  const bad = new ClamAvScanner({ host: "127.0.0.1", port: 3310, connectImpl: () => make("stream: Eicar-Test-Signature FOUND\0") as never });
  const infected = await bad.scan({ buffer: Buffer.from("data") });
  assert.equal(infected.status, "infected");
  assert.match(infected.detail ?? "", /EICAR|FOUND/);
});

test("Tesseract provider reads images through the injected runner", async () => {
  const calls: string[][] = [];
  const ocr = new TesseractOcrProvider({
    run: async (command, args) => {
      calls.push([command, ...args]);
      return { stdout: "Scanned invoice total 1200\n", stderr: "" };
    },
  });
  assert.equal(ocr.supports("image/png"), true);
  assert.equal(ocr.supports("image/jpeg"), true);
  assert.equal(ocr.supports("application/pdf"), true);
  assert.equal(ocr.supports("image/gif"), false);

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const result = await extractDocumentText({
    buffer: png,
    kind: "image",
    mimeType: "image/png",
    options: { ocr },
  });
  assert.equal(result.status, "done");
  assert.equal(result.extractor, "ocr:tesseract");
  assert.match(result.text, /1200/);
  assert.equal(calls[0][0], "tesseract");
});

test("OCR failure on an image is reported as failed, not done", async () => {
  const ocr = new TesseractOcrProvider({
    run: async () => {
      throw new Error("tesseract not installed");
    },
  });
  const result = await extractDocumentText({
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
    kind: "image",
    mimeType: "image/jpeg",
    options: { ocr },
  });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /tesseract not installed/);
});

test("Tesseract provider supports scanned PDFs via pdftoppm", async () => {
  const { writeFile } = await import("node:fs/promises");
  const ocr = new TesseractOcrProvider({
    run: async (command, args) => {
      if (command === "pdftoppm") {
        const outPrefix = args[args.length - 1];
        await writeFile(`${outPrefix}-1.png`, Buffer.from([0x89, 0x50]));
      }
      return { stdout: "PDF page text", stderr: "" };
    },
  });
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF", "latin1");
  const result = await extractDocumentText({
    buffer: pdf,
    kind: "pdf",
    mimeType: "application/pdf",
    options: { ocr },
  });
  assert.equal(result.status, "done");
  assert.match(result.extractor, /ocr:tesseract/);
  assert.match(result.text, /PDF page text/);
});
