import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Check, ChevronLeft, ChevronRight, Plus, Search, Trash2, TrendingUp, X } from "lucide-react";
import { useData, useSessions } from "../state/store";
import { useRestTimer } from "../components/RestTimer";
import type { SessionDraft } from "../lib/api";
import type { Exercise, SetEntry } from "../lib/types";
import { GROUP_COLORS } from "../lib/types";
import { addDays, estimate1RM, fmtDate, fmtKg, ghostFor, personalRecords, todayISO } from "../lib/fitness";
import {
  DELOAD_POSITION,
  WAVE_WORKOUTS,
  nextWavePosition,
  overloadPlan,
  planTarget,
  weightStepOf,
  type OverloadPlan,
} from "../lib/overload";
import { clearDraft, filledKey, loadDraft, markSynced, pickDraft, pruneDrafts, saveDraft } from "../lib/draftCache";

function buildRows(ex: Exercise): SetEntry[] {
  return [
    ...Array.from({ length: ex.warmup_slots }, (): SetEntry => ({ warmup: true, reps: null, weight: null })),
    ...Array.from({ length: ex.working_sets }, (): SetEntry => ({ warmup: false, reps: null, weight: null })),
  ];
}

function cloneDraft(d: SessionDraft): SessionDraft {
  return {
    template_id: d.template_id,
    notes: d.notes,
    items: d.items.map((i) => ({
      exercise_id: i.exercise_id,
      sets: i.sets.map((s) => ({ ...s })),
      ...(i.wave_position !== undefined ? { wave_position: i.wave_position } : {}),
    })),
  };
}

/** Ticks are tracked per exercise (not per position in the list), so removing one exercise can't move another's. */
const doneKey = (exerciseId: string, j: number) => `${exerciseId}:${j}`;

