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

/**
 * Only the sessions that set a new best: each point is higher than every earlier one (and so higher
 * than the point before it). The first session with a usable set always counts. Ties don't count.
 */
export function e1rmRecords<T extends { e1rm: number }>(points: T[]): T[] {
  const out: T[] = [];
  let best = -Infinity;
  for (const p of points) {
    if (p.e1rm > best + 1e-9) {
      out.push(p);
      best = p.e1rm;
    }
  }
  return out;
}

/**
 * The exercise the dashboard's e1RM chart shows: the one picked (when it still exists), else Bench,
 * else the exercise with the most logged sessions.
 */
export function pickChartExercise<E extends { id: string; name: string }>(exercises: E[], sessions: Session[], chosenId: string | null): E | null {
  if (!exercises.length) return null;
  const chosen = chosenId ? exercises.find((e) => e.id === chosenId) : undefined;
  if (chosen) return chosen;
  const bench = exercises.find((e) => e.id === "bench") ?? exercises.find((e) => /^bench( press)?$/i.test(e.name.trim()));
  if (bench) return bench;
  const counts = new Map<string, number>();
  for (const s of sessions) for (const i of s.items) counts.set(i.exercise_id, (counts.get(i.exercise_id) ?? 0) + 1);
  return [...exercises].sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))[0];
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
  const fromStr = addDays(endDate, -(days - 1));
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
  // allow the streak to stand if today isn't logged yet but yesterday was
  let key = days.has(today) ? today : addDays(today, -1);
  while (days.has(key)) {
    streak++;
    key = addDays(key, -1);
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

/** Always English (day before month), whatever language the phone or browser is set to. */
const DATE_LOCALE = "en-GB";

export function fmtDate(iso: string, opts?: Intl.DateTimeFormatOptions): string {
  return new Date(iso + "T00:00:00").toLocaleDateString(
    DATE_LOCALE,
    opts ?? { weekday: "short", day: "numeric", month: "short" },
  );
}

export function todayISO(): string {
  return isoOf(new Date());
}

/**
 * YYYY-MM-DD of a Date's calendar day in the device's own timezone. (`toISOString()` is UTC: in
 * UTC+1/+2 it turns local midnight into the day before, which shifted dates by one.)
 */
export function isoOf(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** The date `delta` days after (or before) `iso`. */
export function addDays(iso: string, delta: number): string {
  const d = new Date(iso + "T12:00:00"); // noon: safe across daylight-saving changes
  d.setDate(d.getDate() + delta);
  return isoOf(d);
}

/** How strongly a trained day is drawn on the calendar: 0.3 for a light day up to 0.95 for a heavy one. */
export function heatLevel(volume: number): number {
  if (volume < 2500) return 0.3;
  if (volume < 5000) return 0.5;
  if (volume < 7500) return 0.7;
  return 0.95;
}

export interface CalendarDay {
  date: string;
  /** Total lifted volume that day (0 = rest day). */
  volume: number;
  /** The kind(s) of training that day, by majority of exercises; ties show all tied groups (empty on a rest day). */
  groups: MuscleGroup[];
}

const GROUP_ORDER: MuscleGroup[] = ["PUSH", "PULL", "LEGS"];

/** How many exercises of each muscle group the session has working sets for. */
export function groupCounts(session: Session | undefined, groupOf: Map<string, MuscleGroup>): Record<MuscleGroup, number> {
  const counts: Record<MuscleGroup, number> = { PUSH: 0, PULL: 0, LEGS: 0 };
  for (const item of session?.items ?? []) {
    const group = groupOf.get(item.exercise_id);
    if (group && item.sets.some((s) => !s.warmup && s.reps != null && s.weight != null)) counts[group] += 1;
  }
  return counts;
}

/**
 * What kind of day it was: the muscle group with the most exercises. When two or three groups tie
 * for the most, all the tied ones are returned. Always in Push, Pull, Legs order; empty if nothing
 * is known.
 */
export function majorityGroups(counts: Record<MuscleGroup, number>): MuscleGroup[] {
  const most = Math.max(...GROUP_ORDER.map((g) => counts[g]));
  return most > 0 ? GROUP_ORDER.filter((g) => counts[g] === most) : [];
}

/** The calendar's kind of day (see `majorityGroups`). */
export function calendarGroups(session: Session | undefined, groupOf: Map<string, MuscleGroup>): MuscleGroup[] {
  return majorityGroups(groupCounts(session, groupOf));
}

/**
 * The History labels: the majority group(s) as for the calendar, plus Legs whenever any leg exercise
 * was done — legs are usually trained alongside something else, so this shows every leg day.
 */
export function historyGroups(session: Session | undefined, groupOf: Map<string, MuscleGroup>): MuscleGroup[] {
  const counts = groupCounts(session, groupOf);
  const labels = new Set(majorityGroups(counts));
  if (counts.LEGS > 0) labels.add("LEGS");
  return GROUP_ORDER.filter((g) => labels.has(g));
}

/**
 * The last 12 weeks as columns, each Monday..Sunday, ending with the current week; future days are
 * null. Each day says what kind of training it was (`exercises` maps exercises to groups).
 */
export function trainingCalendar(
  sessions: Session[],
  today: string,
  exercises: Pick<Exercise, "id" | "group">[] = [],
): (CalendarDay | null)[][] {
  const byDate = new Map(sessions.map((s) => [s.date, s]));
  const groupOf = new Map(exercises.map((e) => [e.id, e.group]));
  const monday = new Date(today + "T12:00:00");
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7)); // back to Monday (getDay: Sun=0)
  const firstMonday = isoOf(monday);
  const weeks: (CalendarDay | null)[][] = [];
  for (let w = 0; w < 12; w++) {
    const week: (CalendarDay | null)[] = [];
    for (let d = 0; d < 7; d++) {
      const iso = addDays(firstMonday, (w - 11) * 7 + d);
      const session = byDate.get(iso);
      week.push(iso > today ? null : { date: iso, volume: session ? totalVolume(session) : 0, groups: calendarGroups(session, groupOf) });
    }
    weeks.push(week);
  }
  return weeks;
}

/**
 * Last time's values for row `j`, matched by kind: the n-th warm-up row gets the
 * n-th warm-up of last time, the n-th working row the n-th working set (extra
 * working rows reuse the last one). Matching by position instead would hand a
 * warm-up's numbers to a working set whenever the warm-up counts differ.
 */
export function ghostFor(last: SetEntry[] | undefined, rows: SetEntry[], j: number): SetEntry | undefined {
  if (!last || !rows[j]) return undefined;
  const warm = rows[j].warmup;
  const nth = rows.slice(0, j).filter((r) => r.warmup === warm).length;
  const pool = last.filter((g) => g.warmup === warm && g.reps != null && g.weight != null);
  return pool[nth] ?? (warm ? undefined : pool[pool.length - 1]);
}

