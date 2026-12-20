import type { Db } from "@exec-assistant/db";
import {
  cleanText,
  cleanTopics,
  shouldReplaceFact,
  validTimezone,
  validateProfilePatch,
  MAX_FACT_CATEGORY,
  MAX_FACT_KEY,
  MAX_FACT_VALUE,
} from "./logic.js";
import type {
  FactSource,
  FullProfile,
  ProfileFact,
  ProfilePatch,
  ProfessionalEducation,
  ProfessionalExperience,
  ProfessionalSkill,
  SaveFactResult,
  UserInterest,
  UserPreferences,
  UserProfile,
} from "./types.js";
import { isFactSource } from "./types.js";

function jsonb(db: Db, value: unknown): ReturnType<Db["json"]> {
  return db.json(value as Parameters<Db["json"]>[0]);
}

function requireUser(userId: string): string {
  const id = typeof userId === "string" ? userId.trim() : "";
  if (!id) throw new Error("a user id is required");
  return id;
}

// ---------------------------------------------------------------------------
// Full profile
// ---------------------------------------------------------------------------

export async function getProfile(db: Db, userId: string): Promise<FullProfile> {
  const uid = requireUser(userId);
  const [profileRows, factRows, expRows, eduRows, skillRows, prefRows, interestRows] =
    await Promise.all([
      db`select * from user_profiles where user_id = ${uid}`,
      db`select * from profile_facts where user_id = ${uid} order by category, key`,
      db`select * from professional_experience where user_id = ${uid} order by is_current desc, start_date desc`,
      db`select * from professional_education where user_id = ${uid} order by start_date desc`,
      db`select * from professional_skills where user_id = ${uid} order by lower(name)`,
      db`select * from user_preferences where user_id = ${uid}`,
      db`select * from user_interests where user_id = ${uid} order by topic`,
    ]);
  return {
    profile: (profileRows[0] as unknown as UserProfile) ?? null,
    facts: factRows as unknown as ProfileFact[],
    experience: expRows as unknown as ProfessionalExperience[],
    education: eduRows as unknown as ProfessionalEducation[],
    skills: skillRows as unknown as ProfessionalSkill[],
    preferences: (prefRows[0] as unknown as UserPreferences) ?? null,
    interests: interestRows as unknown as UserInterest[],
  };
}

// ---------------------------------------------------------------------------
// Structured profile fields
// ---------------------------------------------------------------------------

const FIELD_COLUMNS = [
  "full_name",
  "preferred_name",
  "email",
  "country",
  "location",
  "timezone",
  "language",
  "profession",
  "industry",
  "career_objectives",
  "business_interests",
  "salary_expectation",
] as const;

