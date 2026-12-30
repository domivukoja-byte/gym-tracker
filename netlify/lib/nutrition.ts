/**
 * Nutrition: a plain calorie / macro / weight diary, kept in each account's workout document
 * (`nutrition` by date, `nutrition_settings` for the goals) so backups and the phone ⇄ site sync
 * carry it like everything else. The numbers that come from them (BMR, the day's calorie goal) are
 * worked out in the app (`src/lib/nutrition.ts`); the server only validates and stores.
 *
 * Days come from three places, all by date: typed in by hand, imported from Cronometer's exports
 * (the app reads the CSV files and sends plain rows here), or restored from a JSON backup.
 */

import { writeDoc } from "./store";
import {
  dateOk,
  fail,
  forget,
  loadState,
  ok,
  stateKey,
  touch,
  type AppState,
  type NutritionDay,
  type NutritionSettings,
  type Result,
} from "./state";

const FIELDS = ["kcal", "protein", "carbs", "fat", "weight", "burned"] as const;
type Field = (typeof FIELDS)[number];

const RANGE: Record<Field, { min: number; max: number; decimals: number; label: string }> = {
  kcal: { min: 0, max: 20000, decimals: 0, label: "Calories" },
  protein: { min: 0, max: 2000, decimals: 1, label: "Protein" },
  carbs: { min: 0, max: 2000, decimals: 1, label: "Carbs" },
  fat: { min: 0, max: 2000, decimals: 1, label: "Fat" },
  weight: { min: 20, max: 500, decimals: 2, label: "Weight" },
  burned: { min: 0, max: 20000, decimals: 0, label: "Calories burned" },
};

/** Entries per list in one import: years of daily data, and a cap against absurd bodies. */
const MAX_ROWS = 20_000;

const round = (n: number, decimals: number): number => {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
};

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

const byDate = (a: { date: string }, b: { date: string }): number => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

/** The usable number for a field (rounded the way it is stored), or undefined for empty or out of range. */
function lenient(field: Field, raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.replace(",", ".")) : NaN;
  const { min, max, decimals } = RANGE[field];
  if (!Number.isFinite(n) || n < min || n > max) return undefined;
  return round(n, decimals);
}

/** Like `lenient`, but a value that is given and wrong is an error (for what a person typed in). */
function strict(field: Field, raw: unknown): Result<number | undefined> {
  if (raw == null || raw === "") return ok(undefined);
  const v = lenient(field, raw);
  if (v === undefined) return fail(400, `${RANGE[field].label} must be a number from ${RANGE[field].min} to ${RANGE[field].max}.`);
  return ok(v);
}

/** The day with its keys in a fixed order and no empty ones, so equal days compare equal as text. */
function tidy(date: string, values: Partial<Record<Field, number | undefined>>): NutritionDay {
  const day: NutritionDay = { date };
  for (const f of FIELDS) {
    const v = values[f];
    // No calories burned is the same as none recorded.
    if (v !== undefined && !(f === "burned" && v === 0)) day[f] = v;
  }
  return day;
}

const hasData = (d: NutritionDay): boolean => FIELDS.some((f) => d[f] !== undefined);

type Outcome = "created" | "updated" | "unchanged" | "removed" | "none";

/** Puts the day in the document (or removes it when nothing is left), noting the change for the sync. */
function upsert(state: AppState, day: NutritionDay): Outcome {
  const list = (state.nutrition ??= []);
  const at = list.findIndex((x) => x.date === day.date);
  const old = at >= 0 ? list[at] : undefined;
  if (!hasData(day)) {
    if (!old) return "none";
    list.splice(at, 1);
    forget(state, "nutrition", day.date);
    return "removed";
  }
  if (old && JSON.stringify(old) === JSON.stringify(day)) return "unchanged";
  if (old) list[at] = day;
  else {
    list.push(day);
    list.sort(byDate);
  }
  touch(state, "nutrition", day.date);
  return old ? "updated" : "created";
}

/* ---------------- a day, typed in ---------------- */

/**
 * Saves what was typed for a day: calories, macros and weight, each of which may be empty. The
 * day's exercise calories (imported) stay; a day with nothing left is removed.
 */
export async function saveNutritionDay(user: string, date: string, body: unknown): Promise<Result<{ day: NutritionDay | null }>> {
  if (!dateOk(date)) return fail(400, "Bad date");
  if (!isObject(body)) return fail(400, "Bad payload");
  const values: Partial<Record<Field, number | undefined>> = {};
  for (const f of ["kcal", "protein", "carbs", "fat", "weight"] as const) {
    const r = strict(f, body[f]);
    if (!r.ok) return r;
    values[f] = r.value;
  }
  const state = await loadState(user);
  values.burned = state.nutrition?.find((d) => d.date === date)?.burned;
  const day = tidy(date, values);
  const outcome = upsert(state, day);
  if (outcome !== "unchanged" && outcome !== "none") await writeDoc(stateKey(user), state);
  return ok({ day: hasData(day) ? day : null });
}

