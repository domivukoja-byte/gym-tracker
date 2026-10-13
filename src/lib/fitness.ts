import type { Exercise, FormulaKey, MuscleGroup, Session, SessionItem, SetEntry } from "./types";

/** Estimated 1RM — formulas transcribed exactly from the workbook's "1RM calc" sheet. */
export function estimate1RM(formula: FormulaKey, weight: number, reps: number): number | null {
  if (!(weight > 0) || !(reps > 0)) return null;
  switch (formula) {
    case "brzycki":
      return reps < 37 ? (weight * 36) / (37 - reps) : null;
    case "epley":
      return weight * (1 + reps / 30);
    case "mayhew075":
      return weight / (0.488 + 0.538 * Math.exp(-0.075 * reps));
    case "exponential055":
      return weight / (0.522 + 0.419 * Math.exp(-0.055 * reps));
  }
}

/** Volume (tonnage) of working sets only — warm-ups excluded, like the spreadsheet. */
export function sessionVolume(item: SessionItem): number {
  return item.sets.reduce(
    (sum, s) => (s.warmup || s.reps == null || s.weight == null ? sum : sum + s.reps * s.weight),
    0,
  );
}

export function totalVolume(session: Session): number {
  return session.items.reduce((sum, it) => sum + sessionVolume(it), 0);
}

export function workingSetCount(session: Session): number {
  return session.items.reduce(
    (sum, it) => sum + it.sets.filter((s) => !s.warmup && s.reps != null && s.weight != null).length,
    0,
  );
}

export interface SetWithMeta {
  date: string;
  exerciseId: string;
  set: SetEntry;
  e1rm: number | null;
}

/** Every completed working set across history, for PR + trend computation. */
export function allWorkingSets(sessions: Session[]): SetWithMeta[] {
  const out: SetWithMeta[] = [];
  for (const s of sessions)
    for (const it of s.items)
      for (const set of it.sets) {
        if (set.warmup || set.reps == null || set.weight == null) continue;
        out.push({
          date: s.date,
          exerciseId: it.exercise_id,
          set,
          e1rm: null, // filled by caller with the exercise formula
        });
      }
  return out;
}

export interface PR {
  exerciseId: string;
  date: string;
  e1rm: number;
  reps: number;
  weight: number;
}

/** Best-ever e1RM per exercise (ties broken by heavier top set, then later date). */
export function personalRecords(sessions: Session[], exercises: Exercise[]): Map<string, PR> {
  const byId = new Map(exercises.map((e) => [e.id, e]));
  const best = new Map<string, PR>();
  for (const s of sessions)
    for (const it of s.items) {
      const ex = byId.get(it.exercise_id);
      if (!ex) continue;
      for (const set of it.sets) {
        if (set.warmup || set.reps == null || set.weight == null) continue;
        const e = estimate1RM(ex.formula, set.weight, set.reps);
        if (e == null) continue;
        const cur = best.get(ex.id);
        if (
          !cur ||
          e > cur.e1rm + 1e-9 ||
          (Math.abs(e - cur.e1rm) < 1e-9 &&
            (set.weight > cur.weight || (set.weight === cur.weight && s.date >= cur.date)))
        )
          best.set(ex.id, {
            exerciseId: ex.id,
            date: s.date,
            e1rm: e,
            reps: set.reps,
            weight: set.weight,
          });
      }
    }
  return best;
}

/** e1RM time series per exercise (best set of each session), ascending by date. */
export function e1rmSeries(sessions: Session[], exercise: Exercise) {
  const pts: { date: string; e1rm: number; weight: number; reps: number }[] = [];
  const sorted = [...sessions].sort((a, b) => a.date.localeCompare(b.date));
  for (const s of sorted) {
    const item = s.items.find((i) => i.exercise_id === exercise.id);
    if (!item) continue;
    let best: { date: string; e1rm: number; weight: number; reps: number } | null = null;
    for (const set of item.sets) {
      if (set.warmup || set.reps == null || set.weight == null) continue;
      const e = estimate1RM(exercise.formula, set.weight, set.reps);
      if (e == null) continue;
      if (!best || e > best.e1rm)
        best = { date: s.date, e1rm: e, weight: set.weight, reps: set.reps };
    }
    if (best) pts.push(best);
  }
  return pts;
}

/** Per-session volume, ascending by date. */
export function volumeSeries(sessions: Session[]) {
  return [...sessions]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((s) => ({ date: s.date, volume: Math.round(totalVolume(s)), sets: workingSetCount(s) }));
}

/** Volume by muscle group over the trailing window (days, ending today or last session). */
export function groupSplit(sessions: Session[], exercises: Exercise[], days: number, endDate: string) {
  const byId = new Map(exercises.map((e) => [e.id, e]));
  const from = new Date(endDate + "T00:00:00");
  from.setDate(from.getDate() - days + 1);
  const fromStr = from.toISOString().slice(0, 10);
  const out: Record<MuscleGroup, number> = { PUSH: 0, PULL: 0, LEGS: 0 };
  for (const s of sessions) {
    if (s.date < fromStr || s.date > endDate) continue;
    for (const it of s.items) {
      const ex = byId.get(it.exercise_id);
      if (ex) out[ex.group] += sessionVolume(it);
    }
  }
  return out;
}

export function currentStreak(sessions: Session[], today: string): number {
  const days = new Set(sessions.map((s) => s.date));
  let streak = 0;
  const d = new Date(today + "T00:00:00");
  // allow the streak to stand if today isn't logged yet but yesterday was
  if (!days.has(today)) d.setDate(d.getDate() - 1);
  for (;;) {
    const key = d.toISOString().slice(0, 10);
    if (!days.has(key)) break;
    streak++;
    d.setDate(d.getDate() - 1);
  }
  return streak;
}

/* ---------- formatting ---------- */

export function fmtWeight(w: number | null): string {
  if (w == null) return "—";
  return Number.isInteger(w) ? String(w) : String(Math.round(w * 100) / 100);
}

export function fmtKg(v: number): string {
  if (v >= 1000) return (v / 1000).toFixed(1) + " t";
  return Math.round(v) + " kg";
}

export function fmtDate(iso: string, opts?: Intl.DateTimeFormatOptions): string {
  return new Date(iso + "T00:00:00").toLocaleDateString(undefined,
    opts ?? { weekday: "short", day: "numeric", month: "short" },
  );
}

export function todayISO(): string {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
