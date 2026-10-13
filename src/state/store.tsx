import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { api, AuthError, type SessionDraft } from "../lib/api";
import type { Bootstrap, Exercise, Session, SyncResult, Template } from "../lib/types";

interface DataContextValue {
  data: Bootstrap | null;
  loading: boolean;
  error: string | null;
  needsAuth: boolean;
  /** "idle" | "saving" | "saved" | "error" — reflected in the log screen. */
  saveState: "idle" | "saving" | "saved" | "error";
  reload: () => Promise<void>;
  /**
   * Refetch without blanking the app with the splash screen. Use this after an
   * action that should leave the current page — and its confirmation message —
   * on screen.
   */
  reloadQuiet: () => Promise<void>;
  clearAuthError: () => void;
  /** Two-way OneDrive sync; refreshes local data if the sheet changed. */
  syncNow: () => Promise<SyncResult>;
  saveSession: (date: string, draft: SessionDraft) => Promise<void>;
  deleteSession: (date: string) => Promise<void>;
  createExercise: (body: {
    name: string;
    muscle_group: string;
    formula: string;
    warmup_slots: number;
    working_sets: number;
  }) => Promise<string>;
  updateExercise: (id: string, body: Partial<Exercise>) => Promise<void>;
  deleteExercise: (id: string) => Promise<void>;
  createTemplate: (body: { name: string; items: { exercise_id: string; target_sets: number }[] }) => Promise<string>;
  updateTemplate: (id: string, body: { name?: string; items?: { exercise_id: string; target_sets: number }[] }) => Promise<void>;
  deleteTemplate: (id: string) => Promise<void>;
}

const Ctx = createContext<DataContextValue | null>(null);

/** One sync at a time — later callers await the in-flight run. */
let syncFlight: Promise<SyncResult> | null = null;

export function useData(): DataContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useData outside provider");
  return v;
}

export function DataProvider({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Bootstrap | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [saveState, setSaveState] = useState<DataContextValue["saveState"]>("idle");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const d = await api.bootstrap();
      if (!mounted.current) return;
      setData(d);
      setError(null);
      setNeedsAuth(false);
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof AuthError) setNeedsAuth(true);
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const odConnected = useRef(false);
  useEffect(() => {
    odConnected.current = !!data?.onedrive?.connected;
  }, [data]);

  /** Refetch without toggling the global loading state (used after pulls). */
  const refreshQuiet = useCallback(async () => {
    try {
      const d = await api.bootstrap();
      if (!mounted.current) return;
      setData(d);
      setError(null);
      setNeedsAuth(false);
    } catch (e) {
      if (e instanceof AuthError) setNeedsAuth(true);
    }
  }, []);

  const syncNow = useCallback(async (): Promise<SyncResult> => {
    if (!syncFlight) {
      syncFlight = (async () => {
        try {
          const r = await api.onedriveSync();
          if (r.connected && r.pulled.length > 0) await refreshQuiet();
          return r;
        } finally {
          syncFlight = null;
        }
      })();
    }
    return syncFlight;
  }, [refreshQuiet]);

  const maybeAutoSync = useCallback(() => {
    if (odConnected.current) void syncNow().catch(() => undefined);
  }, [syncNow]);

  const handle = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof AuthError) setNeedsAuth(true);
      throw e;
    }
  }, []);

  const saveSession = useCallback(
    async (date: string, draft: SessionDraft) => {
      setSaveState("saving");
      try {
        await handle(() => api.saveSession(date, draft));
        setData((cur) => {
          if (!cur) return cur;
          const sessions = [...cur.sessions.filter((s) => s.date !== date)];
          if (draft.items.length > 0)
            sessions.push({ date, template_id: draft.template_id ?? null, notes: draft.notes ?? null, items: draft.items });
          sessions.sort((a, b) => a.date.localeCompare(b.date));
          return { ...cur, sessions };
        });
        setSaveState("saved");
        window.setTimeout(() => setSaveState((s) => (s === "saved" ? "idle" : s)), 2000);
        maybeAutoSync();
      } catch {
        setSaveState("error");
      }
    },
    [handle, maybeAutoSync],
  );

  const deleteSession = useCallback(
    async (date: string) => {
      await handle(() => api.deleteSession(date));
      setData((cur) => (cur ? { ...cur, sessions: cur.sessions.filter((s) => s.date !== date) } : cur));
      maybeAutoSync();
    },
    [handle, maybeAutoSync],
  );

  const createExercise = useCallback(
    async (body: {
      name: string;
      muscle_group: string;
      formula: string;
      warmup_slots: number;
      working_sets: number;
    }) => {
      const { id } = await handle(() => api.createExercise(body));
      await reload();
      return id;
    },
    [handle, reload],
  );

  const updateExercise = useCallback(
    async (id: string, body: Partial<Exercise>) => {
      await handle(() => api.updateExercise(id, body));
      setData((cur) =>
        cur
          ? {
              ...cur,
              exercises: cur.exercises.map((e) => (e.id === id ? { ...e, ...body, id } : e)),
            }
          : cur,
      );
    },
    [handle],
  );

  const deleteExercise = useCallback(
    async (id: string) => {
      await handle(() => api.deleteExercise(id));
      setData((cur) =>
        cur
          ? {
              ...cur,
              exercises: cur.exercises.filter((e) => e.id !== id),
              templates: cur.templates.map((t) => ({
                ...t,
                items: t.items.filter((i) => i.exercise_id !== id),
              })),
            }
          : cur,
      );
    },
    [handle],
  );

  const createTemplate = useCallback(
    async (body: { name: string; items: { exercise_id: string; target_sets: number }[] }) => {
      const { id } = await handle(() => api.createTemplate(body));
      await reload();
      return id;
    },
    [handle, reload],
  );

  const updateTemplate = useCallback(
    async (id: string, body: { name?: string; items?: { exercise_id: string; target_sets: number }[] }) => {
      await handle(() => api.updateTemplate(id, body));
      await reload();
    },
    [handle, reload],
  );

  const deleteTemplate = useCallback(
    async (id: string) => {
      await handle(() => api.deleteTemplate(id));
      setData((cur) => (cur ? { ...cur, templates: cur.templates.filter((t) => t.id !== id) } : cur));
    },
    [handle],
  );

  const value = useMemo<DataContextValue>(
    () => ({
      data,
      loading,
      error,
      needsAuth,
      saveState,
      reload,
      reloadQuiet: refreshQuiet,
      clearAuthError: () => setNeedsAuth(false),
      syncNow,
      saveSession,
      deleteSession,
      createExercise,
      updateExercise,
      deleteExercise,
      createTemplate,
      updateTemplate,
      deleteTemplate,
    }),
    [
      data,
      loading,
      error,
      needsAuth,
      saveState,
      reload,
      refreshQuiet,
      syncNow,
      saveSession,
      deleteSession,
      createExercise,
      updateExercise,
      deleteExercise,
      createTemplate,
      updateTemplate,
      deleteTemplate,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** All sessions sorted ascending (convenience). */
export function useSessions(): Session[] {
  const { data } = useData();
  return useMemo(() => [...(data?.sessions ?? [])].sort((a, b) => a.date.localeCompare(b.date)), [data]);
}

export function useTemplates(): Template[] {
  const { data } = useData();
  return data?.templates ?? [];
}
