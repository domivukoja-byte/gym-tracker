import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Check, ChevronLeft, ChevronRight, Plus, Search, Trash2, X } from "lucide-react";
import { useData, useSessions } from "../state/store";
import { useRestTimer } from "../components/RestTimer";
import type { SessionDraft } from "../lib/api";
import type { Exercise, SetEntry } from "../lib/types";
import { GROUP_COLORS } from "../lib/types";
import { estimate1RM, fmtDate, fmtKg, personalRecords, todayISO } from "../lib/fitness";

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
    items: d.items.map((i) => ({ exercise_id: i.exercise_id, sets: i.sets.map((s) => ({ ...s })) })),
  };
}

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

  const exercises = useMemo(() => data?.exercises ?? [], [data]);
  const exMap = useMemo(() => new Map(exercises.map((e) => [e.id, e])), [exercises]);

  /* ---- initialize draft when the date changes ---- */
  useEffect(() => {
    if (!data || initKey.current === date) return;
    const existing = data.sessions.find((s) => s.date === date);
    const next: SessionDraft = existing
      ? cloneDraft(existing)
      : { template_id: null, notes: null, items: [] };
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
    setDraft(next);
    const flags: Record<string, boolean> = {};
    next.items.forEach((it, i) =>
      it.sets.forEach((s, j) => {
        if (s.reps != null && s.weight != null) flags[`${i}:${j}`] = true;
      }),
    );
    setDone(flags);
    setDirty(false);
    initKey.current = date;
  }, [data, date, exMap]);

  /* ---- ghost values: last session (other dates) per exercise ---- */
  const ghosts = useMemo(() => {
    const map = new Map<string, SetEntry[]>();
    const sorted = [...sessions].filter((s) => s.date !== date).sort((a, b) => b.date.localeCompare(a.date));
    for (const s of sorted)
      for (const it of s.items)
        if (!map.has(it.exercise_id)) map.set(it.exercise_id, it.sets);
    return map;
  }, [sessions, date]);

  /* ---- PR baselines excluding the session being edited ---- */
  const prBase = useMemo(
    () => personalRecords(sessions.filter((s) => s.date !== date), exercises),
    [sessions, exercises, date],
  );

  /* ---- debounced auto-save (cloud) ---- */
  const persist = useCallback(() => {
    const d = draftRef.current;
    if (!d) return;
    const items = d.items
      .map((it) => ({
        exercise_id: it.exercise_id,
        sets: it.sets.filter((s) => s.reps != null || s.weight != null),
      }))
      .filter((it) => it.sets.length > 0);
    void saveSession(date, { template_id: d.template_id, notes: d.notes, items });
  }, [date, saveSession]);

  const pending = useRef(false);
  useEffect(() => {
    if (!dirty || !draft) return;
    pending.current = true;
    const t = window.setTimeout(() => {
      pending.current = false;
      persist();
      setDirty(false);
    }, 700);
    return () => {
      window.clearTimeout(t);
      if (pending.current) {
        pending.current = false;
        persist();
        setDirty(false);
      }
    };
  }, [draft, dirty, persist]);

  /* ---- mutation helpers ---- */
  const mutate = useCallback((fn: (d: SessionDraft) => void) => {
    setDraft((cur) => {
      if (!cur) return cur;
      const next = cloneDraft(cur);
      fn(next);
      return next;
    });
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
          return { exercise_id: it.exercise_id, sets: [...warmups, ...working] };
        });
    });
    setDone({});
  };

  const addExercise = (exId: string) => {
    const ex = exMap.get(exId);
    if (!ex) return;
    mutate((d) => {
      if (!d.items.some((i) => i.exercise_id === exId)) d.items.push({ exercise_id: exId, sets: buildRows(ex) });
    });
    setShowAdd(false);
  };

  const removeExercise = (idx: number) => mutate((d) => void d.items.splice(idx, 1));

  const updateSet = (i: number, j: number, patch: Partial<SetEntry>) =>
    mutate((d) => Object.assign(d.items[i].sets[j], patch));

  const addSet = (i: number) =>
    mutate((d) => void d.items[i].sets.push({ warmup: false, reps: null, weight: null }));

  const removeSet = (i: number, j: number) => {
    mutate((d) => void d.items[i].sets.splice(j, 1));
    setDone((cur) => {
      const next: Record<string, boolean> = {};
      for (const k of Object.keys(cur)) {
        const [a, b] = k.split(":").map(Number);
        if (a !== i) next[k] = cur[k];
        else if (b < j) next[k] = cur[k];
      }
      return next;
    });
  };

  const toggleDone = (i: number, j: number) => {
    const item = draft?.items[i];
    const set = item?.sets[j];
    if (!item || !set) return;
    const key = `${i}:${j}`;
    if (done[key]) {
      setDone((cur) => ({ ...cur, [key]: false }));
      return;
    }
    let r = set.reps;
    let w = set.weight;
    if (r == null || w == null) {
      const ghost = ghosts.get(item.exercise_id)?.[j];
      if (ghost && ghost.reps != null && ghost.weight != null) {
        r = ghost.reps;
        w = ghost.weight;
        updateSet(i, j, { reps: r, weight: w });
      }
    }
    if (r == null || w == null) return; // needs manual input first
    setDone((cur) => ({ ...cur, [key]: true }));
    if (!set.warmup) timer.start();
  };

  const shiftDate = (delta: number) => {
    const d = new Date(date + "T00:00:00");
    d.setDate(d.getDate() + delta);
    setParams({ date: d.toISOString().slice(0, 10) });
  };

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
            <p className="text-xs text-slate-500">{fmtDate(date, { day: "numeric", month: "long", year: "numeric" })}</p>
          </div>
          <button className="btn-ghost !px-2" onClick={() => shiftDate(1)} aria-label="Next day">
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
        <div className="text-right">
          <div className="text-sm font-semibold text-white">{fmtKg(summary.volume)}</div>
          <div className="text-[11px] text-slate-500">
            {summary.sets} working sets ·{" "}
            {saveState === "saving" ? (
              <span className="text-amber-400">saving…</span>
            ) : saveState === "saved" ? (
              <span className="text-emerald-400">saved</span>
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
            <p className="mb-4 text-xs text-slate-500">Pick a day plan — every value is prefilled from your last session.</p>
            <div className="grid gap-2 sm:grid-cols-3">
              {(data?.templates ?? []).map((t) => (
                <button
                  key={t.id}
                  className="rounded-xl border border-line bg-black/20 p-3 text-left transition hover:border-emerald-500/50"
                  onClick={() => startFromTemplate(t.id)}
                >
                  <div className="text-sm font-semibold text-white">{t.name}</div>
                  <div className="mt-0.5 text-[11px] text-slate-500">{t.items.length} exercises</div>
                </button>
              ))}
              <button
                className="rounded-xl border border-dashed border-line p-3 text-left text-sm text-slate-400 transition hover:border-emerald-500/50 hover:text-slate-200"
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
          const ghost = ghosts.get(item.exercise_id);
          const pr = prBase.get(ex.id);
          return (
            <section key={item.exercise_id} className="card overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <h3 className="truncate text-sm font-semibold text-white">{ex.name}</h3>
                  <span className={`chip ${GROUP_COLORS[ex.group]}`}>{ex.group}</span>
                </div>
                <div className="flex items-center gap-2">
                  {pr && (
                    <span className="hidden text-[11px] text-slate-500 sm:inline">
                      PR {Math.round(pr.e1rm)} kg
                    </span>
                  )}
                  <button
                    className="rounded-lg p-1.5 text-slate-500 hover:bg-red-500/10 hover:text-red-400"
                    onClick={() => removeExercise(i)}
                    aria-label={`Remove ${ex.name}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div className="divide-y divide-line/60">
                {item.sets.map((set, j) => {
                  const key = `${i}:${j}`;
                  const isDone = !!done[key];
                  const ghostSet = ghost?.[j];
                  const ghostLabel =
                    ghostSet && ghostSet.reps != null && ghostSet.weight != null
                      ? `${ghostSet.weight}×${ghostSet.reps}`
                      : null;
                  const e =
                    set.reps != null && set.weight != null && !set.warmup
                      ? estimate1RM(ex.formula, set.weight, set.reps)
                      : null;
                  const isPr = e != null && pr != null && e > pr.e1rm + 1e-9;
                  return (
                    <div key={j} className={`flex items-center gap-2 px-3 py-2 ${set.warmup ? "bg-black/20" : ""}`}>
                      <button
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border transition ${
                          isDone
                            ? "border-emerald-500 bg-emerald-500 text-emerald-950"
                            : "border-line text-slate-600 hover:border-slate-500"
                        }`}
                        onClick={() => toggleDone(i, j)}
                        aria-label={isDone ? "Mark set not done" : "Log set"}
                      >
                        <Check className="h-4 w-4" />
                      </button>

                      <span className="w-9 shrink-0 text-center text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                        {set.warmup ? "WU" : `S${item.sets.slice(0, j).filter((s) => !s.warmup).length + 1}`}
                      </span>

                      <Stepper
                        value={set.weight}
                        step={2.5}
                        suffix="kg"
                        ghost={ghostLabel ? ghostLabel.split("×")[0] : null}
                        onChange={(v) => updateSet(i, j, { weight: v })}
                      />
                      <span className="text-slate-600">×</span>
                      <Stepper
                        value={set.reps}
                        step={1}
                        suffix="reps"
                        ghost={ghostLabel ? ghostLabel.split("×")[1] : null}
                        onChange={(v) => updateSet(i, j, { reps: v })}
                      />

                      {isPr ? (
                        <span className="chip shrink-0 border-amber-500/40 bg-amber-500/15 text-amber-300" title="New best e1RM!">
                          PR
                        </span>
                      ) : e != null ? (
                        <span className="hidden shrink-0 text-[11px] tabular-nums text-slate-500 sm:inline">
                          {Math.round(e)}
                        </span>
                      ) : null}

                      <button
                        className="ml-auto rounded-lg p-1.5 text-slate-600 hover:bg-white/5 hover:text-slate-300 sm:hidden"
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
                  className="hidden text-xs text-slate-600 hover:text-red-400 sm:block"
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
  onChange,
}: {
  value: number | null;
  step: number;
  suffix: string;
  ghost: string | null;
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
    <div className="flex min-w-0 flex-1 items-center overflow-hidden rounded-lg border border-line bg-black/30">
      <button className="px-2 py-2 text-slate-500 hover:bg-white/5 active:bg-white/10" onClick={() => bump(-1)} aria-label={`Decrease ${suffix}`}>
        −
      </button>
      <input
        className="w-full min-w-0 bg-transparent text-center text-sm font-semibold text-white outline-none placeholder:text-slate-600"
        inputMode="decimal"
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
      <button className="px-2 py-2 text-slate-500 hover:bg-white/5 active:bg-white/10" onClick={() => bump(1)} aria-label={`Increase ${suffix}`}>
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
          <Search className="h-4 w-4 text-slate-500" />
          <input
            autoFocus
            className="flex-1 bg-transparent text-sm text-white outline-none placeholder:text-slate-600"
            placeholder="Search exercises…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <button className="rounded-lg p-1.5 text-slate-500 hover:bg-white/10" onClick={onClose} aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto p-2">
          {groups.map((g) => {
            const list = filtered.filter((e) => e.group === g);
            if (!list.length) return null;
            return (
              <div key={g} className="mb-2">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-600">{g}</div>
                {list.map((e) => (
                  <button
                    key={e.id}
                    className="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-sm text-slate-200 hover:bg-white/5"
                    onClick={() => onPick(e.id)}
                  >
                    {e.name}
                    <span className="text-[11px] text-slate-600">
                      {e.warmup_slots} WU · {e.working_sets} sets
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
          {!filtered.length && <div className="p-4 text-center text-sm text-slate-600">No matches.</div>}
        </div>
      </div>
    </div>
  );
}
