/**
 * Data model and mutations for the Netlify port.
 *
 * One JSON document per account holds that account's whole dataset, so every
 * function here takes the signed-in username and never trusts the caller to
 * name someone else's data. Validation, clamping and conflict rules are the API
 * contract the SPA was written against, so they stay explicit here rather than
 * being delegated to a database.
 */

import seedJson from "../../data/seed.json";
import { ownerUsername } from "./accounts";
import { readDoc, writeDoc } from "./store";

export type MuscleGroup = "PUSH" | "PULL" | "LEGS";
export type FormulaKey = "brzycki" | "epley" | "mayhew075" | "exponential055";

export interface Exercise {
  id: string;
  name: string;
  group: MuscleGroup;
  formula: FormulaKey;
  warmup_slots: number;
  working_sets: number;
  order_index: number;
  /** How much the weight steps up or down in the log: 2 kg for dumbbells, 2.5 kg otherwise. */
  weight_step?: number;
  /** Suggest reps × kg from a progressive-overload wave instead of repeating the last session. */
  overload?: boolean;
}

export interface TemplateItem {
  exercise_id: string;
  target_sets: number;
}

export interface Template {
  id: string;
  name: string;
  items: TemplateItem[];
}

export interface SetEntry {
  warmup: boolean;
  reps: number | null;
  weight: number | null;
}

export interface SessionItem {
  exercise_id: string;
  sets: SetEntry[];
  /** Which workout of its overload wave this was, 1-6 (6 is the deload). Absent when never set. */
  wave_position?: number;
}

export interface Session {
  date: string;
  template_id: string | null;
  notes: string | null;
  items: SessionItem[];
}

/**
 * One day of food and body data. Every field is optional and absent when unknown: calories and
 * macros (typed in or imported from Cronometer), the day's weigh-in, and the calories burned by
 * exercise (imported only; it raises that day's calorie goal and is never listed in the app).
 */
export interface NutritionDay {
  date: string;
  kcal?: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  /** Body weight in kg. */
  weight?: number;
  burned?: number;
}

export type ActivityLevel = "none" | "sedentary" | "light" | "moderate" | "very" | "custom";

/** The nutrition goals and what the calorie goal is worked out from (see `src/lib/nutrition.ts`). One per account. */
export interface NutritionSettings {
  /** Always "goals": the sync keeps its list items by id. */
  id: "goals";
  sex: "male" | "female";
  age: number | null;
  height_cm: number | null;
  /** Baseline activity as a share of BMR (Cronometer's levels), or `activity_custom_kcal` for "custom". */
  activity: ActivityLevel;
  activity_custom_kcal: number | null;
  /** "tdee": the goal follows BMR and activity (plus `adjustment_kcal`); "fixed": `fixed_kcal`. */
  goal_mode: "tdee" | "fixed";
  adjustment_kcal: number;
  fixed_kcal: number | null;
  /** Add the day's exercise calories to that day's calorie goal. */
  add_exercise: boolean;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
}

export interface AppState {
  seeded: boolean;
  exercises: Exercise[];
  templates: Template[];
  sessions: Session[];
  /** Food and weight by date; absent in accounts that never used the nutrition page. */
  nutrition?: NutritionDay[];
  /** A list of at most one item (the sync merges lists by id). */
  nutrition_settings?: NutritionSettings[];
  /** When each item last changed. Stored beside the data, never sent to the app (see ChangeTimes). */
  changed?: ChangeTimes;
}

/**
 * When each workout (by date), exercise and day plan (by id) last changed, as ISO times. The
 * phone ⇄ site sync uses them: when the same item was edited in both places, the newer edit wins.
 * Deleting an item drops its time; items from before this was added simply have none.
 */
export interface ChangeTimes {
  sessions?: Record<string, string>;
  exercises?: Record<string, string>;
  templates?: Record<string, string>;
  nutrition?: Record<string, string>;
  nutrition_settings?: Record<string, string>;
}

