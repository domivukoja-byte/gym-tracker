/**
 * Parse the Gym workbook's "Workouts" sheet into app data.
 *
 * This mirrors `tools/extract_gym.py` on purpose: `data/seed.json` is whatever
 * that script produced, and `tools/test-workbook-import.cjs` asserts that this
 * parser agrees with it cell for cell on the real workbook. If you change the
 * rules here, change them there too.
 *
 * Layout of the sheet:
 *   row 1: muscle group, merged across an exercise's columns
 *   row 2: exercise name, merged across the exercise's columns
 *   row 3: set label ("Warm up", "Set 1", …), merged across a reps|weight pair
 *   row 4+: column A holds the date; each pair holds reps then weight
 *
 * Excel stores a merged value only in the top-left cell, so rows 1 and 2 are
 * forward-filled to recover the exercise each column belongs to.
 *
 * No spreadsheet library is imported here: the grid comes from the caller, so
 * this module stays pure and testable in Node.
 */

export type Cell = string | number | boolean | Date | null | undefined;

export interface ImportedSet {
  warmup: boolean;
  reps: number | null;
  weight: number | null;
}

export interface ImportedSession {
  date: string;
  items: { exercise_id: string; sets: ImportedSet[] }[];
}

export interface ImportedExercise {
  id: string;
  name: string;
  group: "PUSH" | "PULL" | "LEGS";
  formula: string;
  warmup_slots: number;
  working_sets: number;
  order_index: number;
}

export interface ImportedTemplate {
  id: string;
  name: string;
  items: { exercise_id: string; target_sets: number }[];
}

export interface WorkbookImport {
  sheet: string;
  exercises: ImportedExercise[];
  templates: ImportedTemplate[];
  sessions: ImportedSession[];
  /** From a JSON backup only (a workbook has none): food and weight days, and the nutrition goals. */
  nutrition?: unknown[];
  nutrition_settings?: unknown;
}

export interface Sheet {
  sheet: string;
  data: Cell[][];
}

/** e1RM formulas, matching the "1RM calc" sheet. */
const FORMULA_BY_EXERCISE: Record<string, string> = {
  Bench: "exponential055",
  Dips: "exponential055",
  Pullups: "exponential055",
  Squat: "mayhew075",
  "Romanian deadlift": "epley",
};

const GROUPS = new Set(["PUSH", "PULL", "LEGS"]);
const WARMUP_LABEL = "Warm up";
const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);

/** Same id rule as the extractor: spaces and ( ) / become -, runs collapse. */
export function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s()/]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

function text(v: Cell): string {
  if (v == null || v instanceof Date) return "";
  return String(v).trim();
}

function num(v: Cell): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim().replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Column A → YYYY-MM-DD. Dates come from the reader as UTC midnight. */
export function cellToDate(v: Cell): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v === "number" && Number.isFinite(v) && v > 1) {
    return new Date(EXCEL_EPOCH_UTC + Math.round(v) * 86400000).toISOString().slice(0, 10);
  }
  if (typeof v === "string") {
    const s = v.trim();
    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
    if (iso) return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    const eu = /^(\d{1,2})[./](\d{1,2})[./](\d{4})/.exec(s);
    if (eu) return isoDate(Number(eu[3]), Number(eu[2]), Number(eu[1]));
  }
  return null;
}

function isoDate(y: number, m: number, d: number): string {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toISOString().slice(0, 10);
}

/** The "Workouts" sheet if present, otherwise the first one. */
export function pickWorkoutSheet(sheets: Sheet[]): Sheet | null {
  if (!sheets.length) return null;
  return sheets.find((s) => /workout/i.test(s.sheet ?? "")) ?? sheets[0];
}

