import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalStorage,
  S3Storage,
  StorageNotFoundError,
  assertStorageKey,
  createConfiguredStorage,
  documentStorageKey,
} from "./index.js";

test("storage keys reject traversal and absolute paths", () => {
  assert.equal(assertStorageKey("users/a/doc.pdf"), "users/a/doc.pdf");
  assert.throws(() => assertStorageKey("../secret"));
  assert.throws(() => assertStorageKey("/etc/passwd"));
  assert.throws(() => assertStorageKey("a//b"));
  assert.throws(() => assertStorageKey("a\\b"));
  assert.throws(() => assertStorageKey(""));
});

test("documentStorageKey sanitizes user, document and filename", () => {
  const key = documentStorageKey({
    userId: "u-1",
    documentId: "d-2",
    version: 3,
    filename: "../../My CV (final).pdf",
  });
  assert.equal(key, "users/u-1/documents/d-2/v3/My_CV__final_.pdf");
});

test("local storage uploads, downloads and deletes privately", async () => {
  const root = await mkdtemp(join(tmpdir(), "eea-storage-"));
  try {
    const storage = new LocalStorage(root);
    const file = Buffer.from("hello document");
    const up = await storage.upload("users/u1/doc.txt", file, "text/plain");
    assert.equal(up.size, file.length);
    assert.deepEqual(await storage.download("users/u1/doc.txt"), file);

    await storage.delete("users/u1/doc.txt");
    assert.deepEqual(await storage.download("users/u1/doc.txt").catch((e) => e), new StorageNotFoundError("users/u1/doc.txt"));
    await storage.delete("users/u1/doc.txt"); // idempotent
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local storage cannot escape its root or mint public URLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "eea-storage-"));
  try {
    const storage = new LocalStorage(root);
    await assert.rejects(
      () => storage.upload("../escape.txt", Buffer.from("x"), "text/plain"),
      /invalid path segment|escapes/,
    );
    await assert.rejects(
      () => storage.getSignedUrl("users/u1/doc.txt", 60),
      /cannot mint signed URLs/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createConfiguredStorage picks local by default and warns", () => {
  const result = createConfiguredStorage({});
  assert.equal(result.storage.kind, "local");
  assert.match(result.warning ?? "", /STORAGE_PROVIDER is not set/);
  assert.throws(() => createConfiguredStorage({ provider: "s3" }), /requires STORAGE_BUCKET/);
  assert.throws(() => createConfiguredStorage({ provider: "ftp" }), /unknown STORAGE_PROVIDER/);
});

test("S3 storage signs uploads and presigned URLs without exposing the secret", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const storage = new S3Storage({
    bucket: "eea-docs",
    region: "eu-west-1",
    accessKey: "AKIAEXAMPLE",
    secretKey: "super-secret-key",
    endpoint: "https://storage.example.com",
    fetchImpl: fakeFetch,
    now: () => new Date("2026-01-02T03:04:05Z"),
  });
  const result = await storage.upload("users/u1/a.pdf", Buffer.from("pdf"), "application/pdf");
  assert.equal(result.size, 3);
  const call = calls[0];
  assert.match(call.url, /^https:\/\/storage\.example\.com\/eea-docs\/users\/u1\/a\.pdf$/);
  assert.equal(call.init?.method, "PUT");
  const auth = (call.init?.headers as Record<string, string>).Authorization;
  assert.match(auth, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20260102\/eu-west-1\/s3\/aws4_request/);
  assert.ok(!auth.includes("super-secret-key"));

  const signed = await storage.getSignedUrl("users/u1/a.pdf", 120);
  assert.match(signed, /X-Amz-Expires=120/);
  assert.match(signed, /X-Amz-Signature=[0-9a-f]{64}/);
  assert.ok(!signed.includes("super-secret-key"));

  // Presigned URLs are capped at S3's 7-day hard limit.
  const capped = await storage.getSignedUrl("users/u1/a.pdf", 999_999);
  assert.match(capped, /X-Amz-Expires=604800/);
});

test("production refuses local or missing storage with a clear error", () => {
  assert.throws(
    () => createConfiguredStorage({}, { production: true }),
    /STORAGE_PROVIDER must be set to s3, r2 or minio in production/,
  );
  assert.throws(
    () => createConfiguredStorage({ provider: "local" }, { production: true }),
    /single-instance only/,
  );
  const s3 = createConfiguredStorage(
    {
      provider: "s3",
      bucket: "b",
      region: "eu-west-1",
      accessKey: "a",
      secretKey: "s",
    },
    { production: true },
  );
  assert.equal(s3.storage.kind, "s3");
});

test("S3 maps 404 to not-found, treats delete 404 as success and surfaces network errors", async () => {
  let mode: "404" | "delete404" | "throw" = "404";
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (mode === "throw") throw new Error("network down");
    if (mode === "delete404" || (init?.method === "DELETE" && String(url))) {
      return new Response("", { status: 404 });
    }
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
  const storage = new S3Storage({
    bucket: "b",
    region: "eu-west-1",
    accessKey: "a",
    secretKey: "s",
    fetchImpl: fakeFetch,
  });
  await assert.rejects(() => storage.download("users/u1/x.pdf"), StorageNotFoundError);
  mode = "delete404";
  await storage.delete("users/u1/x.pdf");
  mode = "throw";
  await assert.rejects(() => storage.upload("users/u1/x.pdf", Buffer.from("x"), "application/pdf"), /network down/);
});