export default function LogWorkout() {
  const { data, saveSession, saveState } = useData();
  const sessions = useSessions();
  const timer = useRestTimer();
  const [params, setParams] = useSearchParams();
  const date = params.get("date") ?? todayISO();

  const [draft, setDraft] = useState<SessionDraft | null>(null);
  const [done, setDone] = useState<Record<string, boolean>>({});
  const [dirty, setDirty] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const initKey = useRef<string>("");
  const draftRef = useRef<SessionDraft | null>(null);
  draftRef.current = draft;
  /** The day `draft` belongs to (it lags `date` for a moment after the day changes). */
  const draftDate = useRef<string>("");
  const dirtyRef = useRef(false);
  /** What the server is known to hold for this day (see lib/draftCache.ts). */
  const syncedRef = useRef<string>("[]");
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const user = data?.user?.username ?? "";

  const exercises = useMemo(() => data?.exercises ?? [], [data]);
  const exMap = useMemo(() => new Map(exercises.map((e) => [e.id, e])), [exercises]);

  /* ---- initialize draft when the date changes ---- */
  useEffect(() => {
    if (!data || initKey.current === date) return;
    const existing = data.sessions.find((s) => s.date === date);
    const serverKey = filledKey(existing);
    const cached = user ? loadDraft(user, date) : null;
    // This device's own draft (with planned exercises that have nothing logged yet) is used when it
    // agrees with the server, or adds edits the server hasn't received. If the server's copy changed
    // elsewhere, the server wins.
    const pick = pickDraft(cached, serverKey);
    let next: SessionDraft;
    if (pick.use && cached) {
      next = cloneDraft(cached.draft);
      next.items = next.items.filter((it) => exMap.has(it.exercise_id));
    } else {
      next = existing ? cloneDraft(existing) : { template_id: null, notes: null, items: [] };
      // pad rows up to the exercise defaults so targets are visible
      next.items = next.items.map((it) => {
        const ex = exMap.get(it.exercise_id);
        if (!ex) return it;
        const sets = it.sets.map((s) => ({ ...s }));
        while (sets.filter((s) => s.warmup).length < ex.warmup_slots)
          sets.unshift({ warmup: true, reps: null, weight: null });
        while (sets.filter((s) => !s.warmup).length < ex.working_sets)
          sets.push({ warmup: false, reps: null, weight: null });
        return { ...it, sets };
      });
    }
    const unsent = pick.unsent;
    syncedRef.current = serverKey;
    draftDate.current = date;
    setDraft(next);
    const flags: Record<string, boolean> = {};
    next.items.forEach((it) =>
      it.sets.forEach((s, j) => {
        if (s.reps != null && s.weight != null) flags[doneKey(it.exercise_id, j)] = true;
      }),
    );
    setDone(flags);
    dirtyRef.current = unsent; // edits that never reached the server get sent now
    setDirty(unsent);
    initKey.current = date;
    if (user) pruneDrafts(user, todayISO());
  }, [data, date, exMap, user]);

  /* ---- keep the full draft on this device ---- */
  useEffect(() => {
    if (!draft || !user || draftDate.current !== date) return;
    if (draft.items.length === 0) clearDraft(user, date);
    else saveDraft(user, date, { draft, synced: syncedRef.current });
  }, [draft, date, user]);

  /* ---- ghost values: the wave's targets, or last session for everything else ---- */
  const ghosts = useMemo(() => {
    const map = new Map<string, SetEntry[]>();
    const sorted = [...sessions].filter((s) => s.date !== date).sort((a, b) => b.date.localeCompare(a.date));
    for (const s of sorted)
      for (const it of s.items)
        if (!map.has(it.exercise_id)) map.set(it.exercise_id, it.sets);
    return map;
  }, [sessions, date]);

  /** For exercises with the wave plan switched on: what to aim for, given the workout number picked for each. */
  const plans = useMemo(() => {
    const map = new Map<string, OverloadPlan>();
    for (const it of draft?.items ?? []) {
      const ex = exMap.get(it.exercise_id);
      if (!ex?.overload || it.wave_position === undefined) continue;
      const plan = overloadPlan(ex, sessions, date, it.wave_position);
      if (plan) map.set(ex.id, plan);
    }
    return map;
  }, [draft, exMap, sessions, date]);

  /** The workout number a new exercise card starts on: the one after the exercise's last marked workout. */
  const startPosition = (ex: Exercise): { wave_position?: number } => {
    const p = ex.overload ? nextWavePosition(ex.id, sessions, date) : undefined;
    return p === undefined ? {} : { wave_position: p };
  };

  /** The suggested reps × kg for a row: the wave's target where there is one, else last session's. */
  const suggestionFor = useCallback(
    (item: { exercise_id: string; sets: SetEntry[] }, j: number): { reps: number; weight: number } | null => {
      const plan = plans.get(item.exercise_id);
      if (plan && !item.sets[j]?.warmup) {
        const nth = item.sets.slice(0, j).filter((s) => !s.warmup).length;
        const target = planTarget(plan, nth);
        if (target) return target;
      }
      const ghost = ghostFor(ghosts.get(item.exercise_id), item.sets, j);
      return ghost && ghost.reps != null && ghost.weight != null ? { reps: ghost.reps, weight: ghost.weight } : null;
    },
    [ghosts, plans],
  );

  /* ---- PR baselines excluding the session being edited ---- */
  const prBase = useMemo(
    () => personalRecords(sessions.filter((s) => s.date !== date), exercises),
    [sessions, exercises, date],
  );

  /* ---- debounced auto-save ---- */
  // One save at a time, oldest first, so a slow request can never overwrite a newer one.
  const flush = useCallback(
    (forDate: string) => {
      const d = draftRef.current;
      if (!d || !dirtyRef.current || draftDate.current !== forDate) return;
      dirtyRef.current = false;
      setDirty(false);
      const body: SessionDraft = {
        template_id: d.template_id,
        notes: d.notes,
        items: d.items
          .map((it) => ({
            exercise_id: it.exercise_id,
            sets: it.sets.filter((s) => s.reps != null || s.weight != null),
            ...(it.wave_position !== undefined ? { wave_position: it.wave_position } : {}),
          }))
          .filter((it) => it.sets.length > 0),
      };
      const key = filledKey(body);
      saveChain.current = saveChain.current.then(async () => {
        if (!(await saveSession(forDate, body))) return;
        if (draftDate.current === forDate) syncedRef.current = key;
        if (user) markSynced(user, forDate, key);
      });
    },
    [saveSession, user],
  );

  useEffect(() => {
    if (!dirty) return;
    const t = window.setTimeout(() => flush(date), 700);
    return () => window.clearTimeout(t);
  }, [draft, dirty, date, flush]);

  // Leaving the page or switching day: send whatever is still waiting.
  useEffect(() => () => flush(date), [date, flush]);

  // The phone may freeze or discard the page once it is in the background.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") flush(date);
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onHide);
    };
  }, [date, flush]);

  /* ---- mutation helpers ---- */
  const mutate = useCallback((fn: (d: SessionDraft) => void) => {
    setDraft((cur) => {
      if (!cur) return cur;
      const next = cloneDraft(cur);
      fn(next);
      return next;
    });
    dirtyRef.current = true;
    setDirty(true);
  }, []);

  const startFromTemplate = (templateId: string) => {
    const tpl = data?.templates.find((t) => t.id === templateId);
    if (!tpl) return;
    mutate((d) => {
      d.template_id = templateId;
      d.items = tpl.items
        .filter((it) => exMap.has(it.exercise_id))
        .map((it) => {
          const ex = exMap.get(it.exercise_id)!;
          const warmups = Array.from({ length: ex.warmup_slots }, (): SetEntry => ({ warmup: true, reps: null, weight: null }));
          const working = Array.from({ length: Math.max(1, it.target_sets) }, (): SetEntry => ({ warmup: false, reps: null, weight: null }));
          return { exercise_id: it.exercise_id, sets: [...warmups, ...working], ...startPosition(ex) };
        });
    });
    setDone({});
  };

  const addExercise = (exId: string) => {
    const ex = exMap.get(exId);
    if (!ex) return;
    mutate((d) => {
      if (!d.items.some((i) => i.exercise_id === exId))
        d.items.push({ exercise_id: exId, sets: buildRows(ex), ...startPosition(ex) });
    });
    setShowAdd(false);
  };

  const removeExercise = (idx: number) => {
    const id = draft?.items[idx]?.exercise_id;
    mutate((d) => void d.items.splice(idx, 1));
    if (id)
      setDone((cur) => {
        const next: Record<string, boolean> = {};
        for (const k of Object.keys(cur)) if (!k.startsWith(`${id}:`)) next[k] = cur[k];
        return next;
      });
  };

  /** Says which workout of its wave this exercise is today (tapping the chosen number again clears it). */
  const setPosition = (i: number, position: number | undefined) =>
    mutate((d) => {
      if (position === undefined) delete d.items[i].wave_position;
      else d.items[i].wave_position = position;
    });

  const updateSet = (i: number, j: number, patch: Partial<SetEntry>) =>
    mutate((d) => Object.assign(d.items[i].sets[j], patch));

  const addSet = (i: number) =>
    mutate((d) => void d.items[i].sets.push({ warmup: false, reps: null, weight: null }));

  const removeSet = (i: number, j: number) => {
    const id = draft?.items[i]?.exercise_id;
    mutate((d) => void d.items[i].sets.splice(j, 1));
    if (!id) return;
    // Ticks of the sets after the removed one move up with them.
    setDone((cur) => {
      const next: Record<string, boolean> = {};
      for (const k of Object.keys(cur)) {
        const at = k.lastIndexOf(":");
        if (k.slice(0, at) !== id) next[k] = cur[k];
        else {
          const row = Number(k.slice(at + 1));
          if (row < j) next[k] = cur[k];
          else if (row > j) next[doneKey(id, row - 1)] = cur[k];
        }
      }
      return next;
    });
  };

  const toggleDone = (i: number, j: number) => {
    const item = draft?.items[i];
    const set = item?.sets[j];
    if (!item || !set) return;
    const key = doneKey(item.exercise_id, j);
    if (done[key]) {
      setDone((cur) => ({ ...cur, [key]: false }));
      return;
    }
    let r = set.reps;
    let w = set.weight;
    if (r == null || w == null) {
      const suggested = suggestionFor(item, j);
      if (suggested) {
        r = suggested.reps;
        w = suggested.weight;
        updateSet(i, j, { reps: r, weight: w });
      }
    }
    if (r == null || w == null) return; // needs manual input first
    setDone((cur) => ({ ...cur, [key]: true }));
    timer.start(); // rest after warm-up sets as well as working sets
  };

  const shiftDate = (delta: number) => setParams({ date: addDays(date, delta) });

  if (!draft) return null;

  const summary = draft.items.reduce(
    (acc, it) => {
      for (const s of it.sets) {
        if (s.reps == null || s.weight == null) continue;
        acc.sets += s.warmup ? 0 : 1;
        if (!s.warmup) acc.volume += s.reps * s.weight;
      }
      return acc;
    },
    { sets: 0, volume: 0 },
  );

  return (
    <div className="space-y-4">
      {/* header */}
      <header className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <button className="btn-ghost !px-2" onClick={() => shiftDate(-1)} aria-label="Previous day">
            <ChevronLeft className="h-4 w-4" />
          </button>
          <div>
            <h1 className="text-lg font-bold leading-tight text-white">{fmtDate(date, { weekday: "long" })}</h1>
            <p className="text-xs text-stone-500">{fmtDate(date, { day: "numeric", month: "long", year: "numeric" })}</p>
          </div>
          <button className="btn-ghost !px-2" onClick={() => shiftDate(1)} aria-label="Next day">
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
        <div className="text-right">
          <div className="text-sm font-semibold text-white">{fmtKg(summary.volume)}</div>
          <div className="text-[11px] text-stone-500">
            {summary.sets} working sets ·{" "}
            {saveState === "saving" ? (
              <span className="text-amber-400">saving…</span>
            ) : saveState === "saved" ? (
              <span className="text-amber-400">saved</span>
            ) : saveState === "error" ? (
              <span className="text-red-400">save failed — retrying on next edit</span>
            ) : (
              "cloud synced"
            )}
          </div>
        </div>
      </header>

      {/* template picker */}
      {draft.items.length === 0 && (
        <section className="space-y-3">
          <div className="card p-4">
            <h2 className="mb-1 text-sm font-semibold text-white">Start a workout</h2>
            <p className="mb-4 text-xs text-stone-500">Pick a day plan — every value is prefilled from your last session.</p>
            <div className="grid gap-2 sm:grid-cols-3">
              {(data?.templates ?? []).map((t) => (
                <button
                  key={t.id}
                  className="rounded-xl border border-line bg-black/20 p-3 text-left transition hover:border-amber-500/50"
                  onClick={() => startFromTemplate(t.id)}
                >
                  <div className="text-sm font-semibold text-white">{t.name}</div>
                  <div className="mt-0.5 text-[11px] text-stone-500">{t.items.length} exercises</div>
                </button>
              ))}
              <button
                className="rounded-xl border border-dashed border-line p-3 text-left text-sm text-stone-400 transition hover:border-amber-500/50 hover:text-stone-200"
                onClick={() => setShowAdd(true)}
              >
                <Plus className="mb-1 h-4 w-4" /> Start empty / add exercises
              </button>
            </div>
          </div>
        </section>
      )}

      {/* exercise cards */}
      <div className="space-y-3">
        {draft.items.map((item, i) => {
          const ex = exMap.get(item.exercise_id);
          if (!ex) return null;
          const pr = prBase.get(ex.id);
          const plan = plans.get(ex.id);
          const step = weightStepOf(ex);
          return (
            <section key={item.exercise_id} className="card overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <h3 className="truncate text-sm font-semibold text-white">{ex.name}</h3>
                  <span className={`chip ${GROUP_COLORS[ex.group]}`}>{ex.group}</span>
                </div>
                <div className="flex items-center gap-2">
                  {pr && (
                    <span className="hidden text-[11px] text-stone-500 sm:inline">
                      PR {Math.round(pr.e1rm)} kg
                    </span>
                  )}
                  <button
                    className="rounded-lg p-1.5 text-stone-500 hover:bg-red-500/10 hover:text-red-400"
                    onClick={() => removeExercise(i)}
                    aria-label={`Remove ${ex.name}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {ex.overload && (
                <div className="space-y-1.5 border-b border-line bg-amber-500/5 px-3 py-2">
                  <div className="flex items-center gap-2">
                    <TrendingUp className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
                    <span className="text-[11px] font-medium text-amber-300/90">Workout in wave</span>
                    <div className="ml-auto flex items-center gap-1" role="group" aria-label={`Workout of the wave for ${ex.name}`}>
                      {Array.from({ length: WAVE_WORKOUTS }, (_, k) => k + 1).map((n) => {
                        const on = item.wave_position === n;
                        return (
                          <button
                            key={n}
                            type="button"
                            aria-pressed={on}
                            aria-label={n === DELOAD_POSITION ? `Workout ${n}, the deload` : `Workout ${n}`}
                            onClick={() => setPosition(i, on ? undefined : n)}
                            className={`h-8 rounded-md px-2 text-xs font-semibold ${n === DELOAD_POSITION ? "" : "min-w-8"} ${
                              on ? "bg-amber-500 text-black" : "bg-black/30 text-stone-400 hover:text-white"
                            }`}
                          >
                            {n === DELOAD_POSITION ? "Deload" : n}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <p className="text-[11px] leading-snug text-stone-500">
                    {plan ? (
                      <>
                        <span className="font-medium text-amber-300/90">{plan.label}</span>
                        {plan.anchorDate ? ` · from your workout 1 on ${fmtDate(plan.anchorDate, { day: "numeric", month: "short" })}` : ""}
                        {" — "}
                        {plan.note}
                      </>
                    ) : (
                      "Pick which workout of the wave this is to get targets."
                    )}
                  </p>
                </div>
              )}

              {/* Which box is which — the labels sit over the two steppers. */}
              <div className="flex items-center gap-1.5 px-2 pt-2 text-[10px] font-semibold uppercase tracking-wide text-stone-600 sm:gap-2 sm:px-3">
                <span className="h-0 w-8 shrink-0" aria-hidden="true" />
                <span className="h-0 w-7 shrink-0 sm:w-9" aria-hidden="true" />
                <span className="min-w-0 flex-[1.2] text-center">kg</span>
                <span className="hidden w-2 shrink-0 sm:inline" aria-hidden="true" />
                <span className="min-w-0 flex-1 text-center">reps</span>
                <span className="hidden w-6 shrink-0 text-right sm:inline">1RM</span>
                <span className="w-6 shrink-0 sm:hidden" aria-hidden="true" />
              </div>

              <div className="divide-y divide-line/60">
                {item.sets.map((set, j) => {
                  const isDone = !!done[doneKey(item.exercise_id, j)];
                  const suggested = suggestionFor(item, j);
                  const e =
                    set.reps != null && set.weight != null && !set.warmup
                      ? estimate1RM(ex.formula, set.weight, set.reps)
                      : null;
                  const isPr = e != null && pr != null && e > pr.e1rm + 1e-9;
                  return (
                    <div
                      key={j}
                      className={`flex items-center gap-1.5 px-2 py-2 sm:gap-2 sm:px-3 ${
                        isPr ? "bg-amber-500/10 shadow-[inset_3px_0_0_0_#fbbf24]" : set.warmup ? "bg-black/20" : ""
                      }`}
                    >
                      <button
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border transition ${
                          isDone
                            ? "border-amber-500 bg-amber-500 text-amber-950"
                            : "border-line text-stone-600 hover:border-stone-500"
                        }`}
                        onClick={() => toggleDone(i, j)}
                        aria-label={isDone ? "Mark set not done" : "Log set"}
                      >
                        <Check className="h-4 w-4" />
                      </button>

                      <span
                        className={`w-7 shrink-0 text-center text-[10px] font-semibold uppercase tracking-wide sm:w-9 ${
                          isPr ? "text-amber-300" : "text-stone-500"
                        }`}
                        title={isPr ? "New best estimated 1RM" : undefined}
                      >
                        {set.warmup ? "WU" : `S${item.sets.slice(0, j).filter((s) => !s.warmup).length + 1}`}
                        {isPr && <span className="sr-only"> — personal record</span>}
                      </span>

                      <Stepper
                        value={set.weight}
                        step={step}
                        suffix="kg"
                        wide
                        ghost={suggested ? String(suggested.weight) : null}
                        highlight={isPr}
                        onChange={(v) => updateSet(i, j, { weight: v })}
                      />
                      <span className="hidden text-stone-600 sm:inline">×</span>
                      <Stepper
                        value={set.reps}
                        step={1}
                        suffix="reps"
                        ghost={suggested ? String(suggested.reps) : null}
                        highlight={isPr}
                        onChange={(v) => updateSet(i, j, { reps: v })}
                      />

                      {e != null && (
                        <span
                          className={`hidden shrink-0 text-[11px] tabular-nums sm:inline ${
                            isPr ? "font-semibold text-amber-300" : "text-stone-500"
                          }`}
                        >
                          {Math.round(e)}
                        </span>
                      )}

                      <button
                        className="ml-auto shrink-0 rounded-lg p-1 text-stone-600 hover:bg-white/5 hover:text-stone-300 sm:hidden"
                        onClick={() => removeSet(i, j)}
                        aria-label="Remove set"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center justify-between border-t border-line px-3 py-2">
                <button className="btn-ghost !py-1.5 text-xs" onClick={() => addSet(i)}>
                  <Plus className="h-3.5 w-3.5" /> Add set
                </button>
                <button
                  className="hidden text-xs text-stone-600 hover:text-red-400 sm:block"
                  onClick={() => removeSet(i, item.sets.length - 1)}
                >
                  Remove last set
                </button>
              </div>
            </section>
          );
        })}
      </div>

      {draft.items.length > 0 && (
        <button className="btn-ghost w-full" onClick={() => setShowAdd(true)}>
          <Plus className="h-4 w-4" /> Add exercise
        </button>
      )}

      {showAdd && <AddExerciseModal exercises={exercises} onPick={addExercise} onClose={() => setShowAdd(false)} />}
    </div>
  );
}