/** Records that an item was just changed. */
export function touch(state: AppState, kind: keyof ChangeTimes, key: string): void {
  const changed = (state.changed ??= {});
  (changed[kind] ??= {})[key] = new Date().toISOString();
}

/** Forgets the change time of a deleted item. */
export function forget(state: AppState, kind: keyof ChangeTimes, key: string): void {
  const times = state.changed?.[kind];
  if (times) delete times[key];
}

/** Workouts in an overload wave: five working ones and the deload (see `src/lib/overload.ts`). */
export const WAVE_WORKOUTS = 6;

/** One workout whose wave number was changed by renumbering the exercise's history. */
export interface WaveChange {
  date: string;
  exercise_id: string;
  wave_position: number;
}

/** A workout of an exercise: the day has at least one completed working set of it. */
const hasWorkingSets = (item: SessionItem): boolean => item.sets.some((s) => !s.warmup && s.reps != null && s.weight != null);

/** The number `steps` workouts after (or, negative, before) workout `from` of the wave, counting round the six. */
const wavePositionAt = (from: number, steps: number): number => ((((from - 1 + steps) % WAVE_WORKOUTS) + WAVE_WORKOUTS) % WAVE_WORKOUTS) + 1;

/**
 * Numbers every other workout of the exercise to match the one just marked: the workouts before it
 * count down from it (3, 2, 1, then the deload of the wave before, 5, 4 …) and the ones after it count
 * up (5, 6, then 1 of the next wave …). Only days that have working sets of the exercise are workouts;
 * the marked day itself is left alone. Returns what changed, and notes the change for the sync.
 */
function renumberWaves(state: AppState, exerciseId: string, date: string, position: number): WaveChange[] {
  const workouts = state.sessions
    .filter((s) => s.date !== date && s.items.some((i) => i.exercise_id === exerciseId && hasWorkingSets(i)))
    .sort((a, b) => a.date.localeCompare(b.date));
  const earlier = workouts.filter((s) => s.date < date).reverse(); // nearest first
  const later = workouts.filter((s) => s.date > date);
  const changes: WaveChange[] = [];
  const set = (session: Session, wave_position: number) => {
    const item = session.items.find((i) => i.exercise_id === exerciseId)!;
    if (item.wave_position === wave_position) return;
    item.wave_position = wave_position;
    touch(state, "sessions", session.date);
    changes.push({ date: session.date, exercise_id: exerciseId, wave_position });
  };
  earlier.forEach((s, k) => set(s, wavePositionAt(position, -(k + 1))));
  later.forEach((s, k) => set(s, wavePositionAt(position, k + 1)));
  return changes;
}

/** A workout's number in its wave: a whole number 1-6, otherwise nothing. */
export function readWavePosition(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= WAVE_WORKOUTS ? raw : undefined;
}

/** Items are built by this module in a fixed key order, so their JSON compares content exactly. */
const sameItem = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = (status: number, error: string): Result<never> => ({ ok: false, status, error });

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const GROUPS = new Set(["PUSH", "PULL", "LEGS"]);
const FORMULAS = new Set(["brzycki", "epley", "mayhew075", "exponential055"]);

export const slugOk = (s: string) => SLUG.test(s);

/** `YYYY-MM-DD` that is also a real calendar day (rejects 2026-13-45). */
export function dateOk(s: string): boolean {
  if (!DATE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampNum(v: unknown, max: number): number | null {
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(max, n));
}

function clampReps(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(999, Math.round(n)));
}

function slugify(name: string, fallback: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || fallback
  );
}

/* ---------------- seed ---------------- */

interface SeedFile {
  exercises: {
    id: string;
    name: string;
    group: string;
    formula: string;
    warmup_slots: number;
    working_sets: number;
    order: number;
  }[];
  templates: { id: string; name: string; items: { exercise_id: string; target_sets: number }[] }[];
  sessions: {
    date: string;
    items: { exercise_id: string; sets: { warmup: boolean; reps: number | null; weight: number | null }[] }[];
  }[];
}

