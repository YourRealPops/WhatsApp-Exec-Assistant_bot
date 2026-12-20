import { test } from "node:test";
import assert from "node:assert/strict";
import { MediaDownloadError, downloadWhatsAppMedia } from "./media.js";
import { parseInboundMessages } from "./webhook.js";

test("parseInboundMessages extracts document media details and caption", () => {
  const messages = parseInboundMessages({
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  id: "wamid.1",
                  from: "2348012345678",
                  timestamp: "1760000000",
                  type: "document",
                  document: {
                    id: "media-123",
                    mime_type: "application/pdf",
                    filename: "My CV.pdf",
                    caption: "Keep this forever",
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, "Keep this forever");
  assert.deepEqual(messages[0].media, {
    id: "media-123",
    kind: "document",
    mimeType: "application/pdf",
    filename: "My CV.pdf",
    caption: "Keep this forever",
  });
});

test("parseInboundMessages extracts image media without a filename", () => {
  const messages = parseInboundMessages({
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  id: "wamid.2",
                  from: "2348012345678",
                  type: "image",
                  image: { id: "media-img", mime_type: "image/jpeg", caption: "Scanned letter" },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  assert.equal(messages[0].media?.kind, "image");
  assert.equal(messages[0].media?.filename, null);
  assert.equal(messages[0].text, "Scanned letter");
});

test("downloadWhatsAppMedia resolves metadata and downloads the bytes", async () => {
  const calls: Array<{ url: string; auth?: string }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    calls.push({ url: target, auth });
    if (target.includes("/media-123")) {
      return new Response(
        JSON.stringify({
          url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=media-123",
          mime_type: "application/pdf",
          file_size: 12,
        }),
        { status: 200 },
      );
    }
    return new Response(Buffer.from("hello world!"), {
      status: 200,
      headers: { "content-type": "application/pdf" },
    });
  }) as typeof fetch;

  const result = await downloadWhatsAppMedia({
    mediaId: "media-123",
    accessToken: "token-abc",
    maxBytes: 1024,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.buffer.toString(), "hello world!");
  assert.equal(result.mimeType, "application/pdf");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, "Bearer token-abc");
  assert.equal(calls[1].auth, "Bearer token-abc");
});

test("downloadWhatsAppMedia refuses an oversized file before downloading", async () => {
  let downloads = 0;
  const fakeFetch = (async (url: string | URL | Request) => {
    if (String(url).includes("/big")) {
      return new Response(
        JSON.stringify({ url: "https://example.com/file", file_size: 5000 }),
        { status: 200 },
      );
    }
    downloads += 1;
    return new Response("x", { status: 200 });
  }) as typeof fetch;
  await assert.rejects(
    () =>
      downloadWhatsAppMedia({
        mediaId: "big",
        accessToken: "t",
        maxBytes: 1000,
        fetchImpl: fakeFetch,
      }),
    (err: unknown) => err instanceof MediaDownloadError && err.code === "too_large",
  );
  assert.equal(downloads, 0);
});

test("downloadWhatsAppMedia rejects unsafe media ids and forbids redirects", async () => {
  await assert.rejects(
    () => downloadWhatsAppMedia({ mediaId: "../admin", accessToken: "t", maxBytes: 100 }),
    /invalid WhatsApp media id/,
  );
  const seen: RequestInit[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push(init ?? {});
    if (String(url).includes("graph.facebook.com")) {
      return new Response(JSON.stringify({ url: "https://lookaside.fbsbx.com/file", file_size: 3 }), { status: 200 });
    }
    return new Response("abc", { status: 200 });
  }) as typeof fetch;
  const ok = await downloadWhatsAppMedia({ mediaId: "m-1", accessToken: "t", maxBytes: 100, fetchImpl: fakeFetch });
  assert.equal(ok.size, 3);
  assert.equal(seen.length, 2);
  for (const init of seen) {
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("downloadWhatsAppMedia reports lookup failures safely", async () => {
  const fakeFetch = (async () => new Response("no", { status: 500 })) as typeof fetch;
  await assert.rejects(
    () => downloadWhatsAppMedia({ mediaId: "m", accessToken: "t", maxBytes: 100, fetchImpl: fakeFetch }),
    (err: unknown) => err instanceof MediaDownloadError && err.code === "lookup_failed",
  );
});

test("downloadWhatsAppMedia rejects non-HTTPS URLs", async () => {
  const fakeFetch = (async () =>
    new Response(JSON.stringify({ url: "http://insecure.example/file" }), {
      status: 200,
    })) as typeof fetch;
  await assert.rejects(
    () =>
      downloadWhatsAppMedia({
        mediaId: "m",
        accessToken: "t",
        maxBytes: 100,
        fetchImpl: fakeFetch,
      }),
    /non-HTTPS/,
  );
});
