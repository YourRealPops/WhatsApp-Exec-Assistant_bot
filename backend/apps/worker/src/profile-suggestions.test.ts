import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatProfileSuggestionMessage,
  hasProfileSuggestions,
  parseProfileSuggestions,
  suggestProfileUpdates,
} from "./profile-suggestions.js";

test("parseProfileSuggestions bounds arrays and ignores bad shapes", () => {
  const raw = "```json\n" + JSON.stringify({
    facts: [
      { category: "contact", key: "email", value: "ada@example.com" },
      { category: "", key: "x", value: "y" },
    ],
    experience: [
      { organization: "Acme", role: "PM", start_date: "2020", end_date: "" },
      { organization: "NoRole" },
    ],
    education: [{ institution: "Uni", qualification: "BSc", field: "CS" }],
    skills: ["Excel", "excel", "  ", "Project Management"],
    conflicts: ["Employer differs from confirmed profile"],
  }) + "\n```";
  const s = parseProfileSuggestions(raw);
  assert.equal(s.facts.length, 1);
  assert.equal(s.experience.length, 1);
  assert.equal(s.education.length, 1);
  assert.deepEqual(s.skills, ["Excel", "Project Management"]);
  assert.equal(s.conflicts.length, 1);
  assert.equal(hasProfileSuggestions(s), true);
});

test("parseProfileSuggestions returns empty for non-JSON output", () => {
  const s = parseProfileSuggestions("I cannot help with that.");
  assert.deepEqual(s, { facts: [], experience: [], education: [], skills: [], conflicts: [] });
  assert.equal(hasProfileSuggestions(s), false);
});

test("suggestion message asks for confirmation and never claims items were saved", () => {
  const msg = formatProfileSuggestionMessage("My CV", {
    facts: [{ category: "contact", key: "email", value: "ada@example.com" }],
    experience: [{ organization: "Acme", role: "PM", start_date: "2020", end_date: "" }],
    education: [],
    skills: ["Excel"],
    conflicts: ["Role differs from your profile"],
  });
  assert.match(msg, /Nothing was saved/);
  assert.match(msg, /kept your confirmed details/);
  assert.match(msg, /Ada|ada@example\.com/);
  assert.match(msg, /PM at Acme/);
});

test("suggestProfileUpdates returns nothing without an LLM key", async () => {
  const result = await suggestProfileUpdates({
    title: "CV",
    text: "Five years of project management.",
    llm: null,
  });
  assert.equal(result.message, null);
  assert.equal(hasProfileSuggestions(result.suggestion), false);
});
