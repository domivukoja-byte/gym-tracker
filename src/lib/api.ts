/** Thin JSON API client. 401s bubble up as AuthError so the app can show sign-in. */

import type { AccountInfo, AuthInfo, Bootstrap, Exercise, ImportSummary, OdStatus, Session, SyncResult, WhoAmI } from "./types";
import type { WorkbookImport } from "./workbook";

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
  deleteAccount: (password: string) =>
    req<{ ok: true }>("/api/account", { method: "DELETE", body: JSON.stringify({ password }) }),

  logout: async (): Promise<void> => {
    await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
  },

  bootstrap: () => req<Bootstrap>("/api/bootstrap"),
  saveSession: (date: string, draft: SessionDraft) =>
    req<{ ok: true }>(`/api/sessions/${date}`, { method: "PUT", body: JSON.stringify(draft) }),
  deleteSession: (date: string) =>
    req<{ ok: true }>(`/api/sessions/${date}`, { method: "DELETE" }),

  createExercise: (body: {
    name: string;
    muscle_group: string;
    formula: string;
    warmup_slots: number;
    working_sets: number;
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
    });
    if (payload.length > MAX_IMPORT_BYTES)
      throw new Error(
        `That workbook holds far too much history to send at once (${Math.round(payload.length / 1e6)} MB of sets). Import it in smaller files.`,
      );
    return req<ImportSummary & { ok: true }>("/api/import", { method: "POST", body: payload });
  },

  onedriveStatus: () => req<OdStatus>("/api/onedrive/status"),
  onedriveConnect: (shareUrl: string) =>
    req<{ url: string }>("/api/onedrive/connect", { method: "POST", body: JSON.stringify({ shareUrl }) }),
  onedriveDisconnect: () => req<{ ok: true }>("/api/onedrive/disconnect", { method: "POST" }),
  onedriveSync: () => req<SyncResult>("/api/onedrive/sync", { method: "POST" }),
};