const seed = seedJson as unknown as SeedFile;

/* ---------------- per-exercise defaults ---------------- */

/** The usual plate/stack jump. Dumbbells come in 2 kg steps here, everything else 2.5. */
export const DEFAULT_WEIGHT_STEP = 2.5;
const DUMBBELL_WEIGHT_STEP = 2;

const normal = (s: string): string => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Dumbbell exercises, which the workbook logs in 2 kg steps, by name/id or the spelling in use. */
const DUMBBELL = /dumb?bells?|\(db\)|\bdb\b/i;
const DUMBBELL_NAMES = new Set(
  ["lat raises", "incline curls", "incline dumbell curls", "lat raises dumbells", "rotating curls db"].map(normal),
);

/** Exercises the workbook plans in waves (see `src/lib/overload.ts`), under either spelling. */
const OVERLOAD_NAMES = new Set(
  [
    "bench",
    "squat",
    "rotating biceps curls dumbells",
    "rotating curls db",
    "preacher curls",
    "tricep pushdowns",
    "triceps pulldowns ropes",
    "incline dumbells",
    "overhead press db",
  ].map(normal),
);

const known = (set: Set<string>, id: string, name: string): boolean => set.has(normal(id)) || set.has(normal(name));

/** 2 kg for a dumbbell exercise, 2.5 otherwise. */
export function defaultWeightStep(id: string, name: string): number {
  return DUMBBELL.test(name) || DUMBBELL.test(id) || known(DUMBBELL_NAMES, id, name)
    ? DUMBBELL_WEIGHT_STEP
    : DEFAULT_WEIGHT_STEP;
}

/** Whether wave suggestions start switched on for this exercise. */
export const defaultOverload = (id: string, name: string): boolean => known(OVERLOAD_NAMES, id, name);

/** A weight step the log can actually use: 0.5–25 kg (1.25 kg plates included), to two decimals. */
const clampStep = (v: unknown, fallback: number): number => {
  const n = Math.round(Number(v) * 100) / 100;
  return Number.isFinite(n) && n >= 0.5 && n <= 25 ? n : fallback;
};

/**
 * What an account starts with: the exercise catalogue and day plans the
 * workbook defines. The logged history goes only to the owner — the first
 * account in `APP_USERS` — because those sessions are one person's training,
 * not a default for everyone else.
 */
function fromSeed(withHistory: boolean): AppState {
  return {
    seeded: true,
    exercises: seed.exercises.map((e) => ({
      id: e.id,
      name: e.name,
      group: e.group as MuscleGroup,
      formula: e.formula as FormulaKey,
      warmup_slots: e.warmup_slots,
      working_sets: e.working_sets,
      order_index: e.order,
      weight_step: defaultWeightStep(e.id, e.name),
      overload: defaultOverload(e.id, e.name),
    })),
    templates: seed.templates.map((t) => ({
      id: t.id,
      name: t.name,
      items: t.items.map((i) => ({ exercise_id: i.exercise_id, target_sets: i.target_sets })),
    })),
    sessions: withHistory
      ? seed.sessions.map((s) => ({
          date: s.date,
          template_id: null,
          notes: null,
          items: s.items.map((i) => ({
            exercise_id: i.exercise_id,
            sets: i.sets.map((x) => ({ warmup: !!x.warmup, reps: x.reps, weight: x.weight })),
          })),
        }))
      : [],
  };
}

/** Each account owns one document — its name is part of the key, never a client input. */
export const stateKey = (user: string): string => `state:${user}`;

/**
 * Seeds the account's document on first use, then returns whatever is stored.
 * An existing document is never replaced: if it can't be read, `readDoc` throws
 * and the request fails, rather than starting over from the built-in data.
 */