export function parseWorkoutSheet(grid: Cell[][]): Omit<WorkbookImport, "sheet"> {
  const width = grid.reduce((max, row) => Math.max(max, row?.length ?? 0), 0);
  const at = (r: number, c: number): Cell => (grid[r] ?? [])[c];

  /** Forward-fill a header row so merged blocks spread across their columns. */
  const fill = (r: number): string[] => {
    const out: string[] = [];
    let last = "";
    for (let c = 0; c < width; c++) {
      const s = text(at(r, c));
      if (s) last = s;
      out.push(last);
    }
    return out;
  };
  const groups = fill(0);
  const names = fill(1);

  /* Row 3: one slot per label, spanning a reps column and its weight column. */
  const slots: { name: string; group: string; label: string; repsCol: number; weightCol: number }[] = [];
  for (let c = 1; c < width; ) {
    const label = text(at(2, c));
    const name = names[c];
    if (!label || !name) {
      c += 1;
      continue;
    }
    slots.push({ name, group: groups[c] || "PUSH", label, repsCol: c, weightCol: c + 1 });
    c += 2; // skip the weight cell of this pair
  }

  /* Exercises in sheet order; the group comes from the first slot's column. */
  const exercises: ImportedExercise[] = [];
  const done = new Set<string>();
  for (const slot of slots) {
    if (done.has(slot.name)) continue;
    done.add(slot.name);
    const labels = slots.filter((s) => s.name === slot.name).map((s) => s.label);
    if (!labels.length) continue;
    const warmups = labels.filter((l) => l === WARMUP_LABEL).length;
    exercises.push({
      id: slug(slot.name),
      name: slot.name,
      group: (GROUPS.has(slot.group) ? slot.group : "PUSH") as ImportedExercise["group"],
      formula: FORMULA_BY_EXERCISE[slot.name] ?? "brzycki",
      warmup_slots: warmups,
      working_sets: labels.length - warmups,
      order_index: exercises.length,
    });
  }

  const slotsOf = new Map(exercises.map((e) => [e.name, slots.filter((s) => s.name === e.name)]));

  /* Sessions: any date row with at least one logged set. */
  const sessions: ImportedSession[] = [];
  for (let r = 3; r < grid.length; r++) {
    const date = cellToDate(at(r, 0));
    if (!date) continue;
    const items: ImportedSession["items"] = [];
    for (const exercise of exercises) {
      const sets: ImportedSet[] = [];
      for (const slot of slotsOf.get(exercise.name) ?? []) {
        const reps = num(at(r, slot.repsCol));
        const weight = num(at(r, slot.weightCol));
        if (reps == null && weight == null) continue;
        sets.push({
          warmup: slot.label === WARMUP_LABEL,
          reps: reps == null ? null : Math.round(reps),
          weight,
        });
      }
      if (sets.length) items.push({ exercise_id: exercise.id, sets });
    }
    if (items.length) sessions.push({ date, items });
  }

  /* Day plans inferred from history, exactly as the extractor does. */
  const groupOf = new Map(exercises.map((e) => [e.id, e.group]));
  const totals: Record<string, number> = { PUSH: 0, PULL: 0 };
  const appeared: Record<string, Map<string, number>> = { PUSH: new Map(), PULL: new Map() };
  for (const session of sessions) {
    // A session counts as PUSH when it contains any PUSH exercise.
    const type = session.items.some((i) => groupOf.get(i.exercise_id) === "PUSH") ? "PUSH" : "PULL";
    totals[type] += 1;
    for (const item of session.items) {
      const seen = appeared[type];
      seen.set(item.exercise_id, (seen.get(item.exercise_id) ?? 0) + 1);
    }
  }

  const orderOf = new Map(exercises.map((e) => [e.id, e.order_index]));
  const workingOf = new Map(exercises.map((e) => [e.id, e.working_sets]));
  const templates: ImportedTemplate[] = [];
  for (const [name, key] of [["Push day", "PUSH"], ["Pull day", "PULL"]] as const) {
    const threshold = Math.max(2, Math.round(totals[key] * 0.6));
    const items = [...appeared[key].entries()]
      .filter(([, count]) => count >= threshold)
      .map(([id]) => ({ exercise_id: id, target_sets: workingOf.get(id) ?? 4 }))
      .sort((a, b) => (orderOf.get(a.exercise_id) ?? 0) - (orderOf.get(b.exercise_id) ?? 0));
    templates.push({ id: `${key.toLowerCase()}-day`, name, items });
  }
  templates.push({
    id: "legs-day",
    name: "Legs day",
    items: exercises
      .filter((e) => e.group === "LEGS")
      .map((e) => ({ exercise_id: e.id, target_sets: e.working_sets })),
  });

  return { exercises, templates, sessions };
}

/** Pick the sheet and parse it. Throws when the workbook has no usable sheet. */
export function parseWorkbook(sheets: Sheet[]): WorkbookImport {
  const sheet = pickWorkoutSheet(sheets);
  if (!sheet) throw new Error("That workbook has no sheets.");
  if (!Array.isArray(sheet.data) || sheet.data.length < 4)
    throw new Error(`The sheet "${sheet.sheet}" is too short to hold a workout log.`);
  return { sheet: sheet.sheet, ...parseWorkoutSheet(sheet.data) };
}

/**
 * Reads a JSON backup (Settings → JSON backup, or `npm run accounts:export -- --data`) into the same
 * shape a workbook import uses, so the server's merge (and its preview) handle both alike. Only the
 * shape is checked here; the server validates every value.
 */
export function parseBackup(text: string): WorkbookImport {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("That file isn't a valid JSON backup.");
  }
  const b = raw as { exercises?: unknown; templates?: unknown; sessions?: unknown; nutrition?: unknown; nutrition_settings?: unknown } | null;
  if (!b || typeof b !== "object" || !Array.isArray(b.sessions) || !Array.isArray(b.exercises))
    throw new Error("That doesn't look like a Gym Tracker backup (it needs exercises and sessions).");
  return {
    sheet: "JSON backup",
    exercises: b.exercises as ImportedExercise[],
    templates: (Array.isArray(b.templates) ? b.templates : []) as ImportedTemplate[],
    sessions: b.sessions as ImportedSession[],
    // Backups from before the nutrition page have none; the server checks every value.
    ...(Array.isArray(b.nutrition) ? { nutrition: b.nutrition } : {}),
    ...(b.nutrition_settings != null ? { nutrition_settings: b.nutrition_settings } : {}),
  };
}
