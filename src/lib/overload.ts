/**
 * Progressive-overload waves: what to aim for in a session of an exercise.
 *
 * A wave is six workouts: five working workouts that climb in reps, then a deload. The app does
 * not guess where in the wave you are — while logging you say which workout of the wave it is
 * (1-5, or 6 for the deload), and that number is saved with the workout. The server then numbers the
 * exercise's other workouts to match (`renumberWaves` in `netlify/lib/state.ts`), so marking one is enough.
 *
 *   workout 1     the one you set yourself. It anchors the wave: everything else is built from the
 *                 latest workout marked 1 before the day being logged, and from nothing else.
 *                 When there is an earlier wave, workout 1 gets a suggestion: that wave's workout 1
 *                 with every weight one step heavier and the same reps.
 *   workouts 2-5  the anchor's weights, with the reps climbing a little more each time (the ladder
 *                 below, which is the one of the hand-made tables). Never above MAX_REPS.
 *   workout 6     a deload: the same weight as the exercise's last deload when that was clearly
 *                 lighter than this wave's top weight (about 85 % of the
 *                 anchor's top weight when there has been none), for the anchor's first-set reps
 *                 plus three on the first two sets and plus one on the rest.
 *
 * The next wave starts when the next workout is marked 1; there are no primers or tests.
 *
 * Pure: no React, no storage — `tools/test-overload.cjs` runs it.
 */

import type { Exercise, Session, SetEntry } from "./types";

/** Workouts in a wave: five working ones and the deload. */
export const WAVE_WORKOUTS = 6;
/** The last workout of a wave, the deload. */
export const DELOAD_POSITION = WAVE_WORKOUTS;
/** No target ever asks for more reps than this. */
export const MAX_REPS = 12;
/** Deload weight when the exercise has never had one: this share of the wave's top weight. */
const DELOAD_FRACTION = 0.85;
/** A past deload's weight is only reused when it is at most this share of the wave's top weight. */
const DELOAD_REUSE_LIMIT = 0.9;
/** Deload reps against the anchor's first-set reps: the first two sets, then the others. */
const DELOAD_EXTRA_REPS = 3;
const DELOAD_BACKOFF_EXTRA_REPS = 1;

/**
 * Extra reps over the anchor's, per workout of the wave (rows are workouts 1-5) and per set
 * (columns are sets 1-4; further sets follow the last column). This is the wave-1 table:
 *
 *   1  7,6 | 6,6        2  7,7 | 6,6        3  8,7 | 7,6        4  8,8 | 7,7        5  8,8 | 8,7
 */
const CLIMB: readonly (readonly number[])[] = [
  [0, 0, 0, 0],
  [0, 1, 0, 0],
  [1, 1, 1, 0],
  [1, 2, 1, 1],
  [1, 2, 2, 1],
];

export type SessionKind = "opener" | "work" | "deload";

export interface TargetSet {
  reps: number;
  weight: number;
}

export interface OverloadPlan {
  /** The workout of the wave this plan is for, 1-6. */
  position: number;
  kind: SessionKind;
  /** One entry per working set, in order. Empty when there is nothing to build the targets from. */
  sets: TargetSet[];
  /** The day of the wave's workout 1 the targets were built from (null for workout 1 itself). */
  anchorDate: string | null;
  /** Short line for the log card, e.g. "workout 3 of 6". */
  label: string;
  /** Why this session looks the way it does, or what is missing. */
  note: string;
}

const EPS = 1e-9;

/** Rounds to a weight that can actually be loaded for this exercise. */
export function roundToStep(weight: number, step: number): number {
  const s = step > 0 ? step : 2.5;
  return Math.round(Math.round(weight / s) * s * 100) / 100;
}

export const weightStepOf = (ex: Pick<Exercise, "weight_step">): number =>
  ex.weight_step && ex.weight_step > 0 ? ex.weight_step : 2.5;

const capReps = (reps: number): number => Math.max(1, Math.min(MAX_REPS, Math.round(reps)));

/** A saved position, or undefined when the workout has none (or an impossible one). */
export function validPosition(p: unknown): number | undefined {
  return typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= WAVE_WORKOUTS ? p : undefined;
}

/** The exercise's completed working sets in a session, in order. */
function workingSets(session: Session, exerciseId: string): { reps: number; weight: number }[] {
  const item = session.items.find((i) => i.exercise_id === exerciseId);
  if (!item) return [];
  return item.sets
    .filter((s: SetEntry) => !s.warmup && s.reps != null && s.weight != null)
    .map((s: SetEntry) => ({ reps: s.reps as number, weight: s.weight as number }));
}

const positionOf = (session: Session, exerciseId: string): number | undefined =>
  validPosition(session.items.find((i) => i.exercise_id === exerciseId)?.wave_position);

/** The days before `date`, newest first. */
const before = (sessions: Session[], date: string): Session[] =>
  sessions.filter((s) => s.date < date).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

