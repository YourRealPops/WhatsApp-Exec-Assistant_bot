import { test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import {
  chunkText,
  extractDocumentText,
  titleFromFilename,
  validateUpload,
} from "./index.js";

function zipBuffer(entries: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(entries)) zip.file(name, content);
  return zip.generateAsync({ type: "nodebuffer" });
}

test("validateUpload accepts a PDF with the right signature", () => {
  const result = validateUpload({
    buffer: Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n"),
    mimeType: "application/pdf",
    filename: "My Proposal.pdf",
    maxBytes: 1024,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.kind, "pdf");
    assert.equal(result.title, "My Proposal");
  }
});

test("validateUpload rejects a fake PDF and an empty file", () => {
  const fake = validateUpload({
    buffer: Buffer.from("this is not a pdf"),
    mimeType: "application/pdf",
    filename: "cv.pdf",
    maxBytes: 1024,
  });
  assert.equal(fake.ok, false);
  if (!fake.ok) assert.match(fake.reason, /not a PDF/);

  const empty = validateUpload({
    buffer: Buffer.alloc(0),
    mimeType: "text/plain",
    filename: "notes.txt",
    maxBytes: 1024,
  });
  assert.equal(empty.ok, false);
});

test("validateUpload enforces the size limit", () => {
  const result = validateUpload({
    buffer: Buffer.alloc(2048, 0x61),
    mimeType: "text/plain",
    filename: "big.txt",
    maxBytes: 1024,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /above the 1024-byte limit/);
});

test("validateUpload refuses binary content behind a text MIME", () => {
  const result = validateUpload({
    buffer: Buffer.from([0x61, 0x00, 0x62]),
    mimeType: "text/plain",
    filename: "fake.txt",
    maxBytes: 1024,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /binary data/);
});

test("validateUpload recognises legacy Office files as unsupported", () => {
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
  const result = validateUpload({
    buffer: ole,
    mimeType: "application/msword",
    filename: "old.doc",
    maxBytes: 1024,
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.unsupported, true);
    assert.match(result.reason, /legacy \.doc/);
  }
});

test("validateUpload recognises docx, xlsx, pptx zips by extension", async () => {
  const zip = await zipBuffer({ "[Content_Types].xml": "<Types/>" });
  for (const [ext, kind] of [
    ["docx", "docx"],
    ["xlsx", "xlsx"],
    ["pptx", "pptx"],
  ] as const) {
    const result = validateUpload({
      buffer: zip,
      mimeType: "",
      filename: `file.${ext}`,
      maxBytes: 1024 * 1024,
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.kind, kind);
  }
});

test("validateUpload accepts image signatures", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  const result = validateUpload({
    buffer: png,
    mimeType: "image/png",
    filename: "scan.png",
    maxBytes: 1024,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.kind, "image");
    assert.equal(result.mimeType, "image/png");
  }
});

test("checkZipArchive rejects archive bombs using the central directory", async () => {
  const zip = await zipBuffer({ "word/document.xml": "x".repeat(5000) });
  const { checkZipArchive } = await import("./index.js");
  assert.equal(checkZipArchive(zip).ok, true);
  assert.equal(checkZipArchive(zip, { maxEntries: 100, maxUncompressedBytes: 1000 }).ok, false);
  const noDir = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);
  assert.equal(checkZipArchive(noDir).ok, false);
});

test("titleFromFilename strips paths and underscores", () => {
  assert.equal(titleFromFilename("../../My_Updated_CV.pdf"), "My Updated CV");
  assert.equal(titleFromFilename(""), "Document");
});

test("extractDocumentText reads plain text and CSV", async () => {
  const txt = await extractDocumentText({
    buffer: Buffer.from("  Hello   world\n\n\nSecond line  "),
    kind: "txt",
    mimeType: "text/plain",
  });
  assert.equal(txt.status, "done");
  assert.equal(txt.text, "Hello world\n\nSecond line");

  const csv = await extractDocumentText({
    buffer: Buffer.from("name,amount\nAda,100\nObi,200\n"),
    kind: "csv",
    mimeType: "text/csv",
  });
  assert.equal(csv.status, "done");
  assert.match(csv.text, /Ada,100/);
});

test("extractDocumentText reads DOCX paragraphs", async () => {
  const docx = await zipBuffer({
    "word/document.xml":
      '<w:document><w:body><w:p><w:r><w:t>Ada Obi</w:t></w:r></w:p><w:p><w:r><w:t>Consultant &amp; researcher</w:t></w:r></w:p></w:body></w:document>',
  });
  const result = await extractDocumentText({
    buffer: docx,
    kind: "docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  assert.equal(result.status, "done");
  assert.equal(result.text, "Ada Obi\nConsultant & researcher");
});

test("extractDocumentText reads XLSX shared strings", async () => {
  const xlsx = await zipBuffer({
    "xl/sharedStrings.xml":
      "<sst><si><t>Budget</t></si><si><t>1200</t></si></sst>",
    "xl/worksheets/sheet1.xml":
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData></worksheet>',
  });
  const result = await extractDocumentText({
    buffer: xlsx,
    kind: "xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  assert.equal(result.status, "done");
  assert.match(result.text, /Budget\t1200/);
});

test("extractDocumentText reads PPTX slides in order", async () => {
  const pptx = await zipBuffer({
    "ppt/slides/slide2.xml":
      '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    "ppt/slides/slide1.xml":
      '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>First slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  });
  const result = await extractDocumentText({
    buffer: pptx,
    kind: "pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  });
  assert.equal(result.status, "done");
  assert.equal(result.text, "First slide\n\nSecond slide");
});

test("extractDocumentText reads a simple PDF text stream", async () => {
  const pdf = Buffer.from(
    "%PDF-1.4\n1 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 720 Td (Hello from a PDF document) Tj ET\nendstream\nendobj\n%%EOF",
    "latin1",
  );
  const result = await extractDocumentText({
    buffer: pdf,
    kind: "pdf",
    mimeType: "application/pdf",
  });
  assert.equal(result.status, "done");
  assert.match(result.text, /Hello from a PDF document/);
});

test("extractDocumentText reports a scanned PDF as needs_ocr", async () => {
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF", "latin1");
  const result = await extractDocumentText({
    buffer: pdf,
    kind: "pdf",
    mimeType: "application/pdf",
  });
  assert.equal(result.status, "needs_ocr");
  assert.match(result.error ?? "", /OCR is not configured/);
});

test("extractDocumentText reports a corrupt DOCX as failed", async () => {
  const result = await extractDocumentText({
    buffer: Buffer.from("not a zip"),
    kind: "docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  assert.equal(result.status, "failed");
  assert.ok(result.error);
});

test("chunkText splits long text with overlap and keeps all content", () => {
  const sentence = "This is a sentence about an important topic. ";
  const text = sentence.repeat(60);
  const chunks = chunkText(text, { maxChars: 300, overlap: 50 });
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 300);
  // The first and last content survive.
  assert.match(chunks[0], /^This is a sentence/);
  assert.match(chunks[chunks.length - 1], /important topic/);
});

test("chunkText returns no chunks for blank text", () => {
  assert.deepEqual(chunkText("   \n\n  "), []);
});
