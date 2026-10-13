/** Thin JSON API client. 401s bubble up as AuthError so the app can show sign-in. */

import type { Bootstrap, Exercise, OdStatus, Session, SyncResult } from "./types";

export class AuthError extends Error {
  constructor() {
    super("401");
  }
}

/** How the deployment we are talking to signs users in. */
export type AuthMode = "passphrase" | "freebuff";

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

export const api = {
  /**
   * Which sign-in flow the server supports. Deployments that do not answer
   * `/api/auth` (the Worker build) fall back to the hosted Freebuff login.
   */
  authMode: async (): Promise<AuthMode> => {
    try {
      const res = await fetch("/api/auth", { headers: { Accept: "application/json" } });
      if (!res.ok) return "freebuff";
      const data = (await res.json()) as { mode?: string };
      return data?.mode === "passphrase" ? "passphrase" : "freebuff";
    } catch {
      return "freebuff";
    }
  },

  /** Exchange the passphrase for a session cookie (surfaces the server's reason on failure). */
  login: async (passphrase: string): Promise<void> => {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase }),
    });
    if (res.ok) return;
    let msg = "Sign in failed.";
    try {
      const j = (await res.json()) as { error?: string };
      if (j?.error) msg = j.error;
    } catch {
      /* keep the default */
    }
    throw new Error(msg);
  },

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

  onedriveStatus: () => req<OdStatus>("/api/onedrive/status"),
  onedriveConnect: (shareUrl: string) =>
    req<{ url: string }>("/api/onedrive/connect", { method: "POST", body: JSON.stringify({ shareUrl }) }),
  onedriveDisconnect: () => req<{ ok: true }>("/api/onedrive/disconnect", { method: "POST" }),
  onedriveSync: () => req<SyncResult>("/api/onedrive/sync", { method: "POST" }),
};
