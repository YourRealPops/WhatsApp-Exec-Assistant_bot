import { randomUUID } from "node:crypto";
import {
  ensureUser,
  getCalendarAccount,
  getUserById,
  listHistory,
  saveMessage,
  setUserProfile,
  type Db,
} from "@exec-assistant/db";
import { buildConnectUrl } from "@exec-assistant/calendar";
import { redactQueryValues } from "@exec-assistant/ai";

import {
  buildSystemPrompt,
  dispatchOrRun,
  parseProfile,
  type AgentResult,
  type LlmConfig,
  type LlmMessage,
} from "@exec-assistant/ai";
import {
  MediaDownloadError,
  downloadWhatsAppMedia,
  type Button,
  type InboundMessage,
  type Sender,
} from "@exec-assistant/whatsapp";
import {
  bumpDocumentMetric,
  createDocument,
  logDocumentEvent,
  validateUpload,
  type DocumentRetention,
} from "@exec-assistant/documents";
import type { DocumentStorage } from "@exec-assistant/storage";
import { getPreferences } from "@exec-assistant/profiles";
import { buildTools, ensureDevEvents } from "./tools.js";
import type { GoogleConfig } from "./calendar-access.js";
import { handleDecision } from "./decisions.js";

/**
 * The Approve/Reject buttons for exactly one proposal. The payload is the
 * proposal's own id, never a position: a tap can only ever decide the request
 * whose buttons were sent, even when several proposals are pending.
 */
export function proposalButtons(proposalId: string): Button[] {
  return [
    { id: `appr:${proposalId}`, title: "Approve" },
    { id: `rej:${proposalId}`, title: "Reject" },
  ];
}

/**
 * The first thing a brand-new user ever hears from ECOS. It is fixed copy on
 * purpose: it introduces the assistant and asks for name + designation, so the
 * opening turn is a handshake rather than an answer to whatever they happened
 * to type first.
 */
export const FIRST_CONTACT_GREETING =
  "Hello, I am your new e Chief of Staff, can I know your name and designation?";

export interface PipelineDeps {
  db: Db;
  sender: Sender;
  llm?: LlmConfig | null;
  devCalendar: boolean;
  defaultTimezone: string;
  /** Both needed to append a reconnect link to a reply. */
  publicBaseUrl?: string;
  oauthStateSecret?: string;
  /** Google credentials + token key; absent disables calendar writes. */
  google?: GoogleConfig | null;
  /** How long an approval stays valid (APPROVAL_TTL_MINUTES). */
  approvalTtlMinutes?: number;
  /** On-demand calendar freshness and the document snapshot limits. */
  calendarFreshnessMs?: number;
  lookaheadDays?: number;
  reminderOffsets?: number[];
  maxOffsetMinutes?: number;
  document?: { maxEvents: number; maxDays: number };
  /** Private object storage for the personal document library. */
  storage?: DocumentStorage | null;
  /** Meta credentials used to download inbound WhatsApp media. */
  meta?: { accessToken?: string; apiVersion?: string };
  /** Upload limits, default retention and chunking for the document library. */
  documentLibrary?: {
    maxBytes: number;
    retentionDays: number;
    chunkSize: number;
    chunkOverlap: number;
  };
  /** Feature flags: Phase 1 (profiles) and Phase 2 (documents). */
  features?: { profiles?: boolean; documents?: boolean };
}

/**
 * Delivers ECOS's introduction and records it, so the user's reply is read as
 * the answer to it (name + designation). This is the only place the opener is
 * sent: the first-contact branch below, the local CLI at startup, and
 * `pnpm intro` for outbound outreach all go through here.
 *
 * Delivery happens before the record is written: if the send fails, the
 * conversation stays empty and the user is introduced on their next message
 * instead of being silently treated as already greeted.
 */
