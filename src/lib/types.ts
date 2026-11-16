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
  PUSH: "text-rose-300 bg-rose-500/15 border-rose-500/30",
  PULL: "text-sky-300 bg-sky-500/15 border-sky-500/30",
  LEGS: "text-emerald-300 bg-emerald-500/15 border-emerald-500/30",
};

export interface Exercise {
  id: string;
  name: string;
  group: MuscleGroup;
  formula: FormulaKey;
  warmup_slots: number;
  working_sets: number;
  order_index: number;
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
  /** False for accounts defined in the site's APP_USERS setting. */
  canDelete: boolean;
}

export interface WhoAmI {
  username: string;
  /** The first account configured in `APP_USERS` — the one holding the workbook history. */
  owner: boolean;
}

export interface Bootstrap {
  exercises: Exercise[];
  templates: Template[];
  sessions: Session[];
  onedrive: { connected: boolean };
  user: WhoAmI;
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
}

/** OneDrive / Excel sync state (GET /api/onedrive/status). */
export interface OdStatus {
  configured: boolean;
  connected: boolean;
  shareUrl: string | null;
  lastSyncAt: number | null;
  workbook: string | null;
}

/** Result of one two-way sync run (POST /api/onedrive/sync). */
export interface SyncResult {
  connected: boolean;
  pulled: string[]; // dates imported from the spreadsheet
  pushed: string[]; // dates written to the spreadsheet
  conflicts: string[]; // dates changed in both — app version won
  created: string[]; // exercises created in the app from sheet headers
  extended: string[]; // new column blocks written to the sheet
  unchanged: number;
}
