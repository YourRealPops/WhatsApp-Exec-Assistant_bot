/**
 * Phase 1 user-intelligence shapes. Structured profile facts, professional
 * history, preferences and interests are kept separate from conversation
 * history and from information extracted from documents.
 */

export type FactSource = "user" | "conversation" | "document" | "inferred";
export const FACT_SOURCES: FactSource[] = ["user", "conversation", "document", "inferred"];

export function isFactSource(value: unknown): value is FactSource {
  return typeof value === "string" && (FACT_SOURCES as string[]).includes(value);
}

export interface UserProfile {
  user_id: string;
  full_name: string | null;
  preferred_name: string | null;
  email: string | null;
  country: string | null;
  location: string | null;
  timezone: string | null;
  language: string | null;
  communication_preferences: Record<string, unknown>;
  profession: string | null;
  industry: string | null;
  career_objectives: string | null;
  business_interests: string | null;
  salary_expectation: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ProfileFact {
  id: string;
  user_id: string;
  category: string;
  key: string;
  value: string;
  source: FactSource;
  confirmed: boolean;
  confirmed_at: Date | null;
  document_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ProfessionalExperience {
  id: string;
  user_id: string;
  organization: string;
  role: string;
  start_date: string;
  end_date: string | null;
  is_current: boolean;
  description: string | null;
  source: FactSource;
  confirmed: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface ProfessionalEducation {
  id: string;
  user_id: string;
  institution: string;
  qualification: string;
  field: string | null;
  start_date: string;
  end_date: string | null;
  description: string | null;
  source: FactSource;
  confirmed: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface ProfessionalSkill {
  id: string;
  user_id: string;
  name: string;
  level: string | null;
  source: FactSource;
  confirmed: boolean;
  created_at: Date;
}

export interface UserPreferences {
  user_id: string;
  research_frequency: string | null;
  notification_frequency: string | null;
  document_retention: "temporary" | "permanent";
  monitored_subjects: string[];
  preferred_opportunities: string[];
  updated_at: Date;
}

export interface UserInterest {
  id: string;
  user_id: string;
  topic: string;
  kind: string;
  source: FactSource;
  created_at: Date;
}

/** Everything eEA knows about one user, grouped by kind. */
export interface FullProfile {
  profile: UserProfile | null;
  facts: ProfileFact[];
  experience: ProfessionalExperience[];
  education: ProfessionalEducation[];
  skills: ProfessionalSkill[];
  preferences: UserPreferences | null;
  interests: UserInterest[];
}

/** Editable scalar profile columns. `communication_preferences` is an object. */
export const PROFILE_FIELDS = [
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

export type ProfileField = (typeof PROFILE_FIELDS)[number];

export type ProfilePatch = Partial<Record<ProfileField, string | null>> & {
  communication_preferences?: Record<string, unknown>;
};

export type SaveFactResult =
  | { saved: true; fact: ProfileFact; replaced: boolean }
  | { saved: false; reason: string; fact: ProfileFact | null };
