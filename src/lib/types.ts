/** Shared data model — the wire format between the SPA and the API. */

export type MuscleGroup = "PUSH" | "PULL" | "LEGS";

/** e1RM formula keys — coefficients copied exactly from the "1RM calc" sheet. */
export type FormulaKey = "brzycki" | "epley" | "mayhew075" | "exponential055";

export const FORMULA_LABELS: Record<FormulaKey, string> = {
  brzycki: "Brzycki · w·36/(37−reps)",
  epley: "Epley · w·(1+reps/30)",
  mayhew075: "Mayhew · w/(0.488+0.538·e^(−0.075·reps))",
  exponential055: "Exponential · w/(0.522+0.419·e^(−0.055·reps))",
};

export const GROUP_COLORS: Record<MuscleGroup, string> = {
  PUSH: "text-blue-300 bg-blue-500/15 border-blue-500/30",
  PULL: "text-green-300 bg-green-500/15 border-green-500/30",
  LEGS: "text-amber-300 bg-amber-500/15 border-amber-500/30",
};

export interface Exercise {
  id: string;
  name: string;
  group: MuscleGroup;
  formula: FormulaKey;
  warmup_slots: number;
  working_sets: number;
  order_index: number;
  /** How much the weight steps up or down in the log: 2 kg for dumbbells, 2.5 kg otherwise. */
  weight_step?: number;
  /** Plan sessions as 6-workout waves (you say which workout it is while logging) instead of repeating the last session. */
  overload?: boolean;
}

export interface TemplateItem {
  exercise_id: string;
  target_sets: number;
}

export interface Template {
  id: string;
  name: string;
  items: TemplateItem[];
}

export interface SetEntry {
  warmup: boolean;
  reps: number | null;
  weight: number | null;
}

export interface SessionItem {
  exercise_id: string;
  sets: SetEntry[];
  /** For an exercise with the overload plan: which workout of its wave this was, 1-6 (6 is the deload). */
  wave_position?: number;
}

export interface Session {
  date: string; // YYYY-MM-DD
  template_id: string | null;
  notes: string | null;
  items: SessionItem[];
}

/** The signed-in account, as the API reports it (login response and bootstrap). */
export interface AuthInfo {
  configured: boolean;
  /** New accounts can be created from the sign-in screen. */
  registration: boolean;
}

/** GET /api/account — what Settings may offer for the signed-in account. */
export interface AccountInfo {
  username: string;
  owner: boolean;
  canChangePassword: boolean;
  canChangeUsername: boolean;
  /** False for accounts defined in the site's APP_USERS setting. */
  canDelete: boolean;
}

export interface WhoAmI {
  username: string;
  /** The first account configured in `APP_USERS` — the one holding the workbook history. */
  owner: boolean;
}

/** GET /api/admin/backups (owner only) — one row per account. */
export interface AccountBackupInfo {
  username: string;
  owner: boolean;
  /** `empty`: the account never opened the app, so nothing is saved yet. */
  status: "saved" | "empty" | "unreadable";
  sessions: number;
  lastSession: string | null;
}

/** A JSON backup: the same shape as Settings → JSON backup, restored by Settings → Import workouts. */
export interface BackupFile {
  exercises: Exercise[];
  templates: Template[];
  sessions: Session[];
  /** Food and weight; absent in backups from before the nutrition page. */
  nutrition?: NutritionDay[];
  nutrition_settings?: NutritionSettings | null;
}

/** One day of food and body data; every field is absent when unknown. */
export interface NutritionDay {
  date: string;
  kcal?: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  /** Body weight in kg. */
  weight?: number;
  /** Calories burned by exercise (imported from Cronometer): raises the day's calorie goal, never listed. */
  burned?: number;
}

export type ActivityLevel = "none" | "sedentary" | "light" | "moderate" | "very" | "custom";

/** Goals and what the calorie goal is worked out from; see `lib/nutrition.ts`. */
export interface NutritionSettings {
  id: "goals";
  sex: "male" | "female";
  age: number | null;
  height_cm: number | null;
  activity: ActivityLevel;
  activity_custom_kcal: number | null;
  goal_mode: "tdee" | "fixed";
  adjustment_kcal: number;
  fixed_kcal: number | null;
  add_exercise: boolean;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
}

export interface Bootstrap {
  exercises: Exercise[];
  templates: Template[];
  sessions: Session[];
  nutrition: NutritionDay[];
  /** Null until the goals were saved once. */
  nutrition_settings: NutritionSettings | null;
  user: WhoAmI;
}

/** What importing Cronometer's files changed (POST /api/nutrition/import). */
export interface NutritionImportSummary {
  days: number;
  weights: number;
  burned: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  from: string | null;
  to: string | null;
}

/** What an import of a parsed workbook actually changed (POST /api/import). */
export interface ImportSummary {
  applied: boolean; // false for a preview
  sessionsAdded: string[]; // dates the app had never seen
  sessionsUpdated: string[]; // dates replaced by the file's version
  sessionsIgnored: number; // rows with no usable set
  exercisesAdded: string[];
  exercisesMatched: string[]; // already present — left untouched
  templatesAdded: string[];
  templatesSkipped: string[]; // already present — yours was kept
  /** Only when a JSON backup carried nutrition and it was restored. */
  nutrition?: { days: number; goals: boolean };
}