export async function sendFirstContact(
  deps: Pick<PipelineDeps, "db" | "sender">,
  opts: { userId: string; phone: string; deliver?: () => Promise<unknown> },
): Promise<AgentResult> {
  if (opts.deliver) await opts.deliver();
  else await safeSend(deps, opts.phone, FIRST_CONTACT_GREETING);

  await saveMessage(deps.db, {
    id: `out:${randomUUID()}`,
    userId: opts.userId,
    direction: "outbound",
    body: FIRST_CONTACT_GREETING,
  });
  console.log(`[pipeline] → ${opts.phone} (onboarding): ${FIRST_CONTACT_GREETING}`);
  return { reply: FIRST_CONTACT_GREETING, toolCalls: [], mode: "onboarding" };
}

/** Handle each parsed webhook message; one failure never blocks the rest. */
export async function processInbound(
  deps: PipelineDeps,
  messages: InboundMessage[],
): Promise<void> {
  for (const msg of messages) {
    try {
      const user = await ensureUser(deps.db, {
        phone: msg.from,
        timezone: deps.defaultTimezone,
      });
      const inserted = await saveMessage(deps.db, {
        id: msg.id,
        userId: user.id,
        direction: "inbound",
        body: msg.text ?? `[${msg.type}]`,
      });
      if (!inserted) {
        console.log(`[pipeline] duplicate delivery of ${msg.id} — skipped`);
        continue;
      }
      console.log(`[pipeline] ← ${user.phone}: ${msg.text ?? `[${msg.type}]`}`);

      // Show the typing indicator on the *first* delivery only: the message
      // above was just deduped, so a webhook retry never re-triggers it.
      // Failures are logged, never allowed to block the answer.
      void deps.sender
        .sendTypingIndicator?.(msg.id)
        .catch((err) =>
          console.warn(
            `[pipeline] typing indicator failed for ${msg.id}:`,
            err instanceof Error ? err.message : err,
          ),
        );

      if (msg.media) {
        await handleInboundMedia(deps, {
          userId: user.id,
          phone: user.phone,
          message: msg,
        });
        continue;
      }

      if (!msg.text) {
        await safeSend(
          deps,
          user.phone,
          "I can only read text messages for now — send me words and I'll take it from there.",
        );
        continue;
      }

      await handleUserText(deps, {
        userId: user.id,
        phone: user.phone,
        text: msg.text,
        replyId: msg.replyId,
        excludeMessageId: msg.id,
        messageId: msg.id,
      });
    } catch (err) {
      console.error(`[pipeline] failed on message ${msg.id}:`, err);
    }
  }
}

/**
 * Core conversation turn: history → agent (LLM or fallback) → reply → send.
 * Used by both the webhook pipeline and the local CLI.
 */
/**
 * Inbound file handling: download from Meta, validate the real file signature
 * and size, store privately, and queue extraction in the worker. The user
 * gets an honest acknowledgement — never a claim that reading is finished.
 */
