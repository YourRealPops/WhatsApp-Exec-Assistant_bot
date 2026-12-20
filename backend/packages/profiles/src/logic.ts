import type { FactSource, ProfileFact, ProfilePatch } from "./types.js";
import { PROFILE_FIELDS } from "./types.js";

/** Maximum lengths keep one chat message from bloating a profile row. */
export const MAX_FACT_KEY = 100;
export const MAX_FACT_CATEGORY = 60;
export const MAX_FACT_VALUE = 2_000;
export const MAX_PROFILE_VALUE = 500;

/** Collapse whitespace and trim. Returns "" for non-strings. */
export function cleanText(value: unknown, max = MAX_FACT_VALUE): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Clean a list of topics/tags: trim, drop empties, dedupe case-insensitively. */
export function cleanTopics(values: unknown, max = 50): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const topic = cleanText(raw, 120);
    if (!topic) continue;
    const key = topic.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(topic);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Precedence rule for one profile fact.
 *
 * A user-confirmed fact is protected from document- or inference-derived
 * values: old extracted information must never silently overwrite what the
 * user confirmed. A new user statement always wins because it is the newest
 * explicit instruction.
 */
export function shouldReplaceFact(
  existing: Pick<ProfileFact, "source" | "confirmed" | "value"> | null,
  incoming: { source: FactSource },
): { replace: boolean; reason: string } {
  if (!existing) return { replace: true, reason: "new fact" };
  if (incoming.source === "user") return { replace: true, reason: "user statement" };
  if (existing.source === "user" && existing.confirmed) {
    return {
      replace: false,
      reason: "this fact was confirmed by the user; update it explicitly to change it",
    };
  }
  if (existing.source === "user") {
    return {
      replace: false,
      reason: "this fact came directly from the user and cannot be replaced by extracted data",
    };
  }
  return { replace: true, reason: "newer extracted fact" };
}

/**
 * Validate and clean a profile patch. Unknown keys are rejected so an AI tool
 * call can never write arbitrary columns. Returns either a cleaned patch or a
 * clear error.
 */
export function validateProfilePatch(
  input: Record<string, unknown>,
): { ok: true; patch: ProfilePatch } | { ok: false; error: string } {
  const patch: ProfilePatch = {};
  const allowed = new Set<string>(PROFILE_FIELDS);
  for (const [key, raw] of Object.entries(input)) {
    if (key === "communication_preferences") {
      if (raw === null || raw === undefined) continue;
      if (typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, error: "communication_preferences must be an object" };
      }
      if (JSON.stringify(raw).length > 2_000) {
        return { ok: false, error: "communication_preferences is too large" };
      }
      patch.communication_preferences = raw as Record<string, unknown>;
      continue;
    }
    if (!allowed.has(key)) {
      return { ok: false, error: `unknown profile field: ${key}` };
    }
    if (raw === null || raw === "") {
      (patch as Record<string, unknown>)[key] = null;
      continue;
    }
    if (typeof raw !== "string") {
      return { ok: false, error: `${key} must be text` };
    }
    const value = cleanText(raw, MAX_PROFILE_VALUE);
    (patch as Record<string, unknown>)[key] = value || null;
  }
  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "no profile fields to update" };
  }
  return { ok: true, patch };
}

/** Simple shape check for a timezone string; invalid values return null. */
export function validTimezone(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value.trim() });
    return value.trim();
  } catch {
    return null;
  }
}