/* ---------------- the goals ---------------- */

const LEVELS = new Set(["none", "sedentary", "light", "moderate", "very", "custom"]);

/** A number in range, empty as null; a given value that is wrong is an error. */
function optional(raw: unknown, min: number, max: number, decimals: number, label: string): Result<number | null> {
  if (raw == null || raw === "") return ok(null);
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.replace(",", ".")) : NaN;
  if (!Number.isFinite(n) || n < min || n > max) return fail(400, `${label} must be a number from ${min} to ${max}.`);
  return ok(round(n, decimals));
}

/** Validates the goals form into the stored shape. Missing choices take their defaults. */
export function readSettings(raw: unknown): Result<NutritionSettings> {
  if (!isObject(raw)) return fail(400, "Bad payload");
  const sex = raw.sex === undefined ? "male" : raw.sex;
  if (sex !== "male" && sex !== "female") return fail(400, "Sex must be male or female.");
  const activity = raw.activity === undefined ? "sedentary" : raw.activity;
  if (typeof activity !== "string" || !LEVELS.has(activity)) return fail(400, "Unknown activity level.");
  const mode = raw.goal_mode === undefined ? "tdee" : raw.goal_mode;
  if (mode !== "tdee" && mode !== "fixed") return fail(400, "Calorie goal must follow your energy needs or be fixed.");
  if (raw.add_exercise !== undefined && typeof raw.add_exercise !== "boolean") return fail(400, "Bad payload");

  const age = optional(raw.age, 10, 100, 0, "Age");
  const height = optional(raw.height_cm, 100, 250, 1, "Height");
  const custom = optional(raw.activity_custom_kcal, 0, 5000, 0, "Activity calories");
  const fixed = optional(raw.fixed_kcal, 500, 10000, 0, "Calorie goal");
  const protein = optional(raw.protein_g, 0, 2000, 0, "Protein goal");
  const carbs = optional(raw.carbs_g, 0, 2000, 0, "Carbs goal");
  const fat = optional(raw.fat_g, 0, 2000, 0, "Fat goal");
  const adjustment = optional(raw.adjustment_kcal ?? 0, -3000, 3000, 0, "Calorie adjustment");
  for (const r of [age, height, custom, fixed, protein, carbs, fat, adjustment]) if (!r.ok) return r;
  const v = (r: Result<number | null>) => (r as { ok: true; value: number | null }).value;

  return ok({
    id: "goals",
    sex,
    age: v(age),
    height_cm: v(height),
    activity: activity as NutritionSettings["activity"],
    activity_custom_kcal: v(custom),
    goal_mode: mode,
    adjustment_kcal: v(adjustment) ?? 0,
    fixed_kcal: v(fixed),
    add_exercise: raw.add_exercise === undefined ? true : (raw.add_exercise as boolean),
    protein_g: v(protein),
    carbs_g: v(carbs),
    fat_g: v(fat),
  });
}

export async function saveNutritionSettings(user: string, body: unknown): Promise<Result<{ settings: NutritionSettings }>> {
  const r = readSettings(body);
  if (!r.ok) return r;
  const state = await loadState(user);
  if (JSON.stringify(state.nutrition_settings?.[0]) !== JSON.stringify(r.value)) {
    state.nutrition_settings = [r.value];
    touch(state, "nutrition_settings", "goals");
    await writeDoc(stateKey(user), state);
  }
  return ok({ settings: r.value });
}

/* ---------------- many days at once ---------------- */

export interface NutritionImportSummary {
  /** Days with calories and macros / weigh-ins / days with exercise calories in what was sent. */
  days: number;
  weights: number;
  burned: number;
  /** Days that did not exist before / changed / were already exactly like that. */
  created: number;
  updated: number;
  unchanged: number;
  /** Entries that couldn't be used (a bad date or number). */
  skipped: number;
  from: string | null;
  to: string | null;
}

interface Row {
  date: string;
  values: Partial<Record<Field, number>>;
}