export async function loadState(user: string): Promise<AppState> {
  const key = stateKey(user);
  const doc = await readDoc<AppState>(key);
  if (doc) {
    if (!Array.isArray(doc.sessions) || !Array.isArray(doc.exercises) || !Array.isArray(doc.templates))
      throw new Error(`${key} is not a valid workout document; refusing to overwrite it`);
    // The day plans are "Push day", "Pull day" and (formerly just) "Legs": make them match.
    let renamed = false;
    for (const t of doc.templates)
      if (t.id === "legs-day" && t.name === "Legs") {
        t.name = "Legs day";
        renamed = true;
      }
    // Exercises from before weight steps / wave suggestions existed: fill in the sensible default
    // once, so dumbbells step by 2 kg and the usual exercises get wave targets without any setup.
    for (const e of doc.exercises) {
      if (e.weight_step === undefined) {
        e.weight_step = defaultWeightStep(e.id, e.name);
        renamed = true;
      }
      if (e.overload === undefined) {
        e.overload = defaultOverload(e.id, e.name);
        renamed = true;
      }
    }
    if (renamed) await writeDoc(key, doc);
    return doc;
  }
  const fresh = fromSeed(user === (await ownerUsername()));
  await writeDoc(key, fresh);
  return fresh;
}

/* ---------------- sessions ---------------- */

interface SessionPayload {
  template_id?: string | null;
  notes?: string | null;
  items: {
    exercise_id: string;
    wave_position?: unknown;
    sets: { warmup: boolean; reps: number | null; weight: number | null }[];
  }[];
}

export async function saveSession(user: string, date: string, body: unknown): Promise<Result<{ waves: WaveChange[] } | null>> {
  if (!dateOk(date)) return fail(400, "Bad date");
  const p = body as SessionPayload | null;
  if (!p || !Array.isArray(p.items) || p.items.length > 100) return fail(400, "Bad payload");

  const state = await loadState(user);
  const known = new Set(state.exercises.map((e) => e.id));

  const items: SessionItem[] = [];
  for (const item of p.items) {
    if (!item || typeof item.exercise_id !== "string") continue;
    if (!known.has(item.exercise_id) || !Array.isArray(item.sets)) continue;
    const position = readWavePosition(item.wave_position);
    items.push({
      exercise_id: item.exercise_id,
      sets: item.sets.map((s) => ({
        warmup: !!s?.warmup,
        reps: clampReps(s?.reps),
        weight: clampNum(s?.weight, 2000),
      })),
      ...(position !== undefined ? { wave_position: position } : {}),
    });
  }

  // Same rule as the Worker: an empty payload clears the day.
  const previous = state.sessions.find((s) => s.date === date);
  state.sessions = state.sessions.filter((s) => s.date !== date);
  let next: Session | undefined;
  if (items.length > 0) {
    next = {
      date,
      template_id: typeof p.template_id === "string" ? p.template_id : null,
      notes: typeof p.notes === "string" ? p.notes : null,
      items,
    };
    state.sessions.push(next);
    state.sessions.sort((a, b) => a.date.localeCompare(b.date));
  }
  // An autosave that changed nothing keeps the day's change time.
  if (!sameItem(previous, next)) {
    if (next) touch(state, "sessions", date);
    else forget(state, "sessions", date);
  }

  /*
   * Marking a workout as number N of its wave numbers the exercise's other workouts around it, in
   * both directions, so a number set (or changed) here is all it takes. Only a number that is new or
   * different from what the day had triggers it: saving the same day again, or editing its sets,
   * leaves the rest of the history alone.
   */
  const waves: WaveChange[] = [];
  for (const item of next?.items ?? []) {
    if (item.wave_position === undefined) continue;
    const had = previous?.items.find((i) => i.exercise_id === item.exercise_id)?.wave_position;
    if (had !== item.wave_position) waves.push(...renumberWaves(state, item.exercise_id, date, item.wave_position));
  }

  await writeDoc(stateKey(user), state);
  return ok(waves.length ? { waves } : null);
}