/* ---------------- stepper input ---------------- */

function Stepper({
  value,
  step,
  suffix,
  ghost,
  highlight = false,
  wide = false,
  onChange,
}: {
  value: number | null;
  step: number;
  suffix: string;
  ghost: string | null;
  /** A personal-record set: amber border and numbers (no extra badge, so the field keeps its width). */
  highlight?: boolean;
  /** The weight box: a little wider, so "117.5" fits on a narrow phone. */
  wide?: boolean;
  onChange: (v: number | null) => void;
}) {
  const [text, setText] = useState<string>(value != null ? String(value) : "");
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(value != null ? String(value) : "");
  }, [value, focused]);

  const commit = (raw: string) => {
    const n = Number(raw.replace(",", "."));
    onChange(raw.trim() === "" || !Number.isFinite(n) || n < 0 ? null : Math.round(n * 100) / 100);
  };

  const bump = (dir: 1 | -1) => {
    const base = value ?? 0;
    const next = Math.max(0, Math.round((base + dir * step) * 100) / 100);
    onChange(next);
    setText(String(next));
  };

  return (
    <div
      className={`flex min-w-0 items-center overflow-hidden rounded-lg border bg-black/30 ${
        wide ? "flex-[1.2]" : "flex-1"
      } ${highlight ? "border-amber-400/70" : "border-line"}`}
    >
      <button
        className="shrink-0 px-1.5 py-2 text-stone-500 hover:bg-white/5 active:bg-white/10"
        onClick={() => bump(-1)}
        aria-label={`Decrease ${suffix}`}
      >
        −
      </button>
      <input
        className={`w-full min-w-0 bg-transparent px-0.5 text-center text-sm font-semibold tabular-nums outline-none placeholder:text-stone-600 ${
          highlight ? "text-amber-300" : "text-white"
        }`}
        inputMode="decimal"
        size={4}
        value={text}
        placeholder={ghost ?? ""}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commit(text);
        }}
        onChange={(e) => {
          setText(e.target.value);
          commit(e.target.value);
        }}
      />
      <button
        className="shrink-0 px-1.5 py-2 text-stone-500 hover:bg-white/5 active:bg-white/10"
        onClick={() => bump(1)}
        aria-label={`Increase ${suffix}`}
      >
        +
      </button>
    </div>
  );
}

