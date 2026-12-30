/** Thin JSON API client. 401s bubble up as AuthError so the app can show sign-in. */

import type {
  AccountBackupInfo,
  AccountInfo,
  AuthInfo,
  BackupFile,
  Bootstrap,
  Exercise,
  ImportSummary,
  NutritionDay,
  NutritionImportSummary,
  NutritionSettings,
  Session,
  WhoAmI,
} from "./types";
import type { WorkbookImport } from "./workbook";

/** The link couldn't be turned into a workbook; `detail` lists what each download attempt answered. */
export class WorkbookLinkError extends Error {
  constructor(
    message: string,
    public detail: string[],
  ) {
    super(message);
  }
}

export class AuthError extends Error {
  constructor() {
    super("401");
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  if (res.status === 401) throw new AuthError();
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) msg = j.error;
    } catch {
      /* keep statusText */
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export type SessionDraft = Omit<Session, "date">;

/** A workout whose wave number the server changed because another workout of the exercise was marked. */
export interface WaveChange {
  date: string;
  exercise_id: string;
  wave_position: number;
}

/** Netlify caps a function request body at ~6 MB; fail clearly well before that. */
const MAX_IMPORT_BYTES = 4_000_000;

export const api = {
  /**
   * Exchange username + password for a session cookie. On success the server
   * echoes the account, which is what the app displays as "signed in as …".
   */
  login: async (username: string, password: string): Promise<WhoAmI> => {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (res.ok) {
      const j = (await res.json().catch(() => null)) as { user?: WhoAmI } | null;
      return j?.user ?? { username, owner: false };
    }
    let msg = "Sign in failed.";
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) msg = j.error;
    } catch {
      /* keep the default */
    }
    throw new Error(msg);
  },

  /** Public: whether sign-in is configured and whether new accounts may be created. */
  authInfo: async (): Promise<AuthInfo> => {
    const res = await fetch("/api/auth").catch(() => null);
    const j = (await res?.json().catch(() => null)) as Partial<AuthInfo> | null;
    return { configured: Boolean(j?.configured), registration: Boolean(j?.registration) };
  },

  /** Create an account; on success the server signs it in (sets the session cookie). */
  register: async (username: string, password: string): Promise<WhoAmI> => {
    const res = await fetch("/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const j = (await res.json().catch(() => null)) as { user?: WhoAmI; error?: string } | null;
    if (res.ok) return j?.user ?? { username, owner: false };
    throw new Error(j?.error ?? "Could not create the account.");
  },

  account: () => req<AccountInfo>("/api/account"),
  changePassword: (currentPassword: string, newPassword: string) =>
    req<{ ok: true }>("/api/account/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  /**
   * Ask the server to post the rest timer's alerts as notifications (a local
   * Termux server can; Netlify can't). `alerts: true` means it will.
   */
  scheduleRestAlerts: (seconds: number) =>
    req<{ alerts: boolean }>("/api/rest-timer", { method: "POST", body: JSON.stringify({ seconds }) }),
  cancelRestAlerts: () => req<{ alerts: boolean }>("/api/rest-timer", { method: "DELETE" }),
  changeUsername: (newUsername: string, password: string) =>
    req<{ ok: true; user: WhoAmI }>("/api/account/username", {
      method: "POST",
      body: JSON.stringify({ newUsername, password }),
    }),
  deleteAccount: (password: string) =>
    req<{ ok: true }>("/api/account", { method: "DELETE", body: JSON.stringify({ password }) }),

  /** Owner only: every account and how much it has saved. */
  accountBackups: () => req<{ accounts: AccountBackupInfo[] }>("/api/admin/backups"),
  /** Owner only: a read-only copy of one account's workouts, as a JSON backup. */
  accountBackup: (username: string) => req<BackupFile>(`/api/admin/backups/${encodeURIComponent(username)}`),

  logout: async (): Promise<void> => {
    await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
  },

  bootstrap: () => req<Bootstrap>("/api/bootstrap"),
  saveSession: (date: string, draft: SessionDraft) =>
    req<{ ok: true; waves?: WaveChange[] }>(`/api/sessions/${date}`, { method: "PUT", body: JSON.stringify(draft) }),
  deleteSession: (date: string) =>
    req<{ ok: true }>(`/api/sessions/${date}`, { method: "DELETE" }),

  /** What was typed for a day (empty or null clears a field); the day comes back, or null when nothing is left. */
  saveNutritionDay: (date: string, fields: Partial<Record<"kcal" | "protein" | "carbs" | "fat" | "weight", number | null>>) =>
    req<{ ok: true; day: NutritionDay | null }>(`/api/nutrition/${date}`, { method: "PUT", body: JSON.stringify(fields) }),
  saveNutritionSettings: (settings: NutritionSettings) =>
    req<{ ok: true; settings: NutritionSettings }>("/api/nutrition-settings", { method: "PUT", body: JSON.stringify(settings) }),
  importNutrition: (payload: {
    days: { date: string; kcal: number; protein: number; carbs: number; fat: number }[];
    weights: { date: string; kg: number }[];
    burned: { date: string; kcal: number }[];
  }) => req<{ ok: true } & NutritionImportSummary>("/api/nutrition/import", { method: "POST", body: JSON.stringify(payload) }),

  createExercise: (body: {
    name: string;
    muscle_group: string;
    formula: string;
    warmup_slots: number;
    working_sets: number;
    weight_step?: number;
    overload?: boolean;
  }) => req<{ ok: true; id: string }>("/api/exercises", { method: "POST", body: JSON.stringify(body) }),
  updateExercise: (id: string, body: Partial<Exercise>) =>
    req<{ ok: true }>(`/api/exercises/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteExercise: (id: string) =>
    req<{ ok: true }>(`/api/exercises/${id}`, { method: "DELETE" }),

  createTemplate: (body: { name: string; items: { exercise_id: string; target_sets: number }[] }) =>
    req<{ ok: true; id: string }>("/api/templates", { method: "POST", body: JSON.stringify(body) }),
  updateTemplate: (
    id: string,
    body: { name?: string; items?: { exercise_id: string; target_sets: number }[] },
  ) => req<{ ok: true }>(`/api/templates/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteTemplate: (id: string) =>
    req<{ ok: true }>(`/api/templates/${id}`, { method: "DELETE" }),

  /**
   * Merge a workbook parsed in the browser. `dryRun` returns the same summary
   * without writing, which is what the preview in Settings shows.
   */
  importWorkbook: (workbook: Omit<WorkbookImport, "sheet">, dryRun: boolean) => {
    const payload = JSON.stringify({
      dryRun,
      exercises: workbook.exercises,
      templates: workbook.templates,
      sessions: workbook.sessions,
      nutrition: workbook.nutrition,
      nutrition_settings: workbook.nutrition_settings,
    });
    if (payload.length > MAX_IMPORT_BYTES)
      throw new Error(
        `That workbook holds far too much history to send at once (${Math.round(payload.length / 1e6)} MB of sets). Import it in smaller files.`,
      );
    return req<ImportSummary & { ok: true }>("/api/import", { method: "POST", body: payload });
  },

  /**
   * Download a workbook from a pasted OneDrive/SharePoint share link. The server
   * fetches it (the browser can't, for lack of CORS) and returns the raw .xlsx.
   */
  fetchWorkbook: async (url: string): Promise<File> => {
    const res = await fetch("/api/fetch-workbook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (res.status === 401) throw new AuthError();
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string; detail?: string[] } | null;
      throw new WorkbookLinkError(data?.error ?? `Couldn't fetch the workbook (HTTP ${res.status}).`, data?.detail ?? []);
    }
    const header = res.headers.get("X-Filename");
    let name = "workbook.xlsx";
    try {
      if (header) name = decodeURIComponent(header);
    } catch {
      /* keep the default */
    }
    return new File([await res.blob()], name);
  },
};