export async function handleInboundMedia(
  deps: Pick<PipelineDeps, "db" | "sender" | "storage" | "meta" | "documentLibrary">,
  opts: { userId: string; phone: string; message: InboundMessage },
): Promise<void> {
  const reply = async (text: string): Promise<void> => {
    await saveMessage(deps.db, {
      id: `out:${randomUUID()}`,
      userId: opts.userId,
      direction: "outbound",
      body: redactQueryValues(text),
    });
    console.log(`[pipeline] → ${opts.phone} (document): ${text}`);
    await safeSend(deps, opts.phone, text);
  };

  const media = opts.message.media;
  if (!media) return;
  bumpDocumentMetric("documents_received");
  logDocumentEvent("document_received", {
    userId: opts.userId,
    status: media.kind,
    bytes: undefined,
  });
  if (!deps.storage) {
    return reply(
      "I can't receive files right now because document storage is not set up on this server.",
    );
  }
  if (!deps.meta?.accessToken) {
    return reply(
      "I can't download WhatsApp files right now because the WhatsApp connection is not fully configured.",
    );
  }
  const cfg = deps.documentLibrary ?? {
    maxBytes: 16 * 1024 * 1024,
    retentionDays: 7,
    chunkSize: 1200,
    chunkOverlap: 200,
  };

  let downloaded: { buffer: Buffer; mimeType: string };
  try {
    downloaded = await downloadWhatsAppMedia({
      mediaId: media.id,
      accessToken: deps.meta.accessToken,
      apiVersion: deps.meta.apiVersion,
      maxBytes: cfg.maxBytes,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logDocumentEvent("document_rejected", {
      userId: opts.userId,
      status: "download_failed",
      reason: err instanceof MediaDownloadError ? err.code : reason,
    });
    bumpDocumentMetric("documents_rejected");
    if (err instanceof MediaDownloadError && err.code === "too_large") {
      return reply(
        `That file is too large. The limit is ${Math.max(1, Math.round(cfg.maxBytes / (1024 * 1024)))} MB.`,
      );
    }
    console.error(
      `[pipeline] media download failed for ${opts.message.id}: ${reason}`,
    );
    return reply("I couldn't download that file from WhatsApp. Please try sending it again.");
  }

  const filename =
    media.filename ??
    (media.kind === "image" ? `image-${Date.now()}.jpg` : "document");
  const validation = validateUpload({
    buffer: downloaded.buffer,
    mimeType: downloaded.mimeType || media.mimeType,
    filename,
    maxBytes: cfg.maxBytes,
  });
  if (!validation.ok) {
    logDocumentEvent("document_rejected", {
      userId: opts.userId,
      status: validation.unsupported ? "unsupported" : "invalid",
      reason: validation.reason,
      bytes: downloaded.buffer.length,
    });
    bumpDocumentMetric("documents_rejected");
    return reply(`I couldn't accept that file: ${validation.reason}.`);
  }

  let retention: DocumentRetention = "temporary";
  try {
    const prefs = await getPreferences(deps.db, opts.userId);
    if (prefs.document_retention === "permanent") retention = "permanent";
  } catch {
    // A missing preferences row simply means the default (temporary).
  }
  if (/\b(permanent|forever|keep it|keep this|save it permanently)\b/i.test(media.caption ?? "")) {
    retention = "permanent";
  }

  try {
    const { document, duplicate } = await createDocument(deps.db, deps.storage, {
      userId: opts.userId,
      filename,
      mimeType: validation.mimeType,
      buffer: downloaded.buffer,
      kind: validation.kind,
      title: validation.title,
      retention,
      retentionDays: cfg.retentionDays,
      source: "whatsapp",
      sourceMessageId: opts.message.id,
    });
    if (duplicate) {
      logDocumentEvent("document_duplicate", {
        userId: opts.userId,
        documentId: document.id,
        status: "duplicate",
      });
      bumpDocumentMetric("documents_duplicate");
      return reply(`I already have "${document.title}".`);
    }
    logDocumentEvent("document_stored", {
      userId: opts.userId,
      documentId: document.id,
      status: document.status,
      bytes: downloaded.buffer.length,
    });
    const keep =
      retention === "permanent"
        ? "I'll keep it until you ask me to delete it."
        : `I'll keep it for ${cfg.retentionDays} days unless you ask me to keep it permanently.`;
    return reply(
      `Got "${document.title}". I'm reading it now and will tell you when it's ready. ${keep}`,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logDocumentEvent("storage_error", {
      userId: opts.userId,
      status: "store_failed",
      reason,
    });
    bumpDocumentMetric("storage_errors");
    console.error(`[pipeline] could not store upload from ${opts.phone}: ${reason}`);
    return reply("I couldn't save that file just now. Please try again in a moment.");
  }
}

export async function handleUserText(
  deps: PipelineDeps,
  opts: {
    userId: string;
    phone: string;
    text: string;
    /** Button id from a tapped reply button, when this turn was a tap. */
    replyId?: string | null;
    excludeMessageId?: string;
    /** Meta's inbound message id — document job idempotency key. */
    messageId?: string;
  },
): Promise<AgentResult> {
  let user = await getUserById(deps.db, opts.userId);
  const timezone = user?.timezone ?? deps.defaultTimezone;

  const historyRows = await listHistory(deps.db, opts.userId, 20);
  const prior = historyRows.filter((m) => m.id !== opts.excludeMessageId);

  // First contact: ECOS speaks first, with its introduction. No agent turn is
  // spent on it — the user's reply (name, designation) is the first real turn,
  // and it arrives with the greeting already in history.
  if (prior.length === 0) return sendFirstContact(deps, opts);

  // The greeting asked for name and designation, so the reply to it is the
  // profile answer. Capture it here rather than relying on the model: with no
  // LLM key the fallback would otherwise drop the name on the floor.
  const lastTurn = prior[prior.length - 1];
  if (lastTurn?.direction === "outbound" && lastTurn.body === FIRST_CONTACT_GREETING) {
    const profile = parseProfile(opts.text);
    if (profile) {
      const saved = await setUserProfile(deps.db, opts.userId, {
        name: profile.name,
        designation: profile.designation,
      });
      if (saved) user = saved;
    }
  }

  // Approve/Reject is decided by code, not by the model: ownership, expiry,
  // one-time use and the integrity hash are all checked before any write.
  const decision = await handleDecision(
    { db: deps.db, google: deps.google ?? null },
    { userId: opts.userId, text: opts.text, replyId: opts.replyId ?? null },
  );
  if (decision) {  await saveMessage(deps.db, {
    id: `out:${randomUUID()}`,
    userId: opts.userId,
    direction: "outbound",
    body: redactQueryValues(decision.reply),
  });
    console.log(`[pipeline] → ${opts.phone} (${decision.mode}): ${decision.reply}`);
    await safeSend(deps, opts.phone, decision.reply);
    return decision;
  }

  const history: LlmMessage[] = prior.map((m) => ({
    role: m.direction === "inbound" ? "user" : "assistant",
    content: m.body,
  }));

  await ensureDevEvents(deps.db, opts.userId, deps.devCalendar);

  const tools = buildTools({
    db: deps.db,
    userId: opts.userId,
    timezone,
    devCalendar: deps.devCalendar,
    publicBaseUrl: deps.publicBaseUrl,
    oauthStateSecret: deps.oauthStateSecret,
    google: deps.google ?? null,
    needsConnect: !deps.google,
    approvalTtlMinutes: deps.approvalTtlMinutes,
    currentMessage: opts.text,
    currentMessageId: opts.messageId,
    freshnessMs: deps.calendarFreshnessMs,
    lookaheadDays: deps.lookaheadDays,
    reminderOffsets: deps.reminderOffsets,
    maxOffsetMinutes: deps.maxOffsetMinutes,
    document: deps.document,
    llm: deps.llm ?? null,
    sender: deps.sender,
    phone: opts.phone,
    storage: deps.storage ?? null,
    documentLibrary: deps.documentLibrary,
    features: deps.features,
  });

  const result = await dispatchOrRun({
    llm: deps.llm,
    systemPrompt: buildSystemPrompt({
      timezone,
      userName: user?.name,
      userDesignation: user?.designation,
    }),
    timezone,
    history,
    userMessage: opts.text,
    tools,
    onToolCall: (exec) =>
      console.log(
        `[agent] ${exec.name}(${JSON.stringify(exec.args)}) → ${exec.ok ? "ok" : `error: ${JSON.stringify(exec.result)}`}`,
      ),
  }, opts.text);

  // Every created proposal is delivered verbatim, with the buttons that
  // decide it: the exact change the user approves is the exact change stored.
  // A compound request can produce several, and each keeps its own id.
  const proposals = result.toolCalls.flatMap((call) => {
    if (
      !call.ok ||
      (call.name !== "propose_event_change" &&
        call.name !== "propose_event_cancellation")
    ) {
      return [];
    }
    const payload = call.result as {
      proposalId?: string;
      message?: string;
    } | null;
    if (!payload?.proposalId || !payload.message) return [];
    return [{ proposalId: payload.proposalId, message: payload.message }];
  });
  // A document request is acknowledged from the tool result, never from the
  // model's imagination: the file has not been generated yet, let alone sent.
  const documentAcKs = result.toolCalls.flatMap((call) => {
    if (!call.ok || call.name !== "generate_document") return [];
    const payload = call.result as { message?: string } | null;
    return payload?.message ? [payload.message] : [];
  });

  let reply = result.reply;
  let buttons: Button[] | undefined;
  if (
    documentAcKs.length > 0 &&
    proposals.length === 0 &&
    result.toolCalls.every((call) => call.ok)
  ) {
    reply = documentAcKs.join("\n\n");
  }
  let saved: boolean;
  if (proposals.length === 1) {
    buttons = proposalButtons(proposals[0].proposalId);
    // With a failure alongside it, the combined reply says what happened to
    // both actions; the proposal text is already part of it.
    if (result.toolCalls.every((call) => call.ok)) {
      reply = proposals[0].message;
    }
  } else if (proposals.length > 1) {
    // Keep the combined reply when an action failed alongside the proposals:
    // it already reports that failure, and dropping it would be a silent lie
    // about part of the request.
    if (result.toolCalls.every((call) => call.ok)) {
      reply = proposals
        .map((proposal, index) => `${index + 1}) ${proposal.message}`)
        .join("\n\n");
    }
  }

  // A reply built by the model may embed a raw calendar link (the
  // connect_calendar tool result carries one, and the model can copy it back.
  // Clamp it in code only, in one place, before it is ever stored or sent.
  const safeReply = redactQueryValues(reply);

  saved = await saveMessage(deps.db, {
    id: `out:${randomUUID()}`,
    userId: opts.userId,
    direction: "outbound",
    body: safeReply,
  }) as boolean;
  if (!saved) {
    console.error(`[pipeline] failed to persist outbound for ${opts.phone}`);
  }

  console.log(`[pipeline] → ${opts.phone} (${result.mode}): ${safeReply}`);
  if (proposals.length > 1) {
    // One message per proposal, each with its own Approve/Reject pair: the ids
    // are distinct, so deciding one can never decide another.
    for (const proposal of proposals) {
      try {
        await deps.sender.sendButtons(
          opts.phone,
          proposal.message,
          proposalButtons(proposal.proposalId),
        );
      } catch (err) {
        console.error(`[pipeline] button send to ${opts.phone} failed:`, err);
        await safeSend(
          deps,
          opts.phone,
          `${proposal.message}\n\nReply "approve ${proposal.proposalId.slice(0, 8)}" or "reject ${proposal.proposalId.slice(0, 8)}".`,
        );
      }
    }
  } else if (buttons) {
    try {
      // The link the user taps must reach the client unchanged, so the
      // connect/oauth/connections URL is transmitted raw and only the
      // stored copy is redacted.
      await deps.sender.sendButtons(opts.phone, reply, buttons);
    } catch (err) {
      console.error(`[pipeline] button send to ${opts.phone} failed:`, err);
      await safeSend(deps, opts.phone, `${reply}\n\nReply yes to approve or no to reject.`);
    }
  } else {
    // Push the unredacted reply to the user so the complete calendar link
    // (with the signed token) reaches their browser; storage keeps the redacted copy.
    await safeSend(deps, opts.phone, reply);
  }
  return { ...result, reply };
}

async function safeSend(
  deps: Pick<PipelineDeps, "sender">,
  to: string,
  text: string,
): Promise<void> {
  try {
    await deps.sender.sendText(to, text);
  } catch (err) {
    console.error(`[pipeline] send to ${to} failed:`, err);
  }
}
