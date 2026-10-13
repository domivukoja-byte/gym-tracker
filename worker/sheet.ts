/**
 * Pure sheet-model for the "Workouts" matrix — no runtime deps, unit-testable.
 *
 * Layout (confirmed from Gym.xlsx):
 *   row 1: muscle group (merged over each exercise block)
 *   row 2: exercise name (merged over each block)
 *   row 3: slot label ("Warm up", "Set 1", ...) merged over each reps|weight column pair
 *   row 4+: one row per date (column A); empty rows = no session
 *
 * Graph usedRange(valuesOnly=true) returns merged cells as value-in-top-left
 * with nulls across the rest of the merge, so blocks are recovered by
 * forward-filling rows 1–2 and detecting slot labels in row 3.
 */

export type SheetCell = string | number | boolean | null;

export interface SheetSet {
  warmup: boolean;
  reps: number | null;
  weight: number | null;
}

export interface SheetSlot {
  label: string;
  warmup: boolean;
  repsCol: number; // 0-based column index into the values grid
  weightCol: number;
}

export interface SheetExercise {
  name: string;
  group: string;
  slots: SheetSlot[];
}

export interface SheetSessionItem {
  name: string;
  group: string;
  sets: SheetSet[];
}

export interface ParsedSheet {
  exercises: SheetExercise[];
  /** Sessions that have at least one logged set, keyed by YYYY-MM-DD. */
  sessionsByDate: Map<string, SheetSessionItem[]>;
  /** 0-based grid row for every date row that exists (even empty ones). */
  rowByDate: Map<string, number>;
  /** 0-based grid row index of the last row carrying a date in column A. */
  lastDateRow: number;
  rows: number;
  cols: number;
}

const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);

/** Excel serial number → YYYY-MM-DD (UTC, no timezone drift). */
export function serialToIso(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 200000) return null;
  const ms = EXCEL_EPOCH_UTC + Math.round(serial) * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** YYYY-MM-DD → Excel serial number. */
export function isoToSerial(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - EXCEL_EPOCH_UTC) / 86400000);
}

/** Any cell in column A → YYYY-MM-DD, or null when not a date. */
export function cellToDate(v: SheetCell): string | null {
  if (typeof v === "number") return serialToIso(v);
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return iso(`${m[1]}-${m[2]}-${m[3]}`);
  m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(s); // 9.10.2026
  if (m) return iso(`${m[3]}-${m[2]}-${m[1]}`);
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s); // 10/9/2026 (M/D/Y)
  if (m) return iso(`${m[3]}-${m[1]}-${m[2]}`);
  return null;
}

function iso(s: string): string {
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toISOString().slice(0, 10);
}

export function numOrNull(v: SheetCell): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim().replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function str(v: SheetCell): string {
  return v == null ? "" : String(v).trim();
}

/** Parse the full Workouts matrix. */
export function parseSheet(values: SheetCell[][]): ParsedSheet {
  const cols = values.reduce((m, r) => Math.max(m, r.length), 0);
  const rows = values.length;
  const fill = (r: number): string[] => {
    const arr: string[] = [];
    let last = "";
    const row = values[r] ?? [];
    for (let c = 0; c < cols; c++) {
      const s = str(row[c]);
      if (s) last = s;
      arr.push(last);
    }
    return arr;
  };
  const groups = fill(0);
  const names = fill(1);
  const rawLabels = (values[2] ?? []).map(str);

  // Column → exercise, walking columns left to right.
  const byName = new Map<string, SheetExercise>();
  const exercises: SheetExercise[] = [];
  for (let c = 1; c < cols; c++) {
    const name = names[c];
    if (!name) continue;
    let ex = byName.get(name);
    if (!ex) {
      ex = { name, group: groups[c] || "PUSH", slots: [] };
      byName.set(name, ex);
      exercises.push(ex);
    }
    const label = rawLabels[c];
    if (label) {
      ex.slots.push({
        label,
        warmup: /warm/i.test(label),
        repsCol: c,
        weightCol: c + 1 < cols ? c + 1 : c,
      });
    }
  }
  const sessionsByDate = new Map<string, SheetSessionItem[]>();
  const rowByDate = new Map<string, number>();
  let lastDateRow = -1;
  for (let r = 3; r < rows; r++) {
    const date = cellToDate((values[r] ?? [])[0] ?? null);
    if (!date) continue;
    rowByDate.set(date, r);
    lastDateRow = r;
    const items: SheetSessionItem[] = [];
    for (const ex of exercises) {
      const sets: SheetSet[] = [];
      for (const slot of ex.slots) {
        const row = values[r] ?? [];
        const reps = numOrNull(row[slot.repsCol] ?? null);
        const weight = numOrNull(row[slot.weightCol] ?? null);
        if (reps == null && weight == null) continue;
        sets.push({ warmup: slot.warmup, reps, weight });
      }
      if (sets.length) items.push({ name: ex.name, group: ex.group, sets });
    }
    if (sets_any(items)) sessionsByDate.set(date, items);
  }

  return { exercises, sessionsByDate, rowByDate, lastDateRow, rows, cols };
}

function sets_any(items: SheetSessionItem[]): boolean {
  return items.some((i) => i.sets.length > 0);
}