export async function deleteSession(user: string, date: string): Promise<Result<null>> {
  if (!dateOk(date)) return fail(400, "Bad date");
  const state = await loadState(user);
  state.sessions = state.sessions.filter((s) => s.date !== date);
  forget(state, "sessions", date);
  await writeDoc(stateKey(user), state);
  return ok(null);
}

/* ---------------- exercises ---------------- */

export async function createExercise(user: string, body: unknown): Promise<Result<{ id: string }>> {
  const b = body as {
    name?: unknown;
    muscle_group?: unknown;
    formula?: unknown;
    warmup_slots?: unknown;
    working_sets?: unknown;
    weight_step?: unknown;
    overload?: unknown;
  } | null;
  if (!b || typeof b.name !== "string" || !b.name.trim()) return fail(400, "Name required");

  const state = await loadState(user);
  const base = slugify(b.name, "exercise");
  const taken = new Set(state.exercises.map((e) => e.id));
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  if (!slugOk(id)) return fail(400, "Bad id");

  const name = b.name.trim().slice(0, 80);
  const maxOrder = state.exercises.reduce((m, e) => Math.max(m, e.order_index), -1);
  state.exercises.push({
    id,
    name,
    group: (GROUPS.has(String(b.muscle_group)) ? b.muscle_group : "PUSH") as MuscleGroup,
    formula: (FORMULAS.has(String(b.formula)) ? b.formula : "brzycki") as FormulaKey,
    warmup_slots: clampInt(b.warmup_slots, 0, 6, 1),
    working_sets: clampInt(b.working_sets, 1, 12, 4),
    order_index: maxOrder + 1,
    weight_step: clampStep(b.weight_step, defaultWeightStep(id, name)),
    overload: b.overload === undefined ? defaultOverload(id, name) : !!b.overload,
  });
  touch(state, "exercises", id);

  await writeDoc(stateKey(user), state);
  return ok({ id });
}

export async function updateExercise(user: string, id: string, body: unknown): Promise<Result<null>> {
  if (!slugOk(id)) return fail(400, "Bad id");
  const b = body as Record<string, unknown> | null;
  if (!b) return fail(400, "Bad payload");

  const state = await loadState(user);
  const cur = state.exercises.find((e) => e.id === id);
  if (!cur) return fail(404, "Not found");
  const before = { ...cur };

  if (typeof b.name === "string" && b.name.trim()) cur.name = b.name.trim().slice(0, 80);
  if (GROUPS.has(String(b.muscle_group))) cur.group = b.muscle_group as MuscleGroup;
  if (FORMULAS.has(String(b.formula))) cur.formula = b.formula as FormulaKey;
  cur.warmup_slots = clampInt(b.warmup_slots, 0, 6, cur.warmup_slots);
  cur.working_sets = clampInt(b.working_sets, 1, 12, cur.working_sets);
  if (b.weight_step !== undefined)
    cur.weight_step = clampStep(b.weight_step, cur.weight_step ?? defaultWeightStep(cur.id, cur.name));
  if (b.overload !== undefined) cur.overload = !!b.overload;
  if (!sameItem(before, cur)) touch(state, "exercises", id);

  await writeDoc(stateKey(user), state);
  return ok(null);
}

export async function deleteExercise(user: string, id: string): Promise<Result<null>> {
  if (!slugOk(id)) return fail(400, "Bad id");
  const state = await loadState(user);
  const used = state.sessions.some((s) => s.items.some((i) => i.exercise_id === id));
  if (used) return fail(409, "Exercise has logged history; it cannot be deleted.");

  state.exercises = state.exercises.filter((e) => e.id !== id);
  forget(state, "exercises", id);
  state.templates = state.templates.map((t) => {
    const items = t.items.filter((i) => i.exercise_id !== id);
    if (items.length === t.items.length) return t;
    touch(state, "templates", t.id);
    return { ...t, items };
  });

  await writeDoc(stateKey(user), state);
  return ok(null);
}