export async function updateProfile(
  db: Db,
  userId: string,
  input: Record<string, unknown>,
): Promise<UserProfile> {
  const uid = requireUser(userId);
  const checked = validateProfilePatch(input);
  if (!checked.ok) throw new Error(checked.error);
  const patch: ProfilePatch = checked.patch;

  if (patch.timezone !== undefined && patch.timezone !== null) {
    const tz = validTimezone(patch.timezone);
    if (!tz) throw new Error(`unknown timezone: ${patch.timezone}`);
    patch.timezone = tz;
  }

  await db`
    insert into user_profiles (user_id)
    values (${uid})
    on conflict (user_id) do nothing`;

  const flag = (field: (typeof FIELD_COLUMNS)[number]) =>
    patch[field] !== undefined ? true : false;
  const value = (field: (typeof FIELD_COLUMNS)[number]) =>
    patch[field] === undefined ? null : (patch[field] ?? null);

  const rows = await db`
    update user_profiles set
      full_name = case when ${flag("full_name")}::boolean then ${value("full_name")} else full_name end,
      preferred_name = case when ${flag("preferred_name")}::boolean then ${value("preferred_name")} else preferred_name end,
      email = case when ${flag("email")}::boolean then ${value("email")} else email end,
      country = case when ${flag("country")}::boolean then ${value("country")} else country end,
      location = case when ${flag("location")}::boolean then ${value("location")} else location end,
      timezone = case when ${flag("timezone")}::boolean then ${value("timezone")} else timezone end,
      language = case when ${flag("language")}::boolean then ${value("language")} else language end,
      profession = case when ${flag("profession")}::boolean then ${value("profession")} else profession end,
      industry = case when ${flag("industry")}::boolean then ${value("industry")} else industry end,
      career_objectives = case when ${flag("career_objectives")}::boolean then ${value("career_objectives")} else career_objectives end,
      business_interests = case when ${flag("business_interests")}::boolean then ${value("business_interests")} else business_interests end,
      salary_expectation = case when ${flag("salary_expectation")}::boolean then ${value("salary_expectation")} else salary_expectation end,
      communication_preferences = case
        when ${patch.communication_preferences !== undefined}::boolean
        then ${jsonb(db, patch.communication_preferences ?? {})}::jsonb
        else communication_preferences end,
      updated_at = now()
    where user_id = ${uid}
    returning *`;

  const profile = rows[0] as unknown as UserProfile;
  if (!profile) throw new Error("profile not found");

  // Keep the users.name column (used by the assistant prompt) in step with
  // the preferred/full name the user gave us.
  if (patch.preferred_name !== undefined || patch.full_name !== undefined) {
    await db`
      update users
      set name = coalesce(${profile.preferred_name ?? null}, ${profile.full_name ?? null}, name)
      where id = ${uid}`;
  }
  return profile;
}

// ---------------------------------------------------------------------------
// Provenance-aware facts
// ---------------------------------------------------------------------------

export async function listProfileFacts(
  db: Db,
  userId: string,
  category?: string,
): Promise<ProfileFact[]> {
  const uid = requireUser(userId);
  if (category) {
    const cat = cleanText(category, MAX_FACT_CATEGORY);
    const rows = await db`
      select * from profile_facts
      where user_id = ${uid} and category = ${cat}
      order by key`;
    return rows as unknown as ProfileFact[];
  }
  const rows = await db`
    select * from profile_facts where user_id = ${uid} order by category, key`;
  return rows as unknown as ProfileFact[];
}

export async function saveProfileFact(
  db: Db,
  userId: string,
  input: {
    category?: unknown;
    key?: unknown;
    value?: unknown;
    source?: unknown;
    confirmed?: unknown;
    documentId?: unknown;
  },
): Promise<SaveFactResult> {
  const uid = requireUser(userId);
  const category = cleanText(input.category ?? "general", MAX_FACT_CATEGORY);
  const key = cleanText(input.key, MAX_FACT_KEY);
  const value = cleanText(input.value, MAX_FACT_VALUE);
  if (!key) throw new Error("fact key is required");
  if (!value) throw new Error("fact value is required");

  let source: FactSource = "user";
  if (input.source !== undefined) {
    if (!isFactSource(input.source)) {
      throw new Error("source must be one of: user, conversation, document, inferred");
    }
    source = input.source;
  }
  const confirmed = source === "user" || input.confirmed === true;
  const documentId =
    typeof input.documentId === "string" && input.documentId.trim()
      ? input.documentId.trim()
      : null;

  const existingRows = await db`
    select * from profile_facts
    where user_id = ${uid} and category = ${category} and key = ${key}`;
  const existing = (existingRows[0] as unknown as ProfileFact) ?? null;

  // A protected (user-confirmed) fact is never replaced by extracted data.
  // The SQL upsert repeats the same rule so two concurrent writers cannot
  // slip an extracted value past the check.
  const decision = shouldReplaceFact(existing, { source });
  if (!decision.replace) {
    return { saved: false, reason: decision.reason, fact: existing };
  }

  const rows = await db`
    insert into profile_facts
      (user_id, category, key, value, source, confirmed, confirmed_at, document_id)
    values
      (${uid}, ${category}, ${key}, ${value}, ${source}, ${confirmed},
       ${confirmed ? new Date() : null}, ${documentId})
    on conflict (user_id, category, key) do update set
      value = excluded.value,
      source = excluded.source,
      confirmed = excluded.confirmed,
      confirmed_at = excluded.confirmed_at,
      document_id = excluded.document_id,
      updated_at = now()
    where (excluded.source = 'user')
       or not (profile_facts.source = 'user')
    returning *`;

  if (rows.length === 0) {
    const retry = await db`
      select * from profile_facts
      where user_id = ${uid} and category = ${category} and key = ${key}`;
    return {
      saved: false,
      reason: "this fact came directly from the user and cannot be replaced by extracted data",
      fact: (retry[0] as unknown as ProfileFact) ?? null,
    };
  }
  return { saved: true, fact: rows[0] as unknown as ProfileFact, replaced: existing !== null };
}

