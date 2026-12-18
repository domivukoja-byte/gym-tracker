/**
 * Progressive-overload waves: what to aim for in the next session of an exercise.
 *
 * This automates the plan Dominik used to work out by hand (see the Bench tables): instead of
 * repeating last session's numbers, each exercise with `overload` switched on follows a wave.
 *
 *   sessions 1-5   the working sessions: the top sets stay at one weight while the reps climb
 *   session 6      a deload: clearly lighter, higher reps, to recover
 *   next wave      the top weight goes up one step, the reps restart lower
 *   every 3rd wave ends with a primer (a few easy triples) and a test (one heavy single-ish set)
 *                  instead of a plain deload, then the whole block repeats a step higher
 *
 * The shape within a session is the one from the tables: the first two working sets at the top
 * weight (the second trailing the first by a rep early in a wave), the rest one step lighter as
 * back-off volume. Everything is rounded to the exercise's own weight step (2 kg for dumbbells,
 * 2.5 kg otherwise), so the targets are always weights that can actually be loaded.
 *
 * Reading the past: the exercise's own sessions, newest first. A deload in the recent history
 * marks where the current wave began, so a wave continues across app restarts and the suggestions
 * never jump. Without one — a fresh exercise, or a history that was never waved — a new wave starts
 * from the best recent top set. Missed targets hold the wave back: if the top set came up short in
 * the last two sessions, the same row is suggested again rather than a heavier one.
 *
 * Pure: no React, no storage — `tools/test-overload.cjs` runs it over real history.
 */

import type { Exercise, Session, SetEntry } from "./types";

/** Working sessions before the deload that closes a wave. */
export const WAVE_SESSIONS = 5;
/** Sessions in a full wave, deload included — the 6 rows of the tables. */
export const WAVE_LENGTH = WAVE_SESSIONS + 1;
/** Waves per block; the last one ends with a primer and a test instead of a deload. */
export const WAVES_PER_BLOCK = 3;
/** How much of the top weight a deload uses (10×70 against a 85 kg top set ≈ 0.82). */
const DELOAD_FRACTION = 0.82;
/** Extra reps on a deload set, against the wave's opening target. */
const DELOAD_EXTRA_REPS = 3;
/** How many past sessions to read. Two blocks' worth is plenty to place the current wave. */
const HISTORY_READ = WAVE_LENGTH * WAVES_PER_BLOCK * 2;

export type SessionKind = "work" | "deload" | "primer" | "test";

export interface TargetSet {
  reps: number;
  weight: number;
}

export interface OverloadPlan {
  /** Which wave of the current block, from 1. */
  wave: number;
  /** Which session inside the wave, from 1 (WAVE_LENGTH is the deload / primer / test). */
  session: number;
  kind: SessionKind;
  /** The top weight this wave works at. */
  topWeight: number;
  /** One entry per working set, in order. */
  sets: TargetSet[];
  /** Short line for the log card, e.g. "wave 2 · session 3 of 6". */
  label: string;
  /** Why this session looks the way it does — shown under the label. */
  note: string;
  /** True when the wave was started fresh because the history had none. */
  fresh: boolean;
}

const EPS = 1e-9;

/** Rounds to a weight that can actually be loaded for this exercise. */
export function roundToStep(weight: number, step: number): number {
  const s = step > 0 ? step : 2.5;
  return Math.round(Math.round(weight / s) * s * 100) / 100;
}

export const weightStepOf = (ex: Pick<Exercise, "weight_step">): number =>
  ex.weight_step && ex.weight_step > 0 ? ex.weight_step : 2.5;

/** The exercise's completed working sets in a session, in order. */
function workingSets(session: Session, exerciseId: string): SetEntry[] {
  const item = session.items.find((i) => i.exercise_id === exerciseId);
  if (!item) return [];
  return item.sets.filter((s) => !s.warmup && s.reps != null && s.weight != null);
}