/** The newest earlier workout marked as `position` that has working sets logged. */
function latestAt(sessions: Session[], exerciseId: string, date: string, position: number) {
  for (const s of before(sessions, date)) {
    if (positionOf(s, exerciseId) !== position) continue;
    const sets = workingSets(s, exerciseId);
    if (sets.length) return { date: s.date, sets };
  }
  return null;
}

/**
 * Which workout of the wave the next one probably is: the number after the newest earlier workout
 * that was marked, 1 after a deload. Undefined when nothing was ever marked — then it is up to you.
 */
export function nextWavePosition(exerciseId: string, sessions: Session[], date: string): number | undefined {
  for (const s of before(sessions, date)) {
    const p = positionOf(s, exerciseId);
    if (p !== undefined) return (p % WAVE_WORKOUTS) + 1;
  }
  return undefined;
}

/** The targets of workouts 2-5: the anchor's weights, the reps climbing per the ladder. */
function buildWork(anchor: { reps: number; weight: number }[], position: number): TargetSet[] {
  const row = CLIMB[Math.min(Math.max(position, 1), 5) - 1];
  return anchor.map((s, i) => ({ reps: capReps(s.reps + row[Math.min(i, row.length - 1)]), weight: s.weight }));
}

/** The deload: one weight for every set, the anchor's first-set reps plus a few. */
function buildDeload(anchor: { reps: number; weight: number }[], weight: number): TargetSet[] {
  const base = anchor[0].reps;
  return anchor.map((_, i) => ({
    reps: capReps(base + (i < 2 ? DELOAD_EXTRA_REPS : DELOAD_BACKOFF_EXTRA_REPS)),
    weight,
  }));
}

/** Workout 1 of a new wave: the previous wave's workout 1, every weight one step heavier. */
function buildOpener(previous: { reps: number; weight: number }[], step: number): TargetSet[] {
  return previous.map((s) => ({ reps: capReps(s.reps), weight: roundToStep(s.weight + step, step) }));
}

const labelOf = (position: number): string =>
  position === DELOAD_POSITION ? `workout ${position} of ${WAVE_WORKOUTS} · deload` : `workout ${position} of ${WAVE_WORKOUTS}`;

/**
 * The plan for workout `position` of a wave, for the day `date`; null for a position that is not 1-6.
 *
 * Only days before `date` are read, so opening an older day shows what was planned for it. The plan
 * can come back with no sets (and a note saying why) when there is nothing to build it from yet.
 */
export function overloadPlan(exercise: Exercise, sessions: Session[], date: string, position: number): OverloadPlan | null {
  const pos = validPosition(position);
  if (pos === undefined) return null;
  const step = weightStepOf(exercise);
  const anchor = latestAt(sessions, exercise.id, date, 1);

  if (pos === 1) {
    return {
      position: 1,
      kind: "opener",
      sets: anchor ? buildOpener(anchor.sets, step) : [],
      anchorDate: null,
      label: labelOf(1),
      note: anchor
        ? "Start of a new wave: your last workout 1 with every weight one step up. The rest of the wave is built from what you log today."
        : "Start of a wave: you choose the numbers. The rest of the wave is built from what you log today.",
    };
  }

  if (!anchor)
    return {
      position: pos,
      kind: pos === DELOAD_POSITION ? "deload" : "work",
      sets: [],
      anchorDate: null,
      label: labelOf(pos),
      note: "No earlier workout 1 to build from — open the first workout of this wave and mark it as 1.",
    };

  if (pos === DELOAD_POSITION) {
    const top = Math.max(...anchor.sets.map((s) => s.weight));
    const last = latestAt(sessions, exercise.id, date, DELOAD_POSITION);
    const lastWeight = last ? Math.max(...last.sets.map((s) => s.weight)) : 0;
    // The weight of the last deload, unless it isn't clearly lighter than this wave's top weight
    // (a workout numbered 6 by mistake or by renumbering is not a deload).
    const reuse = lastWeight > 0 && lastWeight <= top * DELOAD_REUSE_LIMIT + EPS;
    const weight = reuse ? lastWeight : Math.max(step, roundToStep(top * DELOAD_FRACTION, step));
    return {
      position: pos,
      kind: "deload",
      sets: buildDeload(anchor.sets, weight),
      anchorDate: anchor.date,
      label: labelOf(pos),
      note: reuse
        ? "Lighter on purpose — recovery before the next wave. Same weight as your last deload."
        : "Lighter on purpose — recovery before the next wave. About 85 % of the wave's top weight.",
    };
  }

  return {
    position: pos,
    kind: "work",
    sets: buildWork(anchor.sets, pos),
    anchorDate: anchor.date,
    label: labelOf(pos),
    note: "Built from your workout 1 of this wave. Add the reps if they're there — the last rep should still look clean.",
  };
}

/** The plan's target for working set `n` (0-based), or null when the plan doesn't reach that far. */
export const planTarget = (plan: OverloadPlan | null, n: number): TargetSet | null => plan?.sets[n] ?? null;