/**
 * Canonical hash of a session's data, comparable between the sheet side and
 * the D1 side. Items are keyed by exercise NAME (case-insensitive), sets in
 * order, warmups flagged. Exercise order does not matter.
 */
export function hashSession(
  items: { name: string; sets: { warmup: boolean; reps: number | null; weight: number | null }[] }[],
): string {
  const norm = (n: number | null) => (n == null ? "" : String(Math.round(n * 100) / 100));
  return items
    .map((it) => ({
      key: it.name.trim().toLowerCase(),
      sets: it.sets
        .filter((s) => s.reps != null || s.weight != null)
        .map((s) => `${s.warmup ? "w" : "s"}${norm(s.reps)}x${norm(s.weight)}`),
    }))
    .filter((it) => it.sets.length > 0)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((it) => `${it.key}:${it.sets.join(",")}`)
    .join(";");
}

/**
 * Map a session's sets onto an exercise block's slots (push planning).
 * Warmups fill warm-up slots first, working sets fill the rest, both in
 * order; sets that don't fit come back as overflow (→ extra columns).
 * Unused slots get "" so stale sheet values are cleared when the app wins.
 */
export function mapSetsToBlock(
  slots: SheetSlot[],
  sets: { warmup: boolean; reps: number | null; weight: number | null }[],
): { values: SheetCell[]; overflow: { warmup: boolean; reps: number | null; weight: number | null }[] } {
  const warmSlots = slots.filter((s) => s.warmup);
  const workSlots = slots.filter((s) => !s.warmup);
  const warmSets = sets.filter((s) => s.warmup && (s.reps != null || s.weight != null));
  const workSets = sets.filter((s) => !s.warmup && (s.reps != null || s.weight != null));
  const placed = new Map<number, { reps: number | null; weight: number | null }>();
  const overflow: { warmup: boolean; reps: number | null; weight: number | null }[] = [];
  let wi = 0;
  for (const slot of warmSlots) {
    const set = warmSets[wi++];
    if (set) placed.set(slot.repsCol, { reps: set.reps, weight: set.weight });
  }
  let ii = 0;
  for (const slot of workSlots) {
    const set = workSets[ii++];
    if (set) placed.set(slot.repsCol, { reps: set.reps, weight: set.weight });
  }
  overflow.push(...warmSets.slice(warmSlots.length).map((s) => ({ ...s, warmup: true })));
  overflow.push(...workSets.slice(workSlots.length).map((s) => ({ ...s, warmup: false })));
  if (!slots.length) {
    // No existing block: everything is overflow, ordered warmups first.
    return { values: [], overflow: [...warmSets, ...workSets].map((s) => ({ ...s, warmup: s.reps != null || s.weight != null })) };
  }
  const startCol = slots[0].repsCol;
  const endCol = slots[slots.length - 1].weightCol;
  const values: SheetCell[] = [];
  for (let c = startCol; c <= endCol; c++) {
    const slot = slots.find((s) => s.repsCol === c);
    if (slot) {
      const p = placed.get(c);
      values.push(p ? (p.reps ?? "") : "");
      values.push(p ? (p.weight ?? "") : "");
    } else if (slots.find((s) => s.weightCol === c)) {
      continue; // weight cell already pushed with its reps cell
    } else {
      values.push(""); // spacer column inside the block range
    }
  }
  return { values, overflow };
}

export type SyncAction = "pull" | "push" | "noop";

export interface SyncPlanEntry {
  date: string;
  action: SyncAction;
  /** Both sides changed since the last sync — the app version wins (pushed). */
  conflict: boolean;
}

/**
 * Decide per date which way data flows, given the parsed sheet, the app's
 * sessions, and the hashes recorded at the previous sync (missing = never
 * synced, baseline ""). Only differences from the baseline move:
 * - sheet changed alone → pull; app changed alone → push
 * - both changed to the same thing → no-op (baseline refreshes)
 * - both changed differently → conflict → app wins (push), flagged so the UI can report it
 * - a date missing from both sides but present in the baseline (row + app
 *   session deleted in sync) → no-op, baseline drops to ""
 */
export function planSync(
  sheet: Map<string, SheetSessionItem[]>,
  app: Map<string, SheetSessionItem[]>,
  last: Record<string, string>,
): SyncPlanEntry[] {
  const dates = new Set<string>([...sheet.keys(), ...app.keys(), ...Object.keys(last)]);
  const out: SyncPlanEntry[] = [];
  for (const date of [...dates].sort()) {
    const sh = hashSession(sheet.get(date) ?? []);
    const ah = hashSession(app.get(date) ?? []);
    if (sh === ah) {
      out.push({ date, action: "noop", conflict: false });
      continue;
    }
    const base = last[date] ?? "";
    const sheetChanged = sh !== base;
    const appChanged = ah !== base;
    if (sheetChanged && appChanged) out.push({ date, action: "push", conflict: true });
    else if (appChanged) out.push({ date, action: "push", conflict: false });
    else if (sheetChanged) out.push({ date, action: "pull", conflict: false });
    else out.push({ date, action: "noop", conflict: false });
  }
  return out;
}

/** Column letter(s) for a 0-based column index (0 → A, 26 → AA). */
export function colLetter(c: number): string {
  let s = "";
  let n = c;
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}