/* ---------------- add-exercise modal ---------------- */

function AddExerciseModal({
  exercises,
  onPick,
  onClose,
}: {
  exercises: Exercise[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const filtered = exercises.filter((e) => e.name.toLowerCase().includes(q.trim().toLowerCase()));
  const groups = ["PUSH", "PULL", "LEGS"] as const;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div
        className="flex max-h-[85dvh] w-full max-w-md flex-col rounded-t-2xl border border-line bg-panel sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 text-stone-500" />
          <input
            className="flex-1 bg-transparent text-sm text-white outline-none placeholder:text-stone-600"
            placeholder="Search exercises…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <button className="rounded-lg p-1.5 text-stone-500 hover:bg-white/10" onClick={onClose} aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto p-2">
          {groups.map((g) => {
            const list = filtered.filter((e) => e.group === g);
            if (!list.length) return null;
            return (
              <div key={g} className="mb-2">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-stone-600">{g}</div>
                {list.map((e) => (
                  <button
                    key={e.id}
                    className="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm text-stone-200 hover:bg-white/5"
                    onClick={() => onPick(e.id)}
                  >
                    {e.name}
                    <span className="text-[11px] text-stone-600">
                      {e.warmup_slots} WU · {e.working_sets} sets
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
          {!filtered.length && <div className="p-4 text-center text-sm text-stone-600">No matches.</div>}
        </div>
      </div>
    </div>
  );
}