export async function deleteProfileFact(
  db: Db,
  userId: string,
  opts: { id?: unknown; category?: unknown; key?: unknown },
): Promise<boolean> {
  const uid = requireUser(userId);
  const id = typeof opts.id === "string" ? opts.id.trim() : "";
  if (id) {
    const rows = await db`
      delete from profile_facts
      where id = ${id} and user_id = ${uid}
      returning id`;
    return rows.length > 0;
  }
  const category = cleanText(opts.category, MAX_FACT_CATEGORY);
  const key = cleanText(opts.key, MAX_FACT_KEY);
  if (!category || !key) throw new Error("give a fact id, or a category and key");
  const rows = await db`
    delete from profile_facts
    where user_id = ${uid} and category = ${category} and key = ${key}
    returning id`;
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Professional experience and education
// ---------------------------------------------------------------------------

export async function saveExperience(
  db: Db,
  userId: string,
  input: Record<string, unknown>,
): Promise<ProfessionalExperience> {
  const uid = requireUser(userId);
  const organization = cleanText(input.organization, 200);
  const role = cleanText(input.role, 200);
  if (!organization) throw new Error("organization is required");
  if (!role) throw new Error("role is required");
  const startDate = cleanText(input.start_date, 40);
  const endDate = cleanText(input.end_date, 40) || null;
  const description = cleanText(input.description, MAX_FACT_VALUE) || null;
  const isCurrent = input.is_current === true;
  const source: FactSource = isFactSource(input.source) ? input.source : "user";
  const confirmed = source === "user" || input.confirmed === true;

  const rows = await db`
    insert into professional_experience
      (user_id, organization, role, start_date, end_date, is_current, description,
       source, confirmed)
    values
      (${uid}, ${organization}, ${role}, ${startDate}, ${endDate}, ${isCurrent},
       ${description}, ${source}, ${confirmed})
    on conflict (user_id, organization, role, start_date) do update set
      end_date = excluded.end_date,
      is_current = excluded.is_current,
      description = excluded.description,
      source = excluded.source,
      confirmed = excluded.confirmed,
      updated_at = now()
    where (excluded.source = 'user') or not (professional_experience.source = 'user')
    returning *`;
  if (rows.length === 0) {
    const existing = await db`
      select * from professional_experience
      where user_id = ${uid} and organization = ${organization}
        and role = ${role} and start_date = ${startDate}`;
    if (existing[0]) return existing[0] as unknown as ProfessionalExperience;
    throw new Error("could not save the experience entry");
  }
  return rows[0] as unknown as ProfessionalExperience;
}

export async function deleteExperience(
  db: Db,
  userId: string,
  id: string,
): Promise<boolean> {
  const uid = requireUser(userId);
  const rows = await db`
    delete from professional_experience where id = ${id} and user_id = ${uid} returning id`;
  return rows.length > 0;
}

export async function saveEducation(
  db: Db,
  userId: string,
  input: Record<string, unknown>,
): Promise<ProfessionalEducation> {
  const uid = requireUser(userId);
  const institution = cleanText(input.institution, 200);
  const qualification = cleanText(input.qualification, 200);
  if (!institution) throw new Error("institution is required");
  if (!qualification) throw new Error("qualification is required");
  const field = cleanText(input.field, 200) || null;
  const startDate = cleanText(input.start_date, 40);
  const endDate = cleanText(input.end_date, 40) || null;
  const description = cleanText(input.description, MAX_FACT_VALUE) || null;
  const source: FactSource = isFactSource(input.source) ? input.source : "user";
  const confirmed = source === "user" || input.confirmed === true;

  const rows = await db`
    insert into professional_education
      (user_id, institution, qualification, field, start_date, end_date, description,
       source, confirmed)
    values
      (${uid}, ${institution}, ${qualification}, ${field}, ${startDate}, ${endDate},
       ${description}, ${source}, ${confirmed})
    on conflict (user_id, institution, qualification, start_date) do update set
      field = excluded.field,
      end_date = excluded.end_date,
      description = excluded.description,
      source = excluded.source,
      confirmed = excluded.confirmed,
      updated_at = now()
    where (excluded.source = 'user') or not (professional_education.source = 'user')
    returning *`;
  if (rows.length === 0) {
    const existing = await db`
      select * from professional_education
      where user_id = ${uid} and institution = ${institution}
        and qualification = ${qualification} and start_date = ${startDate}`;
    if (existing[0]) return existing[0] as unknown as ProfessionalEducation;
    throw new Error("could not save the education entry");
  }
  return rows[0] as unknown as ProfessionalEducation;
}

export async function deleteEducation(
  db: Db,
  userId: string,
  id: string,
): Promise<boolean> {
  const uid = requireUser(userId);
  const rows = await db`
    delete from professional_education where id = ${id} and user_id = ${uid} returning id`;
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Skills and interests
// ---------------------------------------------------------------------------

export async function saveSkill(
  db: Db,
  userId: string,
  input: Record<string, unknown>,
): Promise<ProfessionalSkill> {
  const uid = requireUser(userId);
  const name = cleanText(input.name, 120);
  if (!name) throw new Error("skill name is required");
  const level = cleanText(input.level, 60) || null;
  const source: FactSource = isFactSource(input.source) ? input.source : "user";
  const confirmed = source === "user" || input.confirmed === true;
  const rows = await db`
    insert into professional_skills (user_id, name, level, source, confirmed)
    values (${uid}, ${name}, ${level}, ${source}, ${confirmed})
    on conflict (user_id, name) do update set
      level = coalesce(excluded.level, professional_skills.level),
      source = excluded.source,
      confirmed = excluded.confirmed
    where (excluded.source = 'user') or not (professional_skills.source = 'user')
    returning *`;
  if (rows.length === 0) {
    const existing = await db`
      select * from professional_skills where user_id = ${uid} and name = ${name}`;
    if (existing[0]) return existing[0] as unknown as ProfessionalSkill;
    throw new Error("could not save the skill");
  }
  return rows[0] as unknown as ProfessionalSkill;
}

export async function deleteSkill(
  db: Db,
  userId: string,
  input: { id?: unknown; name?: unknown },
): Promise<boolean> {
  const uid = requireUser(userId);
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (id) {
    const rows = await db`
      delete from professional_skills where id = ${id} and user_id = ${uid} returning id`;
    return rows.length > 0;
  }
  const name = cleanText(input.name, 120);
  if (!name) throw new Error("give a skill id or name");
  const rows = await db`
    delete from professional_skills where user_id = ${uid} and name = ${name} returning id`;
  return rows.length > 0;
}

export async function updateInterests(
  db: Db,
  userId: string,
  input: {
    topics?: unknown;
    mode?: unknown;
    kind?: unknown;
    source?: unknown;
  },
): Promise<UserInterest[]> {
  const uid = requireUser(userId);
  const topics = cleanTopics(
    typeof input.topics === "string" ? input.topics.split(",") : input.topics,
  );
  if (topics.length === 0) throw new Error("at least one topic is required");
  const mode =
    input.mode === "replace" || input.mode === "remove" ? input.mode : "add";
  const kind = cleanText(input.kind ?? "interest", 60) || "interest";
  const source: FactSource = isFactSource(input.source) ? input.source : "user";

  if (mode === "replace") {
    await db`delete from user_interests where user_id = ${uid}`;
  }
  if (mode === "remove") {
    await db`
      delete from user_interests
      where user_id = ${uid} and topic = any(${topics}::text[])`;
  } else {
    for (const topic of topics) {
      await db`
        insert into user_interests (user_id, topic, kind, source)
        values (${uid}, ${topic}, ${kind}, ${source})
        on conflict (user_id, topic) do update set kind = excluded.kind`;
    }
  }
  const rows = await db`
    select * from user_interests where user_id = ${uid} order by topic`;
  return rows as unknown as UserInterest[];
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

function defaultPreferences(userId: string): UserPreferences {
  return {
    user_id: userId,
    research_frequency: null,
    notification_frequency: null,
    document_retention: "temporary",
    monitored_subjects: [],
    preferred_opportunities: [],
    updated_at: new Date(),
  };
}

export async function getPreferences(
  db: Db,
  userId: string,
): Promise<UserPreferences> {
  const uid = requireUser(userId);
  const rows = await db`select * from user_preferences where user_id = ${uid}`;
  return (rows[0] as unknown as UserPreferences) ?? defaultPreferences(uid);
}

export async function updatePreferences(
  db: Db,
  userId: string,
  input: Record<string, unknown>,
): Promise<UserPreferences> {
  const uid = requireUser(userId);
  const hasResearch = typeof input.research_frequency === "string";
  const research = hasResearch
    ? cleanText(input.research_frequency, 80) || null
    : null;
  const hasNotify = typeof input.notification_frequency === "string";
  const notify = hasNotify
    ? cleanText(input.notification_frequency, 80) || null
    : null;
  let retention: "temporary" | "permanent" | null = null;
  if (input.document_retention !== undefined) {
    if (input.document_retention !== "temporary" && input.document_retention !== "permanent") {
      throw new Error("document_retention must be temporary or permanent");
    }
    retention = input.document_retention;
  }
  const hasSubjects = Array.isArray(input.monitored_subjects);
  const subjects = hasSubjects ? cleanTopics(input.monitored_subjects) : [];
  const hasOpps = Array.isArray(input.preferred_opportunities);
  const opps = hasOpps ? cleanTopics(input.preferred_opportunities) : [];

  const rows = await db`
    insert into user_preferences
      (user_id, research_frequency, notification_frequency, document_retention,
       monitored_subjects, preferred_opportunities)
    values
      (${uid}, ${research}, ${notify}, ${retention ?? "temporary"},
       ${subjects}::text[], ${opps}::text[])
    on conflict (user_id) do update set
      research_frequency = case when ${hasResearch}::boolean then ${research} else user_preferences.research_frequency end,
      notification_frequency = case when ${hasNotify}::boolean then ${notify} else user_preferences.notification_frequency end,
      document_retention = case when ${retention !== null}::boolean then ${retention ?? "temporary"} else user_preferences.document_retention end,
      monitored_subjects = case when ${hasSubjects}::boolean then ${subjects}::text[] else user_preferences.monitored_subjects end,
      preferred_opportunities = case when ${hasOpps}::boolean then ${opps}::text[] else user_preferences.preferred_opportunities end,
      updated_at = now()
    returning *`;
  return rows[0] as unknown as UserPreferences;
}