/* ---------------- templates ---------------- */

function readTemplateItems(raw: unknown): TemplateItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 50)
    .filter((it): it is { exercise_id: string; target_sets?: number } => !!it && typeof it.exercise_id === "string")
    .map((it) => ({ exercise_id: it.exercise_id, target_sets: clampInt(it.target_sets, 1, 12, 4) }));
}

export async function createTemplate(user: string, body: unknown): Promise<Result<{ id: string }>> {
  const b = body as { name?: unknown; items?: unknown } | null;
  if (!b || typeof b.name !== "string" || !b.name.trim()) return fail(400, "Name required");

  const state = await loadState(user);
  const base = slugify(b.name, "template");
  const taken = new Set(state.templates.map((t) => t.id));
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;

  state.templates.push({
    id,
    name: b.name.trim().slice(0, 60),
    items: readTemplateItems(b.items),
  });
  touch(state, "templates", id);

  await writeDoc(stateKey(user), state);
  return ok({ id });
}

export async function updateTemplate(user: string, id: string, body: unknown): Promise<Result<null>> {
  if (!slugOk(id)) return fail(400, "Bad id");
  const b = body as { name?: unknown; items?: unknown } | null;
  if (!b) return fail(400, "Bad payload");

  const state = await loadState(user);
  const cur = state.templates.find((t) => t.id === id);
  if (!cur) return fail(404, "Not found");
  const before = { ...cur };

  if (typeof b.name === "string" && b.name.trim()) cur.name = b.name.trim().slice(0, 60);
  if (Array.isArray(b.items)) cur.items = readTemplateItems(b.items);
  if (!sameItem(before, cur)) touch(state, "templates", id);

  await writeDoc(stateKey(user), state);
  return ok(null);
}

export async function deleteTemplate(user: string, id: string): Promise<Result<null>> {
  if (!slugOk(id)) return fail(400, "Bad id");
  const state = await loadState(user);
  state.templates = state.templates.filter((t) => t.id !== id);
  forget(state, "templates", id);
  await writeDoc(stateKey(user), state);
  return ok(null);
}

/* ---------------- workbook import ---------------- */

/**
 * Merge a parsed workbook (see `src/lib/workbook.ts`) into the stored data.
 *
 * The rules are deliberately conservative — an import must never quietly
 * destroy something the user typed into the app:
 *
 * - sessions: the dates present in the file are replaced by the file's
 *   version; dates the file does not mention are left alone. Notes and the
 *   chosen day plan are carried over, since a spreadsheet has no such fields.
 * - exercises: matched by id, then by name; only genuinely new ones are added
 *   and an existing exercise is never modified.
 * - day plans: only added when that plan id is not already present, so a
 *   customised Push/Pull/Legs plan always wins over the inferred one.
 *
 * `dryRun` computes the same summary without writing anything.
 */

export interface ImportSummary {
  applied: boolean;
  sessionsAdded: string[];
  sessionsUpdated: string[];
  sessionsIgnored: number;
  exercisesAdded: string[];
  exercisesMatched: string[];
  templatesAdded: string[];
  templatesSkipped: string[];
}

const MAX_IMPORT_SESSIONS = 2000;
const MAX_IMPORT_EXERCISES = 500;

function readImportedExercises(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const out: { id: string; name: string; group: MuscleGroup; formula: FormulaKey; warmup_slots: number; working_sets: number }[] = [];
  for (const row of raw.slice(0, MAX_IMPORT_EXERCISES)) {
    const e = row as Record<string, unknown> | null;
    if (!e || typeof e.name !== "string" || !e.name.trim()) continue;
    if (typeof e.id !== "string" || !slugOk(e.id)) continue;
    out.push({
      id: e.id,
      name: e.name.trim().slice(0, 80),
      group: (GROUPS.has(String(e.group)) ? e.group : "PUSH") as MuscleGroup,
      formula: (FORMULAS.has(String(e.formula)) ? e.formula : "brzycki") as FormulaKey,
      warmup_slots: clampInt(e.warmup_slots, 0, 6, 1),
      working_sets: clampInt(e.working_sets, 1, 12, 4),
    });
  }
  return out;
}