/** Merges rows into the document: only the fields a row has are replaced, other fields of the day stay. */
function mergeRows(state: AppState, rows: Map<string, Partial<Record<Field, number>>>): { created: number; updated: number; unchanged: number } {
  const count = { created: 0, updated: 0, unchanged: 0 };
  for (const [date, values] of [...rows].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const old = state.nutrition?.find((d) => d.date === date);
    const day = tidy(date, { ...(old ?? {}), ...values });
    const outcome = upsert(state, day);
    if (outcome === "created" || outcome === "updated" || outcome === "unchanged") count[outcome]++;
  }
  return count;
}

/** Collects `rows` (checking each) into one set of values per date. Returns how many were used and skipped. */
function collect(
  into: Map<string, Partial<Record<Field, number>>>,
  list: unknown,
  read: (row: Record<string, unknown>) => Row | null,
): { used: number; skipped: number } | string {
  if (list === undefined) return { used: 0, skipped: 0 };
  if (!Array.isArray(list)) return "Bad payload";
  if (list.length > MAX_ROWS) return `Too many entries (at most ${MAX_ROWS} at a time).`;
  let used = 0;
  let skipped = 0;
  for (const raw of list) {
    const row = isObject(raw) ? read(raw) : null;
    if (!row || !dateOk(row.date) || !Object.keys(row.values).length) {
      skipped++;
      continue;
    }
    into.set(row.date, { ...(into.get(row.date) ?? {}), ...row.values });
    used++;
  }
  return { used, skipped };
}

const pick = (raw: Record<string, unknown>, map: Record<string, Field>): Partial<Record<Field, number>> => {
  const values: Partial<Record<Field, number>> = {};
  for (const [key, field] of Object.entries(map)) {
    const v = lenient(field, raw[key]);
    if (v !== undefined) values[field] = v;
  }
  return values;
};

/**
 * Imports what the app read from Cronometer's exports: `days` (calories and macros, from the daily
 * summary), `weights` (`kg` from the biometrics) and `burned` (calories from the exercises, summed per
 * day). Whatever those dates had for the same fields is replaced; everything else is left alone.
 */
export async function importNutrition(user: string, body: unknown): Promise<Result<NutritionImportSummary>> {
  if (!isObject(body)) return fail(400, "Bad payload");
  const rows = new Map<string, Partial<Record<Field, number>>>();
  const parts = [
    collect(rows, body.days, (r) => ({ date: String(r.date), values: pick(r, { kcal: "kcal", protein: "protein", carbs: "carbs", fat: "fat" }) })),
    collect(rows, body.weights, (r) => ({ date: String(r.date), values: pick(r, { kg: "weight" }) })),
    collect(rows, body.burned, (r) => ({ date: String(r.date), values: pick(r, { kcal: "burned" }) })),
  ];
  for (const p of parts) if (typeof p === "string") return fail(400, p);
  const [days, weights, burned] = parts as { used: number; skipped: number }[];

  const state = await loadState(user);
  const changed = mergeRows(state, rows);
  if (changed.created || changed.updated) await writeDoc(stateKey(user), state);
  const dates = [...rows.keys()].sort();
  return ok({
    days: days.used,
    weights: weights.used,
    burned: burned.used,
    ...changed,
    skipped: days.skipped + weights.skipped + burned.skipped,
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
  });
}

/**
 * Restores the nutrition part of a JSON backup (Settings → Import workouts): its days replace the
 * same dates here, and its goals replace this account's. A backup without nutrition changes nothing.
 */
export async function restoreNutrition(user: string, body: unknown): Promise<Result<{ days: number; goals: boolean } | null>> {
  if (!isObject(body) || (body.nutrition === undefined && body.nutrition_settings === undefined)) return ok(null);
  const rows = new Map<string, Partial<Record<Field, number>>>();
  const part = collect(rows, body.nutrition, (r) => ({
    date: String(r.date),
    values: pick(r, { kcal: "kcal", protein: "protein", carbs: "carbs", fat: "fat", weight: "weight", burned: "burned" }),
  }));
  if (typeof part === "string") return fail(400, part);

  const rawGoals = Array.isArray(body.nutrition_settings) ? body.nutrition_settings[0] : body.nutrition_settings;
  const goals = rawGoals === undefined || rawGoals === null ? null : readSettings(rawGoals);

  const state = await loadState(user);
  const changed = mergeRows(state, rows);
  let goalsChanged = false;
  if (goals?.ok && JSON.stringify(state.nutrition_settings?.[0]) !== JSON.stringify(goals.value)) {
    state.nutrition_settings = [goals.value];
    touch(state, "nutrition_settings", "goals");
    goalsChanged = true;
  }
  if (changed.created || changed.updated || goalsChanged) await writeDoc(stateKey(user), state);
  return ok({ days: part.used, goals: goalsChanged });
}