interface PastSession {
  date: string;
  sets: SetEntry[];
  /** The heaviest weight worked that day. */
  top: number;
  /** Reps of the first set at the top weight. */
  topReps: number;
  /** Total reps across the day's working sets — a deload has clearly more. */
  reps: number;
}

/** The exercise's past sessions (those with working sets), oldest first, most recent `HISTORY_READ`. */
function pastSessions(sessions: Session[], exerciseId: string, before: string): PastSession[] {
  const out: PastSession[] = [];
  for (const s of sessions) {
    if (s.date >= before) continue;
    const sets = workingSets(s, exerciseId);
    if (!sets.length) continue;
    const top = Math.max(...sets.map((x) => x.weight!));
    out.push({
      date: s.date,
      sets,
      top,
      topReps: sets.find((x) => x.weight! >= top - EPS)!.reps!,
      reps: sets.reduce((sum, x) => sum + x.reps!, 0),
    });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out.slice(-HISTORY_READ);
}

/**
 * A deload session: clearly lighter than the exercise's usual working weight and done for more
 * total reps. Both together, so a single light day (an injury, a missing plate) isn't mistaken
 * for one, and neither is a heavy low-rep test.
 */
function isDeload(session: PastSession, reference: number): boolean {
  return session.top <= reference * 0.92 + EPS && session.reps >= 24;
}

/** A test session: one or two heavy sets of ≤ 5 reps at or above the usual top weight. */
function isTest(session: PastSession, reference: number): boolean {
  return session.sets.length <= 2 && session.topReps <= 5 && session.top >= reference - EPS;
}

/** The weight the exercise has been working at lately: the most common top weight of recent sessions. */
function referenceWeight(history: PastSession[]): number {
  const recent = history.slice(-WAVE_LENGTH * 2);
  if (!recent.length) return 0;
  const counts = new Map<number, number>();
  for (const s of recent) counts.set(s.top, (counts.get(s.top) ?? 0) + 1);
  let best = recent[recent.length - 1].top;
  let bestCount = 0;
  for (const [weight, count] of [...counts].sort((a, b) => b[0] - a[0]))
    if (count > bestCount) {
      best = weight;
      bestCount = count;
    }
  return best;
}

/**
 * The rep band the exercise is actually trained in, from its recent working sessions. The low end
 * is the typical (middle) rep count rather than the worst single session, so one bad day doesn't
 * drag the targets down; the high end is the best it has managed.
 *
 * A wave opens at the low end and climbs towards the high end; when the weight goes up a step, the
 * reps drop back to the low end again. That is the pattern of the hand-made tables (82.5 kg at 7-8
 * reps → 85 kg at 6-7 → 87.5 kg at 6).
 */
function repBand(work: PastSession[]): { low: number; high: number } {
  const reps = work.map((s) => s.topReps).filter((r) => r >= 1).sort((a, b) => a - b);
  if (!reps.length) return { low: 5, high: 8 };
  const median = reps[Math.floor(reps.length / 2)];
  const low = Math.max(3, Math.min(15, median));
  return { low, high: Math.max(low, Math.min(15, reps[reps.length - 1])) };
}

/**
 * The rep ladder of a wave's top set: two sessions at the opening reps, then one more rep for the
 * rest of the wave — `R, R, R+1, R+1, R+1`, which is the shape of the tables (7,7,8,8,8).
 * It never asks for more reps than the exercise has already been trained for; above that the
 * weight goes up instead, at the end of the wave.
 */
function topReps(open: number, session: number, high: number): number {
  const ladder = open + (Math.min(Math.max(session, 1), WAVE_SESSIONS) <= 2 ? 0 : 1);
  return Math.max(1, Math.min(ladder, Math.max(open, high)));
}

/**
 * The targets for one session of a wave.
 *
 * Set 1 and 2 work at `top` (set 2 one rep behind in the first two sessions, level afterwards);
 * the remaining sets sit one step lower at a rep or two more, as back-off volume.
 */
function buildWork(top: number, step: number, open: number, session: number, count: number, high: number): TargetSet[] {
  const reps = topReps(open, session, high);
  const backoff = Math.max(step, roundToStep(top - step, step));
  const sets: TargetSet[] = [];
  for (let i = 0; i < count; i++) {
    if (i === 0) sets.push({ reps, weight: top });
    else if (i === 1) sets.push({ reps: Math.max(1, session <= 2 ? reps - 1 : reps), weight: top });
    else sets.push({ reps: reps + (i === count - 1 ? 0 : 1), weight: backoff });
  }
  return sets;
}

/**
 * The deload: around 82 % of the wave's top weight for a couple more reps than its best session —
 * 85 kg at 8 reps becomes 70 kg at 10, which is what the tables prescribe.
 */
function buildDeload(top: number, step: number, high: number, count: number): TargetSet[] {
  const weight = Math.max(step, roundToStep(top * DELOAD_FRACTION, step));
  const reps = Math.min(20, high + DELOAD_EXTRA_REPS);
  return Array.from({ length: count }, (_, i) => ({ reps: i < 2 ? reps : Math.max(1, reps - 2), weight }));
}

/** A few easy triples before the test: the working weight, then one step above it. */
function buildPrimer(top: number, step: number, count: number): TargetSet[] {
  const above = roundToStep(top + step, step);
  return Array.from({ length: Math.max(1, Math.min(3, count)) }, (_, i) => ({ reps: 3, weight: i < 2 ? top : above }));
}

/** The test itself: a single heavy set one step above the wave's top weight. */
function buildTest(top: number, step: number): TargetSet[] {
  return [{ reps: 5, weight: roundToStep(top + step, step) }];
}

function describe(kind: SessionKind, wave: number, session: number, fresh: boolean): { label: string; note: string } {
  const label =
    kind === "deload"
      ? `wave ${wave} · deload (session ${session} of ${WAVE_LENGTH})`
      : kind === "primer"
        ? `wave ${wave} · primer before the test`
        : kind === "test"
          ? `wave ${wave} · test session`
          : `wave ${wave} · session ${session} of ${WAVE_LENGTH}`;
  const note =
    kind === "deload"
      ? "Lighter on purpose — keep it easy, this is the recovery session before the next wave."
      : kind === "primer"
        ? "Easy triples to feel the weight. Stop well short of failure."
        : kind === "test"
          ? "Go for it. If it moves smoothly with reps to spare, add a set and push for more."
          : fresh
            ? "New wave started from your recent sets."
            : session <= 2
              ? "Start of the wave: the reps are modest on purpose, the weight goes up later."
              : "Add the reps if they're there — the last rep should still look clean.";
  return { label, note };
}

/**
 * What to aim for in the next session of `exercise`, or null when there is nothing to go on
 * (no history and no logged sets to start a wave from).
 *
 * `date` is the session being planned; only earlier sessions are read, so opening an older day
 * shows what was planned for that day rather than for today.
 */
export function overloadPlan(exercise: Exercise, sessions: Session[], date: string): OverloadPlan | null {
  const step = weightStepOf(exercise);
  const count = Math.max(1, exercise.working_sets);
  const history = pastSessions(sessions, exercise.id, date);
  if (!history.length) return null;

  const reference = referenceWeight(history);
  const deload = (s: PastSession) => isDeload(s, reference);
  const test = (s: PastSession) => isTest(s, reference);

  /*
   * How far into the block we are: every deload closes a wave, and a test closes the block.
   * Counting backwards from the end means a block that was interrupted simply starts again.
   */
  let deloadsSinceTest = 0;
  let lastDeload = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (test(history[i])) break;
    if (!deload(history[i])) continue;
    if (lastDeload < 0) lastDeload = i;
    deloadsSinceTest++;
  }
  const wave = Math.min(deloadsSinceTest + 1, WAVES_PER_BLOCK);
  const isLastWave = wave === WAVES_PER_BLOCK;

  /*
   * The rep band comes from the exercise's own normal working sessions: deloads and the
   * primer/test sessions are not how it is normally trained, so they stay out of it.
   */
  const normal = history.filter((s) => !deload(s) && !test(s));
  const band = repBand(normal.length ? normal : history);

  /*
   * The wave's top weight, and how many of its sessions are already done. A wave is the run of
   * sessions worked at one weight: counting back from the last session while the top weight has
   * not changed finds it without having to remember anything between sessions. After a deload the
   * weight goes up one step, which starts the next wave by itself.
   */
  const afterDeload = lastDeload >= 0 && lastDeload === history.length - 1;
  const recent = history.filter((s) => !deload(s) && !test(s));
  const lastWork = recent.length ? recent[recent.length - 1] : null;
  const fresh = lastDeload < 0;
  let top = roundToStep(
    Math.max(step, afterDeload || !lastWork ? reference + (fresh ? 0 : step) : lastWork.top),
    step,
  );

  const runAtTop: PastSession[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const s = history[i];
    if (deload(s) || test(s)) break; // the wave starts after the last deload / test
    if (s.top < top - EPS) break; // a lighter session: the wave at this weight had not started yet
    runAtTop.unshift(s);
  }

  /*
   * A skipped deload must not stall the plan: when a weight has been worked for a whole wave's
   * worth of sessions without one, and the last two reached the top of the rep band, the weight
   * goes up anyway and the reps start low again. Inside a wave the ordinary ladder applies.
   */
  const earnedStep =
    runAtTop.length >= WAVE_LENGTH &&
    runAtTop.slice(-2).every((s) => s.top >= top - EPS && s.topReps >= band.high);
  let inWave = runAtTop;
  if (earnedStep) {
    top = roundToStep(top + step, step);
    inWave = [];
  }

  /* Where this wave's reps open: the low end of the band, or what it has already reached at `top`. */
  const atTop = inWave.filter((s) => s.top >= top - EPS).map((s) => s.topReps);
  const open = Math.max(band.low, atTop.length ? Math.min(...atTop) : band.low);

  /*
   * Which session of the wave comes next. A deload that was skipped must not leave the plan stuck
   * on "deload" forever, so a long run at one weight simply wraps round into the next wave.
   */
  const position = inWave.length % WAVE_LENGTH;
  const nextSession = position + 1;
  /*
   * Two short sessions in a row: hold the wave where it is instead of asking for more. Each session
   * is judged against the target that applied when it was done, not against the current one.
   */
  const missed =
    inWave.length >= 2 &&
    inWave.slice(-2).every((s, i) => s.topReps < topReps(open, inWave.length - 1 + i, band.high));
  const session = Math.min(missed ? Math.max(1, nextSession - 1) : nextSession, WAVE_LENGTH);

  let kind: SessionKind = "work";
  if (session >= WAVE_LENGTH) kind = isLastWave ? "primer" : "deload";
  // The block's test follows its primer: the primer is the only session that is all triples.
  const lastInWave = inWave.length ? inWave[inWave.length - 1] : null;
  const lastWasPrimer =
    isLastWave && lastInWave != null && lastInWave.topReps <= 3 && lastInWave.sets.length <= 3 && lastInWave.top >= top - EPS;
  if (lastWasPrimer) kind = "test";

  const sets =
    kind === "deload"
      ? buildDeload(top, step, band.high, count)
      : kind === "primer"
        ? buildPrimer(top, step, count)
        : kind === "test"
          ? buildTest(top, step)
          : buildWork(top, step, open, session, count, band.high);

  return { wave, session, kind, topWeight: top, sets, fresh, ...describe(kind, wave, session, fresh) };
}

/** The plan's target for working set `n` (0-based), or null when the plan doesn't reach that far. */
export const planTarget = (plan: OverloadPlan | null, n: number): TargetSet | null => plan?.sets[n] ?? null;