function readImportedTemplates(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const out: { id: string; name: string; items: TemplateItem[] }[] = [];
  for (const row of raw.slice(0, 50)) {
    const t = row as { id?: unknown; name?: unknown; items?: unknown } | null;
    if (!t || typeof t.id !== "string" || !slugOk(t.id)) continue;
    if (typeof t.name !== "string" || !t.name.trim()) continue;
    out.push({ id: t.id, name: t.name.trim().slice(0, 60), items: readTemplateItems(t.items) });
  }
  return out;
}

function readImportedSessions(raw: unknown) {
  const out: { date: string; items: SessionItem[] }[] = [];
  if (!Array.isArray(raw)) return out;
  for (const row of raw.slice(0, MAX_IMPORT_SESSIONS)) {
    const s = row as { date?: unknown; items?: unknown } | null;
    if (!s || typeof s.date !== "string" || !dateOk(s.date) || !Array.isArray(s.items)) continue;
    const items: SessionItem[] = [];
    for (const rawItem of s.items.slice(0, 100)) {
      const item = rawItem as { exercise_id?: unknown; sets?: unknown; wave_position?: unknown } | null;
      if (!item || typeof item.exercise_id !== "string" || !Array.isArray(item.sets)) continue;
      const position = readWavePosition(item.wave_position);
      const sets: SetEntry[] = [];
      for (const rawSet of item.sets.slice(0, 50)) {
        const set = rawSet as { warmup?: unknown; reps?: unknown; weight?: unknown } | null;
        if (!set) continue;
        sets.push({
          warmup: !!set.warmup,
          reps: clampReps(set.reps),
          weight: clampNum(set.weight, 2000),
        });
      }
      if (sets.some((x) => x.reps != null || x.weight != null))
        items.push({ exercise_id: item.exercise_id, sets, ...(position !== undefined ? { wave_position: position } : {}) });
    }
    out.push({ date: s.date, items });
  }
  // A file can list a date twice; the last one wins.
  const byDate = new Map(out.map((s) => [s.date, s]));
  return [...byDate.values()];
}

