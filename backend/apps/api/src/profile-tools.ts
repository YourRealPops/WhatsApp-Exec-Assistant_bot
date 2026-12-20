import type { Db } from "@exec-assistant/db";
import {
  deleteProfileFact,
  getProfile,
  saveExperience,
  saveProfileFact,
  updateInterests,
  updateProfile,
  getPreferences,
  type FullProfile,
  type ProfileFact,
  type UserProfile,
} from "@exec-assistant/profiles";
import type {
  DeleteProfileFactToolResult,
  GetUserProfileResult,
  ListProfilePreferencesResult,
  SaveProfileFactToolResult,
  ToolHandler,
  UpdateProfessionalExperienceResult,
  UpdateUserInterestsResult,
  UpdateUserProfileResult,
} from "@exec-assistant/ai";

function profileView(profile: UserProfile | null): GetUserProfileResult["profile"] {
  if (!profile) return null;
  return {
    fullName: profile.full_name,
    preferredName: profile.preferred_name,
    email: profile.email,
    country: profile.country,
    location: profile.location,
    timezone: profile.timezone,
    language: profile.language,
    profession: profile.profession,
    industry: profile.industry,
    careerObjectives: profile.career_objectives,
    businessInterests: profile.business_interests,
    salaryExpectation: profile.salary_expectation,
    communicationPreferences: profile.communication_preferences ?? {},
  };
}

function factView(fact: ProfileFact): GetUserProfileResult["facts"][number] {
  return {
    id: fact.id,
    category: fact.category,
    key: fact.key,
    value: fact.value,
    source: fact.source,
    confirmed: fact.confirmed,
    confirmedAt: fact.confirmed_at ? new Date(fact.confirmed_at).toISOString() : null,
    documentId: fact.document_id,
  };
}

async function profileResult(db: Db, userId: string): Promise<GetUserProfileResult> {
  const full: FullProfile = await getProfile(db, userId);
  const prefs = full.preferences;
  return {
    profile: profileView(full.profile),
    facts: full.facts.map(factView),
    experience: full.experience.map((e) => ({
      id: e.id,
      organization: e.organization,
      role: e.role,
      startDate: e.start_date,
      endDate: e.end_date,
      isCurrent: e.is_current,
      description: e.description,
      source: e.source,
      confirmed: e.confirmed,
    })),
    education: full.education.map((e) => ({
      id: e.id,
      institution: e.institution,
      qualification: e.qualification,
      field: e.field,
      startDate: e.start_date,
      endDate: e.end_date,
      source: e.source,
    })),
    skills: full.skills.map((s) => ({
      id: s.id,
      name: s.name,
      level: s.level,
      source: s.source,
    })),
    preferences: {
      researchFrequency: prefs?.research_frequency ?? null,
      notificationFrequency: prefs?.notification_frequency ?? null,
      documentRetention:
        prefs?.document_retention === "permanent" ? "permanent" : "temporary",
      monitoredSubjects: prefs?.monitored_subjects ?? [],
      preferredOpportunities: prefs?.preferred_opportunities ?? [],
    },
    interests: full.interests.map((i) => ({
      id: i.id,
      topic: i.topic,
      kind: i.kind,
      source: i.source,
    })),
  };
}

const PROFILE_KEYS = [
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
  "communication_preferences",
] as const;

export function buildProfileTools(ctx: { db: Db; userId: string }): Record<string, ToolHandler> {
  const { db, userId } = ctx;

  return {
    get_user_profile: async (): Promise<GetUserProfileResult> =>
      profileResult(db, userId),

    update_user_profile: async (args): Promise<UpdateUserProfileResult> => {
      const patch: Record<string, unknown> = {};
      for (const key of PROFILE_KEYS) {
        if (args[key] !== undefined) patch[key] = args[key];
      }
      if (Object.keys(patch).length === 0) {
        throw new Error("give at least one profile field to update");
      }
      const profile = await updateProfile(db, userId, patch);
      const fields = Object.keys(patch);
      return {
        updated: true,
        fields,
        message: `Updated your profile: ${fields.join(", ")}.`,
        profile: profileView(profile)!,
      };
    },

    save_profile_fact: async (args): Promise<SaveProfileFactToolResult> => {
      const result = await saveProfileFact(db, userId, {
        category: args.category,
        key: args.key,
        value: args.value,
        source: args.source,
        confirmed: args.confirmed,
      });
      if (!result.saved) {
        return {
          saved: false,
          reason: result.reason,
          fact: result.fact ? factView(result.fact) : null,
          message: `I did not change "${String(args.key ?? "that fact")}": ${result.reason}.`,
        };
      }
      return {
        saved: true,
        fact: factView(result.fact),
        message: result.replaced
          ? `Updated "${result.fact.key}" on your profile.`
          : `Saved "${result.fact.key}" to your profile.`,
      };
    },

    list_profile_preferences: async (): Promise<ListProfilePreferencesResult> => {
      const prefs = await getPreferences(db, userId);
      const full = await profileResult(db, userId);
      return {
        preferences: {
          researchFrequency: prefs.research_frequency,
          notificationFrequency: prefs.notification_frequency,
          documentRetention: prefs.document_retention,
          monitoredSubjects: prefs.monitored_subjects,
          preferredOpportunities: prefs.preferred_opportunities,
        },
        interests: full.interests,
      };
    },

    update_professional_experience: async (
      args,
    ): Promise<UpdateProfessionalExperienceResult> => {
      const saved = await saveExperience(db, userId, {
        organization: args.organization,
        role: args.role,
        start_date: args.start_date,
        end_date: args.end_date,
        is_current: args.is_current,
        description: args.description,
      });
      return {
        id: saved.id,
        organization: saved.organization,
        role: saved.role,
        message: `Saved experience: ${saved.role} at ${saved.organization}.`,
      };
    },

    update_user_interests: async (args): Promise<UpdateUserInterestsResult> => {
      const rows = await updateInterests(db, userId, {
        topics: args.topics,
        mode: args.mode,
        kind: args.kind,
      });
      return {
        topics: rows.map((r) => r.topic),
        message: `Your interests: ${rows.map((r) => r.topic).join(", ") || "none"}.`,
      };
    },

    delete_profile_fact: async (args): Promise<DeleteProfileFactToolResult> => {
      const deleted = await deleteProfileFact(db, userId, {
        id: args.id,
        category: args.category,
        key: args.key,
      });
      return {
        deleted,
        message: deleted
          ? "Deleted that saved fact from your profile."
          : "I could not find that saved fact on your profile.",
      };
    },
  };
}
