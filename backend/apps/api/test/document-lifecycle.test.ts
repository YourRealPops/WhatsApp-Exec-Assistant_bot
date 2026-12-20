import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { config as dotenvConfig } from "dotenv";
import { createDb, ensureUser, runMigrations, type Db } from "@exec-assistant/db";
import {
  DocumentNotFoundError,
  addDocumentVersion,
  cleanupExpiredDocuments,
  createDocument,
  deleteDocument,
  generateDocument,
  getDocumentDetail,
  getDocumentText,
  getDocumentVersionContent,
  listDocuments,
  listVersions,
  searchChunks,
  setRetention,
  type OcrEngine,
} from "@exec-assistant/documents";
import { LocalStorage, StorageNotFoundError, type DocumentStorage } from "@exec-assistant/storage";
import type { Sender } from "@exec-assistant/whatsapp";
import { webhookRouter } from "../src/routes/webhook.js";
import { processInbound, type PipelineDeps } from "../src/pipeline.js";
import { buildDocumentTools } from "../src/document-tools.js";
import {
  processLibraryJobs,
  type LibraryContext,
} from "../../worker/src/document-library.js";

dotenvConfig({ path: join(process.cwd(), "..", "..", ".env") });
const url = process.env.DATABASE_URL;
const skip = !url ? "DATABASE_URL is not set" : false;

const APP_SECRET = "integration-test-app-secret";
const MAX_BYTES = 16 * 1024 * 1024;

let db: Db;
let admin: Db;
let schema = "";
let storageRoot = "";
let storage: LocalStorage;
let docxBuffer: Buffer;

interface Sent {
  to: string;
  text: string;
}

function fakeSender(sent: Sent[]): Sender {
  return {
    kind: "console",
    sendText: async (to: string, text: string) => {
      sent.push({ to, text });
    },
    sendButtons: async (to: string, text: string) => {
      sent.push({ to, text });
    },
    sendTypingIndicator: async () => {},
  } as unknown as Sender;
}

function libraryCtx(overrides: Partial<LibraryContext> = {}): LibraryContext {
  return {
    db,
    sender: fakeSender([]),
    storage,
    config: { concurrency: 2, pollMs: 1000, chunkSize: 600, chunkOverlap: 100, jobTimeoutMs: 15_000 },
    ocr: null,
    malware: { scanner: { kind: "none", scan: async () => ({ status: "skipped", scanner: "none", detail: "test" }) }, required: false },
    ...overrides,
  };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timed out waiting for condition");
}