export async function importWorkbook(user: string, body: unknown, dryRun: boolean): Promise<Result<ImportSummary>> {
  const payload = body as { exercises?: unknown; templates?: unknown; sessions?: unknown } | null;
  if (!payload || typeof payload !== "object") return fail(400, "Bad payload");
  if (!Array.isArray(payload.sessions)) return fail(400, "Nothing to import");
  if (payload.sessions.length > MAX_IMPORT_SESSIONS) return fail(400, "Too many sessions in one import");

  const state = await loadState(user);
  const stateSessions = state.sessions;
  const exercisesBefore = new Set(state.exercises.map((e) => e.id));
  const templatesBefore = new Set(state.templates.map((t) => t.id));
  const byId = new Map(state.exercises.map((e) => [e.id, e]));
  const byName = new Map(state.exercises.map((e) => [e.name.trim().toLowerCase(), e]));
  const idMap = new Map<string, string>();
  const exercisesAdded: string[] = [];
  const exercisesMatched: string[] = [];
  let order = state.exercises.reduce((max, e) => Math.max(max, e.order_index), -1);

  /* 1. Exercises. Match by id, then by name; create only what is missing. */
  for (const incoming of readImportedExercises(payload.exercises)) {
    const existing = byId.get(incoming.id) ?? byName.get(incoming.name.toLowerCase());
    if (existing) {
      idMap.set(incoming.id, existing.id);
      exercisesMatched.push(existing.name);
      continue;
    }
    let id = incoming.id;
    for (let i = 2; byId.has(id); i++) id = `${incoming.id}-${i}`;
    if (!slugOk(id)) continue;
    const exercise: Exercise = {
      id,
      name: incoming.name,
      group: incoming.group,
      formula: incoming.formula,
      warmup_slots: incoming.warmup_slots,
      working_sets: incoming.working_sets,
      order_index: ++order,
      weight_step: defaultWeightStep(id, incoming.name),
      overload: defaultOverload(id, incoming.name),
    };
    state.exercises.push(exercise);
    byId.set(id, exercise);
    byName.set(exercise.name.toLowerCase(), exercise);
    idMap.set(incoming.id, id);
    exercisesAdded.push(exercise.name);
  }

  const known = new Set(state.exercises.map((e) => e.id));
  const resolve = (id: string) => idMap.get(id) ?? id;

  /* 2. Sessions: replace the dates in the file, keep everything else. */
  const sessionsAdded: string[] = [];
  const sessionsUpdated: string[] = [];
  const incomingSessions: Session[] = [];
  let sessionsIgnored = 0;
  for (const incoming of readImportedSessions(payload.sessions)) {
    const previous = stateSessions.find((s) => s.date === incoming.date);
    const items: SessionItem[] = [];
    for (const item of incoming.items) {
      const id = resolve(item.exercise_id);
      if (!known.has(id)) continue;
      // A spreadsheet knows nothing about wave numbers, so keep the ones the day already had.
      const position = item.wave_position ?? previous?.items.find((x) => x.exercise_id === id)?.wave_position;
      items.push({ exercise_id: id, sets: item.sets, ...(position !== undefined ? { wave_position: position } : {}) });
    }
    if (!items.length) {
      sessionsIgnored += 1;
      continue;
    }
    // A spreadsheet knows nothing about notes or day plans, so keep ours.
    incomingSessions.push({
      date: incoming.date,
      template_id: previous?.template_id ?? null,
      notes: previous?.notes ?? null,
      items,
    });
    if (previous) sessionsUpdated.push(incoming.date);
    else sessionsAdded.push(incoming.date);
  }

  /* 3. Day plans: add only ids we do not already have. */
  const templatesAdded: string[] = [];
  const templatesSkipped: string[] = [];
  const haveTemplate = new Set(state.templates.map((t) => t.id));
  for (const incoming of readImportedTemplates(payload.templates)) {
    if (haveTemplate.has(incoming.id)) {
      templatesSkipped.push(incoming.name);
      continue;
    }
    const items = incoming.items
      .map((i) => ({ exercise_id: resolve(i.exercise_id), target_sets: i.target_sets }))
      .filter((i) => known.has(i.exercise_id));
    state.templates.push({ id: incoming.id, name: incoming.name, items });
    haveTemplate.add(incoming.id);
    templatesAdded.push(incoming.name);
  }

  if (!dryRun) {
    const replaced = new Set(incomingSessions.map((s) => s.date));
    for (const s of incomingSessions)
      if (!sameItem(stateSessions.find((x) => x.date === s.date), s)) touch(state, "sessions", s.date);
    for (const e of state.exercises) if (!exercisesBefore.has(e.id)) touch(state, "exercises", e.id);
    for (const t of state.templates) if (!templatesBefore.has(t.id)) touch(state, "templates", t.id);
    state.sessions = [...stateSessions.filter((s) => !replaced.has(s.date)), ...incomingSessions].sort(
      (a, b) => a.date.localeCompare(b.date),
    );
    await writeDoc(stateKey(user), state);
  }

  return ok({
    applied: !dryRun,
    sessionsAdded: sessionsAdded.sort(),
    sessionsUpdated: sessionsUpdated.sort(),
    sessionsIgnored,
    exercisesAdded,
    exercisesMatched,
    templatesAdded,
    templatesSkipped,
  });
}
