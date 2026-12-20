/** A file attached to an inbound WhatsApp message. */
export interface InboundMedia {
  /** Meta media id; download it through the Graph API, never from the payload. */
  id: string;
  kind: "document" | "image";
  mimeType: string;
  filename: string | null;
  caption: string | null;
}

/** A normalised inbound WhatsApp message extracted from a webhook payload. */
export interface InboundMessage {
  /** Meta's message id — stable across webhook redeliveries, so it dedupes. */
  id: string;
  from: string;
  timestamp: Date;
  type: string;
  /** Text body for text/button/interactive messages, null for media etc. */
  text: string | null;
  /**
   * The button id a tap carries ("appr:<id>"), null for typed messages. This
   * is what approvals are keyed on — never the button title, which is copy.
   */
  replyId: string | null;
  /** Present when the message carries a document or image attachment. */
  media?: InboundMedia;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extract inbound messages from a Meta Cloud API webhook POST body.
 * Returns [] for anything unexpected — webhook payloads must never throw,
 * or Meta will keep retrying delivery forever.
 */
export function parseInboundMessages(body: unknown): InboundMessage[] {
  const out: InboundMessage[] = [];
  if (!isRecord(body)) return out;

  const entries = Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (!isRecord(change)) continue;
      const value = change.value;
      if (!isRecord(value) || !Array.isArray(value.messages)) continue;

      for (const raw of value.messages) {
        if (!isRecord(raw)) continue;
        if (typeof raw.id !== "string" || typeof raw.from !== "string") continue;

        const type = typeof raw.type === "string" ? raw.type : "unknown";
        let text: string | null = null;
        let replyId: string | null = null;
        let media: InboundMedia | undefined;
        const documentValue = raw.document;
        const imageValue = raw.image;
        if (type === "document" && isRecord(documentValue) && typeof documentValue.id === "string") {
          const doc = documentValue;
          const docId = typeof documentValue.id === "string" ? documentValue.id : "";
          const rawCaption = doc.caption;
          const caption = typeof rawCaption === "string" ? rawCaption : null;
          text = caption;
          media = {
            id: docId,
            kind: "document",
            mimeType:
              typeof doc.mime_type === "string" && doc.mime_type
                ? doc.mime_type
                : "application/octet-stream",
            filename: typeof doc.filename === "string" ? doc.filename : null,
            caption,
          };
        } else if (type === "image" && isRecord(imageValue) && typeof imageValue.id === "string") {
          const image = imageValue;
          const imageId = typeof imageValue.id === "string" ? imageValue.id : "";
          const rawImageCaption = image.caption;
          const caption = typeof rawImageCaption === "string" ? rawImageCaption : null;
          text = caption;
          media = {
            id: imageId,
            kind: "image",
            mimeType:
              typeof image.mime_type === "string" && image.mime_type
                ? image.mime_type
                : "image/jpeg",
            filename: null,
            caption,
          };
        } else if (type === "text" && isRecord(raw.text) && typeof raw.text.body === "string") {
          text = raw.text.body;
        } else if (type === "button" && isRecord(raw.button)) {
          if (typeof raw.button.text === "string") text = raw.button.text;
          if (typeof raw.button.payload === "string") replyId = raw.button.payload;
        } else if (type === "interactive" && isRecord(raw.interactive)) {
          const interactive = raw.interactive;
          if (isRecord(interactive.button_reply)) {
            if (typeof interactive.button_reply.title === "string") {
              text = interactive.button_reply.title;
            }
            if (typeof interactive.button_reply.id === "string") {
              replyId = interactive.button_reply.id;
            }
          } else if (isRecord(interactive.list_reply)) {
            if (typeof interactive.list_reply.title === "string") {
              text = interactive.list_reply.title;
            }
            if (typeof interactive.list_reply.id === "string") {
              replyId = interactive.list_reply.id;
            }
          }
        }

        const ts = Number(raw.timestamp);
        out.push({
          id: raw.id,
          from: raw.from,
          timestamp: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : new Date(),
          type,
          text,
          replyId,
          ...(media ? { media } : {}),
        });
      }
    }
  }
  return out;
}

/** Shape of Meta's GET /webhub handshake (returned as query params). */
export interface WebhookVerifyQuery {
  "hub.mode"?: string;
  "hub.verify_token"?: string;
  "hub.challenge"?: string;
}

export function verifyHandshake(
  query: WebhookVerifyQuery,
  expectedToken: string,
): boolean {
  return (
    query["hub.mode"] === "subscribe" &&
    !!expectedToken &&
    query["hub.verify_token"] === expectedToken
  );
}
