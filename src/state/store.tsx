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
import { clearDraft } from "../lib/draftCache";
import type { Bootstrap, Exercise, NutritionDay, NutritionImportSummary, NutritionSettings, Session, Template } from "../lib/types";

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
  saveSession: (date: string, draft: SessionDraft) => Promise<boolean>;
  deleteSession: (date: string) => Promise<void>;
  /** Saves what was typed for a day; an empty field clears it. */
  saveNutritionDay: (date: string, fields: Partial<Record<"kcal" | "protein" | "carbs" | "fat" | "weight", number | null>>) => Promise<void>;
  saveNutritionSettings: (settings: NutritionSettings) => Promise<void>;
  /** Imports rows read from Cronometer's files, then refreshes. */
  importNutrition: (payload: Parameters<typeof api.importNutrition>[0]) => Promise<NutritionImportSummary>;
  createExercise: (body: {
    name: string;
    muscle_group: string;
    formula: string;
    warmup_slots: number;
    working_sets: number;
    weight_step?: number;
    overload?: boolean;
  }) => Promise<string>;
  updateExercise: (id: string, body: Partial<Exercise>) => Promise<void>;
  deleteExercise: (id: string) => Promise<void>;
  createTemplate: (body: { name: string; items: { exercise_id: string; target_sets: number }[] }) => Promise<string>;
  updateTemplate: (id: string, body: { name?: string; items?: { exercise_id: string; target_sets: number }[] }) => Promise<void>;
  deleteTemplate: (id: string) => Promise<void>;
}

const Ctx = createContext<DataContextValue | null>(null);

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
  const dataRef = useRef<Bootstrap | null>(null);
  dataRef.current = data;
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

  /** Refetch without toggling the global loading state. */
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

  const handle = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof AuthError) setNeedsAuth(true);
      throw e;
    }
  }, []);

  const saveSession = useCallback(
    async (date: string, draft: SessionDraft): Promise<boolean> => {
      setSaveState("saving");
      try {
        const saved = await handle(() => api.saveSession(date, draft));
        // Marking a workout numbers the exercise's other workouts too; mirror what the server did.
        const waves = new Map((saved.waves ?? []).map((w) => [`${w.date}:${w.exercise_id}`, w.wave_position]));
        setData((cur) => {
          if (!cur) return cur;
          const sessions = [
            ...cur.sessions
              .filter((s) => s.date !== date)
              .map((s) =>
                waves.size === 0 || !s.items.some((i) => waves.has(`${s.date}:${i.exercise_id}`))
                  ? s
                  : {
                      ...s,
                      items: s.items.map((i) => {
                        const n = waves.get(`${s.date}:${i.exercise_id}`);
                        return n === undefined ? i : { ...i, wave_position: n };
                      }),
                    },
              ),
          ];
          if (draft.items.length > 0)
            sessions.push({ date, template_id: draft.template_id ?? null, notes: draft.notes ?? null, items: draft.items });
          sessions.sort((a, b) => a.date.localeCompare(b.date));
          return { ...cur, sessions };
        });
        setSaveState("saved");
        window.setTimeout(() => setSaveState((s) => (s === "saved" ? "idle" : s)), 2000);
        return true;
      } catch {
        setSaveState("error");
        return false;
      }
    },
    [handle],
  );

  const deleteSession = useCallback(
    async (date: string) => {
      await handle(() => api.deleteSession(date));
      if (dataRef.current?.user) clearDraft(dataRef.current.user.username, date); // don't let a cached draft bring it back
      setData((cur) => (cur ? { ...cur, sessions: cur.sessions.filter((s) => s.date !== date) } : cur));
    },
    [handle],
  );

  const saveNutritionDay = useCallback(
    async (date: string, fields: Partial<Record<"kcal" | "protein" | "carbs" | "fat" | "weight", number | null>>) => {
      const saved = await handle(() => api.saveNutritionDay(date, fields));
      setData((cur) => {
        if (!cur) return cur;
        const days = cur.nutrition.filter((d) => d.date !== date);
        if (saved.day) days.push(saved.day);
        days.sort((a, b) => a.date.localeCompare(b.date));
        return { ...cur, nutrition: days };
      });
    },
    [handle],
  );

  const saveNutritionSettings = useCallback(
    async (settings: NutritionSettings) => {
      const saved = await handle(() => api.saveNutritionSettings(settings));
      setData((cur) => (cur ? { ...cur, nutrition_settings: saved.settings } : cur));
    },
    [handle],
  );

  const importNutrition = useCallback(
    async (payload: Parameters<typeof api.importNutrition>[0]): Promise<NutritionImportSummary> => {
      const summary = await handle(() => api.importNutrition(payload));
      await refreshQuiet();
      return summary;
    },
    [handle, refreshQuiet],
  );

  const createExercise = useCallback(
    async (body: {
      name: string;
      muscle_group: string;
      formula: string;
      warmup_slots: number;
      working_sets: number;
      weight_step?: number;
      overload?: boolean;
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
      saveSession,
      deleteSession,
      saveNutritionDay,
      saveNutritionSettings,
      importNutrition,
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
      saveSession,
      deleteSession,
      saveNutritionDay,
      saveNutritionSettings,
      importNutrition,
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

/** Nutrition days (ascending by date) and the saved goals, null until they were saved once. */
export function useNutrition(): { days: NutritionDay[]; settings: NutritionSettings | null } {
  const { data } = useData();
  return useMemo(() => ({ days: data?.nutrition ?? [], settings: data?.nutrition_settings ?? null }), [data]);
}

export function useTemplates(): Template[] {
  const { data } = useData();
  return data?.templates ?? [];
}
