import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "@exec-assistant/db";
import {
  cleanTopics,
  shouldReplaceFact,
  validTimezone,
  validateProfilePatch,
} from "./logic.js";
import { deleteProfileFact, saveProfileFact } from "./service.js";
import type { ProfileFact } from "./types.js";

const UID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

/** Small in-memory stand-in for profile_facts, shaped like the service SQL. */
function createFactDb() {
  const facts: ProfileFact[] = [];
  let clock = 1;
  const db = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    if (sql.includes("insert into profile_facts")) {
      const [user_id, category, key, value, source, confirmed, confirmedAt, document_id] =
        values;
      const existing = facts.find(
        (f) =>
          f.user_id === user_id && f.category === category && f.key === key,
      );
      const blocked = existing && source !== "user" && existing.source === "user";
      if (blocked) return Promise.resolve([]);
      if (existing) {
        existing.value = String(value);
        existing.source = source as ProfileFact["source"];
        existing.confirmed = Boolean(confirmed);
        existing.confirmed_at = (confirmedAt as Date | null) ?? null;
        existing.document_id = (document_id as string | null) ?? null;
        existing.updated_at = new Date(clock++);
        return Promise.resolve([existing]);
      }
      const fact: ProfileFact = {
        id: `fact-${facts.length + 1}`,
        user_id: String(user_id),
        category: String(category),
        key: String(key),
        value: String(value),
        source: source as ProfileFact["source"],
        confirmed: Boolean(confirmed),
        confirmed_at: (confirmedAt as Date | null) ?? null,
        document_id: (document_id as string | null) ?? null,
        created_at: new Date(clock++),
        updated_at: new Date(clock++),
      };
      facts.push(fact);
      return Promise.resolve([fact]);
    }
    if (sql.includes("delete from profile_facts")) {
      if (sql.includes("where id =")) {
        const [id, user_id] = values;
        const index = facts.findIndex(
          (f) => f.id === id && f.user_id === user_id,
        );
        if (index === -1) return Promise.resolve([]);
        const [removed] = facts.splice(index, 1);
        return Promise.resolve([{ id: removed.id }]);
      }
      const [user_id, category, key] = values;
      const index = facts.findIndex(
        (f) =>
          f.user_id === user_id && f.category === category && f.key === key,
      );
      if (index === -1) return Promise.resolve([]);
      const [removed] = facts.splice(index, 1);
      return Promise.resolve([{ id: removed.id }]);
    }
    if (sql.includes("from profile_facts")) {
      const [user_id, category, key] = values;
      const match = facts.find(
        (f) =>
          f.user_id === user_id && f.category === category && f.key === key,
      );
      return Promise.resolve(match ? [match] : []);
    }
    return Promise.resolve([]);
  }) as unknown as Db;
  return { db, facts };
}

test("a user statement always replaces an existing fact", () => {
  const existing = { source: "document" as const, confirmed: false, value: "old" };
  assert.equal(shouldReplaceFact(existing, { source: "user" }).replace, true);
});

test("document or inferred data cannot overwrite a user-confirmed fact", () => {
  const existing = { source: "user" as const, confirmed: true, value: "Ada" };
  const decision = shouldReplaceFact(existing, { source: "document" });
  assert.equal(decision.replace, false);
  assert.match(decision.reason, /confirmed by the user/);
});

test("extracted data replaces older extracted data", () => {
  const existing = { source: "document" as const, confirmed: false, value: "old" };
  assert.equal(shouldReplaceFact(existing, { source: "inferred" }).replace, true);
});

test("a missing fact is always created", () => {
  assert.equal(shouldReplaceFact(null, { source: "document" }).replace, true);
});

test("saveProfileFact stores a user fact as confirmed with provenance", async () => {
  const { db, facts } = createFactDb();
  const result = await saveProfileFact(db, UID, {
    category: "identity",
    key: "profession",
    value: "  freelance   consultant ",
    source: "user",
  });
  assert.equal(result.saved, true);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].value, "freelance consultant");
  assert.equal(facts[0].source, "user");
  assert.equal(facts[0].confirmed, true);
  assert.ok(facts[0].confirmed_at instanceof Date);
});

test("an extracted fact is not saved over a confirmed user fact", async () => {
  const { db, facts } = createFactDb();
  await saveProfileFact(db, UID, {
    category: "identity",
    key: "full_name",
    value: "Ada Obi",
    source: "user",
  });
  const second = await saveProfileFact(db, UID, {
    category: "identity",
    key: "full_name",
    value: "A. Obi",
    source: "document",
    documentId: "doc-1",
  });
  assert.equal(second.saved, false);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].value, "Ada Obi");
  assert.equal(facts[0].source, "user");
});

test("a later user correction replaces a document-derived fact", async () => {
  const { db, facts } = createFactDb();
  await saveProfileFact(db, UID, {
    category: "identity",
    key: "location",
    value: "Lagos",
    source: "document",
  });
  const result = await saveProfileFact(db, UID, {
    category: "identity",
    key: "location",
    value: "Abuja",
    source: "user",
  });
  assert.equal(result.saved, true);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].value, "Abuja");
  assert.equal(facts[0].confirmed, true);
});

test("deleteProfileFact enforces ownership", async () => {
  const { db, facts } = createFactDb();
  await saveProfileFact(db, UID, {
    category: "identity",
    key: "email",
    value: "ada@example.com",
  });
  const wrongUser = await deleteProfileFact(db, OTHER, {
    category: "identity",
    key: "email",
  });
  assert.equal(wrongUser, false);
  assert.equal(facts.length, 1);

  const wrongOwnerById = await deleteProfileFact(db, OTHER, { id: facts[0].id });
  assert.equal(wrongOwnerById, false);

  const owner = await deleteProfileFact(db, UID, { id: facts[0].id });
  assert.equal(owner, true);
  assert.equal(facts.length, 0);
});

test("validateProfilePatch rejects unknown fields and cleans text", () => {
  const accepted = validateProfilePatch({
    profession: "  Software   engineer ",
    location: "Lagos",
  });
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.equal(accepted.patch.profession, "Software engineer");
    assert.equal(accepted.patch.location, "Lagos");
  }

  const unknown = validateProfilePatch({ is_admin: "yes" });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.error, /unknown profile field/);

  const empty = validateProfilePatch({});
  assert.equal(empty.ok, false);
});

test("cleanTopics trims, drops blanks and dedupes case-insensitively", () => {
  assert.deepEqual(
    cleanTopics([" Climate  ", "climate", "", "Fintech", 42]),
    ["Climate", "Fintech"],
  );
});

test("validTimezone accepts IANA zones and rejects junk", () => {
  assert.equal(validTimezone("Africa/Lagos"), "Africa/Lagos");
  assert.equal(validTimezone("Not/AZone"), null);
  assert.equal(validTimezone(""), null);
});