/** Replace global fetch for Meta lookups and media downloads only. */
function installMediaFetch(files: Map<string, { buffer: Buffer; mimeType: string }>) {
  const original = globalThis.fetch;
  const wrapper = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = String(input);
    const meta = target.match(/graph\.facebook\.com\/[^/]+\/([^/?]+)/);
    if (meta) {
      const file = files.get(decodeURIComponent(meta[1]));
      if (!file) return new Response("missing", { status: 404 });
      return new Response(
        JSON.stringify({ url: `https://lookaside.fbsbx.com/eea/${encodeURIComponent(meta[1])}`, mime_type: file.mimeType, file_size: file.buffer.length }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (target.startsWith("https://lookaside.fbsbx.com/eea/")) {
      const id = decodeURIComponent(target.split("/").pop() ?? "");
      const file = files.get(id);
      if (!file) return new Response("missing", { status: 404 });
      return new Response(new Uint8Array(file.buffer), { status: 200, headers: { "content-type": file.mimeType } });
    }
    if (target.startsWith("http://127.0.0.1:")) return original(input, init);
    throw new Error(`unexpected fetch in test: ${target}`);
  }) as typeof fetch;
  globalThis.fetch = wrapper;
  return () => {
    globalThis.fetch = original;
  };
}

function pipelineDeps(sender: Sender): PipelineDeps {
  return {
    db,
    sender,
    llm: null,
    devCalendar: false,
    defaultTimezone: "UTC",
    storage,
    meta: { accessToken: "test-token", apiVersion: "v21.0" },
    documentLibrary: { maxBytes: MAX_BYTES, retentionDays: 7, chunkSize: 600, chunkOverlap: 100 },
    features: { profiles: true, documents: true },
  };
}

async function postWebhook(port: number, payload: unknown, signature?: string) {
  const body = JSON.stringify(payload);
  const sig = signature ?? `sha256=${createHmac("sha256", APP_SECRET).update(body).digest("hex")}`;
  return fetch(`http://127.0.0.1:${port}/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": sig },
    body,
  });
}

function documentPayload(id: string, from: string, mediaId: string, filename: string, mime: string, caption?: string) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  id,
                  from,
                  timestamp: "1760000000",
                  type: "document",
                  document: { id: mediaId, mime_type: mime, filename, ...(caption ? { caption } : {}) },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

before(async () => {
  if (!url) return;
  admin = createDb(url, { max: 1 });
  schema = `eea_it_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await admin.unsafe(`create schema "${schema}"`);
  db = createDb(url, { max: 1 });
  await db.unsafe(`set search_path to "${schema}"`);
  await runMigrations(db);

  storageRoot = await mkdtemp(join(tmpdir(), "eea-it-storage-"));
  storage = new LocalStorage(storageRoot);

  const tmp = await mkdtemp(join(tmpdir(), "eea-it-docx-"));
  try {
    const path = join(tmp, "plan.docx");
    await generateDocument(
      {
        kind: "docx",
        source: "general",
        title: "Project Plan",
        subtitle: "Q4 review",
        timezone: "UTC",
        sections: [
          { heading: "Summary", paragraphs: ["The quarterly budget review is complete."] },
          { heading: "Numbers", bullets: ["Total spend 1200 USD for Lagos workshop"] },
        ],
      },
      path,
      { maxBytes: MAX_BYTES, maxEvents: 0, maxSections: 20 },
    );
    docxBuffer = await readFile(path);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

after(async () => {
  if (!url) return;
  await db?.unsafe(`drop schema if exists "${schema}" cascade`).catch(() => {});
  await db?.end().catch(() => {});
  await admin?.end().catch(() => {});
  if (storageRoot) await rm(storageRoot, { recursive: true, force: true }).catch(() => {});
});

test("scenario A: WhatsApp DOCX upload -> worker -> search, read, summarize", { skip }, async () => {
  const phone = "2348000000001";
  const user = await ensureUser(db, { phone, timezone: "UTC" });
  const sent: Sent[] = [];
  const sender = fakeSender(sent);
  const mediaId = "media-docx-1";
  const restore = installMediaFetch(
    new Map([[mediaId, { buffer: docxBuffer, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }]]),
  );
  const app = express();
  app.use(webhookRouter({ pipeline: pipelineDeps(sender), appSecret: APP_SECRET, verifyToken: "verify", allowUnsigned: false }));
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    // A bad signature is rejected before any work happens.
    const bad = await postWebhook(port, documentPayload("wamid.bad", phone, mediaId, "Project Plan.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "sha256=deadbeef");
    assert.equal(bad.status, 403);

    const payload = documentPayload("wamid.docx.1", phone, mediaId, "Project Plan.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Keep this document");
    const res = await postWebhook(port, payload);
    assert.equal(res.status, 200);

    const docRow = await waitFor(async () => {
      const rows = await db`select * from user_documents where user_id = ${user.id} and source_message_id = ${"wamid.docx.1"}`;
      return rows[0] ? rows[0] : null;
    });
    // Honest acknowledgement, not a claim that processing finished.
    const ack = await waitFor(async () => sent.find((m) => m.text.includes("reading it now")));
    assert.match(ack.text, /Got "Project Plan"/);
    assert.doesNotMatch(ack.text, /processed successfully/);
    // Retention caption "Keep this document" sets permanent.
    assert.equal(docRow.retention, "permanent");

    const jobs = await db`select * from document_processing_jobs where document_id = ${docRow.id}`;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, "queued");

    const sentWorker: Sent[] = [];
    const ctx = libraryCtx({ sender: fakeSender(sentWorker) });
    const tick = await processLibraryJobs(ctx);
    assert.equal(tick.claimed, 1);
    assert.equal(tick.processed, 1);

    const detail = await getDocumentDetail(db, user.id, String(docRow.id));
    assert.equal(detail.document.status, "ready");
    assert.ok(detail.extraction);
    assert.match(detail.extraction!.text_content, /quarterly budget review/);
    assert.match(detail.extraction!.text_content, /1200 USD/);
    const chunks = await db`select * from document_chunks where version_id = ${detail.document.current_version_id}`;
    assert.ok(chunks.length >= 1);
    assert.equal(detail.versions[0].malware_status, "skipped");

    const readyMsg = sentWorker.find((m) => m.text.includes("processed successfully"));
    assert.ok(readyMsg, "user is told when processing completes");
    assert.match(readyMsg!.text, /ask me questions/);

    const found = await searchChunks(db, user.id, "quarterly budget");
    assert.equal(found.length >= 1, true);
    assert.equal(found[0].documentId, String(docRow.id));

    const text = await getDocumentText(db, user.id, String(docRow.id));
    assert.match(text.text, /Project Plan|Summary|quarterly/);

    const tools = buildDocumentTools({
      db,
      userId: user.id,
      llm: null,
      sender,
      phone,
      storage,
      config: { retentionDays: 7, chunkSize: 600, chunkOverlap: 100 },
    });
    const listed = await tools.list_user_documents({});
    assert.match(String((listed as { message?: string }).message), /Project Plan/);
    const searched = await tools.search_user_documents({ query: "Lagos workshop" });
    assert.equal((searched as { matches: unknown[] }).matches.length >= 1, true);
    const content = await tools.get_document_content({ document_id: String(docRow.id) });
    assert.match(String((content as { text?: string }).text), /quarterly budget review/);
    const summary = await tools.summarize_document({ document_id: String(docRow.id) });
    assert.match(String((summary as { message?: string }).message), /Summary of "Project Plan"/);
    const answer = await tools.ask_document_question({ question: "What is the total spend?", document_id: String(docRow.id) });
    assert.equal((answer as { grounded: boolean }).grounded, true);
    assert.match(String((answer as { answer?: string }).answer), /1200|spend|Total/i);
  } finally {
    restore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("scenario B: scanned PDF routes to OCR, reports accurately, keeps needs_ocr without OCR", { skip }, async () => {
  const phone = "2348000000002";
  const user = await ensureUser(db, { phone, timezone: "UTC" });
  const scannedPdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF", "latin1");

  // Without OCR configured.
  const noOcrSent: Sent[] = [];
  const created = await createDocument(db, storage, {
    userId: user.id,
    filename: "scan.pdf",
    mimeType: "application/pdf",
    buffer: scannedPdf,
    kind: "pdf",
    title: "Scanned Passport",
    sourceMessageId: "wamid.scan.1",
  });
  await processLibraryJobs(libraryCtx({ sender: fakeSender(noOcrSent) }));
  const detail = await getDocumentDetail(db, user.id, created.document.id);
  assert.equal(detail.extraction?.status, "needs_ocr");
  assert.equal(detail.document.status, "failed");
  const msg = noOcrSent.find((m) => m.text.includes("Scanned Passport"));
  assert.ok(msg);
  assert.match(msg!.text, /scanned|OCR/i);
  assert.doesNotMatch(msg!.text, /processed successfully/);

  // With an OCR provider configured.
  const ocrSent: Sent[] = [];
  const ocr: OcrEngine = {
    kind: "test-ocr",
    supports: (mime) => mime === "application/pdf",
    recognize: async () => "Scanned certificate grants Ada Obi a PMP credential",
  };
  const created2 = await createDocument(db, storage, {
    userId: user.id,
    filename: "certificate.pdf",
    mimeType: "application/pdf",
    buffer: scannedPdf,
    kind: "pdf",
    title: "Scanned Certificate",
    sourceMessageId: "wamid.scan.2",
  });
  await processLibraryJobs(libraryCtx({ sender: fakeSender(ocrSent), ocr }));
  const detail2 = await getDocumentDetail(db, user.id, created2.document.id);
  assert.equal(detail2.extraction?.status, "done");
  assert.equal(detail2.extraction?.extractor, "ocr:test-ocr");
  assert.match(detail2.extraction?.text_content ?? "", /Ada Obi/);
  assert.equal(detail2.document.status, "ready");
  assert.ok(ocrSent.some((m) => m.text.includes("processed successfully")));
});

test("scenario C: duplicate webhook delivery creates no duplicate document or job", { skip }, async () => {
  const phone = "2348000000003";
  const user = await ensureUser(db, { phone, timezone: "UTC" });
  const sent: Sent[] = [];
  const mediaId = "media-dup-1";
  const restore = installMediaFetch(new Map([[mediaId, { buffer: docxBuffer, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }]]));
  try {
    const payload = documentPayload("wamid.dup.1", phone, mediaId, "Repeat.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    await processInbound(pipelineDeps(fakeSender(sent)), [
      { id: "wamid.dup.1", from: phone, timestamp: new Date(), type: "document", text: null, replyId: null, media: { id: mediaId, kind: "document", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", filename: "Repeat.docx", caption: null } },
    ]);
    // Same payload again (webhook retry).
    await processInbound(pipelineDeps(fakeSender(sent)), [
      { id: "wamid.dup.1", from: phone, timestamp: new Date(), type: "document", text: null, replyId: null, media: { id: mediaId, kind: "document", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", filename: "Repeat.docx", caption: null } },
    ]);
    const docs = await db`select * from user_documents where user_id = ${user.id} and source_message_id = ${payload.entry[0].changes[0].value.messages[0].id}`;
    assert.equal(docs.length, 1);
    const jobs = await db`select * from document_processing_jobs where document_id = ${docs[0].id}`;
    assert.equal(jobs.length, 1);
    const stored = await db`select count(*)::int as n from messages where user_id = ${user.id} and direction = 'inbound'`;
    assert.equal(Number(stored[0].n), 1);
    assert.equal(sent.filter((m) => m.text.includes("reading it now")).length, 1);
  } finally {
    restore();
  }
});

test("scenario D: cross-user access is denied everywhere", { skip }, async () => {
  const owner = await ensureUser(db, { phone: "2348000000004", timezone: "UTC" });
  const intruder = await ensureUser(db, { phone: "2348000000005", timezone: "UTC" });
  const created = await createDocument(db, storage, {
    userId: owner.id,
    filename: "secret.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("private board notes alpha"),
    kind: "txt",
    title: "Private Notes",
    sourceMessageId: "wamid.owner.1",
  });
  await processLibraryJobs(libraryCtx());
  const docId = created.document.id;

  await assert.rejects(() => getDocumentDetail(db, intruder.id, docId), DocumentNotFoundError);
  await assert.rejects(() => getDocumentText(db, intruder.id, docId), DocumentNotFoundError);
  await assert.rejects(() => listVersions(db, intruder.id, docId), DocumentNotFoundError);
  await assert.rejects(() => getDocumentVersionContent(db, storage, intruder.id, docId), DocumentNotFoundError);
  await assert.rejects(() => setRetention(db, intruder.id, docId, "permanent"), DocumentNotFoundError);
  await assert.rejects(() => deleteDocument(db, storage, intruder.id, docId), DocumentNotFoundError);
  await assert.rejects(
    () => addDocumentVersion(db, storage, { userId: intruder.id, documentId: docId, buffer: Buffer.from("x"), filename: "x.txt", mimeType: "text/plain", kind: "txt", changeDescription: "hijack" }),
    DocumentNotFoundError,
  );
  assert.equal((await listDocuments(db, intruder.id)).length, 0);
  assert.equal((await searchChunks(db, intruder.id, "private board")).length, 0);

  const tools = buildDocumentTools({
    db,
    userId: intruder.id,
    llm: null,
    sender: null,
    phone: "",
    storage,
    config: { retentionDays: 7, chunkSize: 600, chunkOverlap: 100 },
  });
  const listed = await tools.list_user_documents({});
  assert.equal((listed as { documents: unknown[] }).documents.length, 0);
  const searched = await tools.search_user_documents({ query: "alpha" });
  assert.equal((searched as { matches: unknown[] }).matches.length, 0);
  await assert.rejects(() => tools.get_document_content({ document_id: docId }), DocumentNotFoundError);
  await assert.rejects(() => tools.summarize_document({ document_id: docId }), DocumentNotFoundError);
  const deletion = await tools.delete_user_document({ document_id: docId, confirm: true });
  assert.equal((deletion as { deleted: boolean }).deleted, false);
  // Owner's document is untouched.
  assert.equal((await getDocumentDetail(db, owner.id, docId)).document.status, "ready");
});

test("scenario E: worker survives storage outage, retries, gives up, and recovers stuck jobs", { skip }, async () => {
  const user = await ensureUser(db, { phone: "2348000000006", timezone: "UTC" });

  // Storage outage through all retries.
  const created = await createDocument(db, storage, {
    userId: user.id,
    filename: "outage.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("waiting for storage"),
    kind: "txt",
    title: "Outage Doc",
    sourceMessageId: "wamid.outage.1",
  });
  const failing: DocumentStorage = {
    kind: "failing",
    upload: (k, f, c) => storage.upload(k, f, c),
    download: async () => {
      throw new Error("storage is down");
    },
    delete: (k) => storage.delete(k),
    getSignedUrl: (k, s) => storage.getSignedUrl(k, s),
  };
  const sent: Sent[] = [];
  const ctx = libraryCtx({ storage: failing, sender: fakeSender(sent) });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await processLibraryJobs(ctx);
    const job = (await db`select * from document_processing_jobs where document_id = ${created.document.id}`)[0];
    if (attempt < 3) {
      assert.equal(job.status, "queued");
      assert.equal(Number(job.attempts), attempt);
      assert.equal(sent.filter((m) => m.text.includes("couldn't process")).length, 0, "no failure message while retrying");
      await db`update document_processing_jobs set next_attempt_at = now() where id = ${job.id}`;
    } else {
      assert.equal(job.status, "failed");
      assert.equal(Number(job.attempts), 3);
      const doc = await db`select status from user_documents where id = ${created.document.id}`;
      assert.equal(doc[0].status, "failed");
      assert.equal(sent.filter((m) => m.text.includes("couldn't process")).length, 1);
    }
  }

  // Stuck processing job from a crashed worker is recovered.
  const stuck = await createDocument(db, storage, {
    userId: user.id,
    filename: "stuck.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("recovered after restart"),
    kind: "txt",
    title: "Stuck Doc",
    sourceMessageId: "wamid.stuck.1",
  });
  await db`
    update document_processing_jobs
    set status = 'processing', attempts = 1, started_at = now(), updated_at = now() - interval '31 minutes'
    where document_id = ${stuck.document.id}`;
  const stuckSent: Sent[] = [];
  const recovered = await processLibraryJobs(libraryCtx({ sender: fakeSender(stuckSent) }));
  assert.equal(recovered.claimed, 1);
  const stuckDetail = await getDocumentDetail(db, user.id, stuck.document.id);
  assert.equal(stuckDetail.document.status, "ready");
  assert.ok(stuckSent.some((m) => m.text.includes("processed successfully")));

  // Extraction failure is terminal and reported honestly.
  const bad = await createDocument(db, storage, {
    userId: user.id,
    filename: "bad.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    buffer: Buffer.from("not a zip"),
    kind: "docx",
    title: "Broken Docx",
    sourceMessageId: "wamid.bad.1",
  });
  const badSent: Sent[] = [];
  await processLibraryJobs(libraryCtx({ sender: fakeSender(badSent) }));
  const badDetail = await getDocumentDetail(db, user.id, bad.document.id);
  assert.equal(badDetail.extraction?.status, "failed");
  assert.equal(badDetail.document.status, "failed");
  const badJob = (await db`select status from document_processing_jobs where document_id = ${bad.document.id}`)[0];
  assert.equal(badJob.status, "done");
  assert.ok(badSent.some((m) => m.text.includes("couldn't process it successfully")));

  // Malware-infected file is quarantined, never extracted.
  const infected = await createDocument(db, storage, {
    userId: user.id,
    filename: "virus.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("innocent looking payload"),
    kind: "txt",
    title: "Infected File",
    sourceMessageId: "wamid.virus.1",
  });
  const virusSent: Sent[] = [];
  const virusCtx = libraryCtx({
    sender: fakeSender(virusSent),
    malware: {
      scanner: { kind: "fake", scan: async () => ({ status: "infected", scanner: "fake", detail: "EICAR-Test" }) },
      required: false,
    },
  });
  await processLibraryJobs(virusCtx);
  const virusDetail = await getDocumentDetail(db, user.id, infected.document.id);
  assert.equal(virusDetail.document.status, "quarantined");
  assert.equal(virusDetail.extraction?.status, "failed");
  assert.equal(virusDetail.extraction?.text_content, "");
  assert.equal((await searchChunks(db, user.id, "innocent")).length, 0);
  assert.ok(virusSent.some((m) => m.text.includes("security check")));
  const version = (await db`select malware_status, malware_detail from document_versions where id = ${infected.version.id}`)[0];
  assert.equal(version.malware_status, "infected");
});

test("scenario F: versioning keeps originals, failed updates do not corrupt, concurrent updates get distinct versions", { skip }, async () => {
  const user = await ensureUser(db, { phone: "2348000000007", timezone: "UTC" });
  const original = Buffer.from("original clause about solar power");
  const created = await createDocument(db, storage, {
    userId: user.id,
    filename: "contract.txt",
    mimeType: "text/plain",
    buffer: original,
    kind: "txt",
    title: "Contract",
    sourceMessageId: "wamid.ver.1",
  });
  await processLibraryJobs(libraryCtx());
  const docId = created.document.id;

  const v2 = await addDocumentVersion(db, storage, {
    userId: user.id,
    documentId: docId,
    buffer: Buffer.from("revised clause about renewable energy"),
    filename: "contract-revised.txt",
    mimeType: "text/plain",
    kind: "txt",
    changeDescription: "add renewable energy clause",
    createdBy: "assistant",
    extraction: { text: "revised clause about renewable energy", metadata: {}, extractor: "llm-edit", status: "done", error: null },
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.parent_version_id, created.version.id);

  const versions = await listVersions(db, user.id, docId);
  assert.deepEqual(versions.map((v) => v.version), [2, 1]);
  const v1Content = await getDocumentVersionContent(db, storage, user.id, docId, 1);
  assert.deepEqual(v1Content.buffer, original);
  assert.equal((await searchChunks(db, user.id, "renewable energy")).length >= 1, true);
  assert.equal((await searchChunks(db, user.id, "solar power")).length, 0, "search uses the current version only");

  // Failed update: storage upload failure leaves versions and current pointer intact.
  const failingStorage: DocumentStorage = {
    kind: "failing",
    upload: async () => {
      throw new Error("upload failed");
    },
    download: (k) => storage.download(k),
    delete: (k) => storage.delete(k),
    getSignedUrl: (k, s) => storage.getSignedUrl(k, s),
  };
  await assert.rejects(
    () => addDocumentVersion(db, failingStorage, {
      userId: user.id,
      documentId: docId,
      buffer: Buffer.from("broken revision"),
      filename: "broken.txt",
      mimeType: "text/plain",
      kind: "txt",
      changeDescription: "should fail",
    }),
    /upload failed/,
  );
  assert.equal((await listVersions(db, user.id, docId)).length, 2);
  assert.equal((await getDocumentDetail(db, user.id, docId)).document.current_version_id, v2.id);

  // Concurrent updates receive distinct version numbers.
  const results = await Promise.all([
    addDocumentVersion(db, storage, { userId: user.id, documentId: docId, buffer: Buffer.from("concurrent A"), filename: "a.txt", mimeType: "text/plain", kind: "txt", changeDescription: "A", extraction: { text: "concurrent A", metadata: {}, extractor: "test", status: "done", error: null } }),
    addDocumentVersion(db, storage, { userId: user.id, documentId: docId, buffer: Buffer.from("concurrent B"), filename: "b.txt", mimeType: "text/plain", kind: "txt", changeDescription: "B", extraction: { text: "concurrent B", metadata: {}, extractor: "test", status: "done", error: null } }),
  ]);
  assert.deepEqual(results.map((v) => v.version).sort(), [3, 4]);
  assert.equal((await listVersions(db, user.id, docId)).length, 4);

  // Editing without an LLM key refuses with a clear message.
  const tools = buildDocumentTools({
    db,
    userId: user.id,
    llm: null,
    sender: null,
    phone: "",
    storage,
    config: { retentionDays: 7, chunkSize: 600, chunkOverlap: 100 },
  });
  await assert.rejects(() => tools.update_document({ document_id: docId, instruction: "tighten it" }), /LLM_API_KEY/);
  assert.equal((await listVersions(db, user.id, docId)).length, 4);
});

test("scenario G: retention and deletion keep metadata honest and cleanup is idempotent", { skip }, async () => {
  const user = await ensureUser(db, { phone: "2348000000008", timezone: "UTC" });

  const temp = await createDocument(db, storage, {
    userId: user.id,
    filename: "temp.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("temporary file"),
    kind: "txt",
    title: "Temp Doc",
    retention: "temporary",
    sourceMessageId: "wamid.temp.1",
  });
  await setRetention(db, user.id, temp.document.id, "temporary", { expiresAt: new Date(Date.now() - 1000) });
  const permanent = await createDocument(db, storage, {
    userId: user.id,
    filename: "keep.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("permanent file"),
    kind: "txt",
    title: "Permanent Doc",
    retention: "permanent",
    sourceMessageId: "wamid.perm.1",
  });
  // Expired permanent row must never be swept.
  await db`update user_documents set expires_at = ${new Date(Date.now() - 1000)} where id = ${permanent.document.id}`;

  // Storage delete failure keeps the row so a retry can finish.
  const failingDelete: DocumentStorage = {
    kind: "failing-delete",
    upload: (k, f, c) => storage.upload(k, f, c),
    download: (k) => storage.download(k),
    delete: async () => {
      throw new Error("storage delete failed");
    },
    getSignedUrl: (k, s) => storage.getSignedUrl(k, s),
  };
  await assert.rejects(() => deleteDocument(db, failingDelete, user.id, temp.document.id), /metadata was kept/);
  assert.equal((await listDocuments(db, user.id)).some((d) => d.id === temp.document.id), true);
  const failedCleanup = await cleanupExpiredDocuments(db, failingDelete);
  assert.equal(failedCleanup, 0);
  assert.equal((await listDocuments(db, user.id)).some((d) => d.id === temp.document.id), true, "metadata remains after failed storage delete");

  const removed = await cleanupExpiredDocuments(db, storage);
  assert.equal(removed, 1);
  assert.equal((await listDocuments(db, user.id)).some((d) => d.id === temp.document.id), false);
  await assert.rejects(() => storage.download(temp.version.storage_key), StorageNotFoundError);
  assert.equal(await cleanupExpiredDocuments(db, storage), 0, "cleanup is idempotent");
  assert.equal((await listDocuments(db, user.id)).some((d) => d.id === permanent.document.id), true, "permanent document survives");
  assert.deepEqual(await storage.download(permanent.version.storage_key), Buffer.from("permanent file"));

  // Two-step delete tool.
  const tools = buildDocumentTools({
    db,
    userId: user.id,
    llm: null,
    sender: null,
    phone: "",
    storage,
    config: { retentionDays: 7, chunkSize: 600, chunkOverlap: 100 },
  });
  const asked = await tools.delete_user_document({ document_id: permanent.document.id });
  assert.equal((asked as { deleted: boolean }).deleted, false);
  assert.match(String((asked as { message?: string }).message), /confirm/i);
  const confirmed = await tools.delete_user_document({ document_id: permanent.document.id, confirm: true });
  assert.equal((confirmed as { deleted: boolean }).deleted, true);
  await assert.rejects(() => storage.download(permanent.version.storage_key), StorageNotFoundError);
  assert.equal((await listDocuments(db, user.id)).length, 0);
});
