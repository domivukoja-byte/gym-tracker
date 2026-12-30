/**
 * Reading Cronometer's CSV exports (pure — `tools/test-nutrition.cjs` runs it on real exports).
 *
 * Three files are used:
 *  - daily summary: calories and macros per day (`Energy (kcal)`, `Protein (g)`, `Carbs (g)`, `Fat (g)`;
 *    every other column is ignored, and carbs are the total, not net);
 *  - biometrics: weigh-ins (`Metric` = Weight, in kg or lb);
 *  - exercises: calories burned, summed per day (Cronometer writes them as negative numbers).
 *
 * A file is recognised by its COLUMNS, not its name, so `exercises (1).csv` or a renamed download
 * works the same; the name is only a hint for the message when the columns aren't right.
 */

export type CronometerKind = "daily" | "biometrics" | "exercises";

export interface DayRow {
  date: string;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface WeightRow {
  date: string;
  kg: number;
}

export interface BurnedRow {
  date: string;
  kcal: number;
}

export interface ReadFile {
  name: string;
  /** What the file is, or null when it isn't one of the three. */
  kind: CronometerKind | null;
  /** Why it can't be used (shown to the person). */
  error?: string;
  days: DayRow[];
  weights: WeightRow[];
  burned: BurnedRow[];
  /** Data rows that couldn't be used (bad date or number) / that were left out on purpose (other metrics, empty days). */
  skipped: number;
  ignored: number;
}

export const KIND_LABELS: Record<CronometerKind, string> = {
  daily: "Daily summary",
  biometrics: "Biometrics",
  exercises: "Exercises",
};

/* ---------------- CSV ---------------- */

/** Splits CSV text into rows of cells: quoted cells may hold commas, quotes ("") and line breaks. */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

/* ---------------- recognising a file ---------------- */

const norm = (s: string): string => s.trim().toLowerCase();

/** What the file name suggests, ignoring a browser's " (1)" and the extension. */
function nameHint(name: string): CronometerKind | null {
  const n = name.toLowerCase().replace(/\.[a-z0-9]+$/, "").replace(/[^a-z]+/g, "");
  if (n.includes("dailysummary")) return "daily";
  if (n.includes("biometrics")) return "biometrics";
  if (n.includes("exercises")) return "exercises";
  return null;
}

function columns(header: string[]): Map<string, number> {
  const map = new Map<string, number>();
  header.forEach((h, i) => {
    if (!map.has(norm(h))) map.set(norm(h), i);
  });
  return map;
}

function kindOf(cols: Map<string, number>): CronometerKind | null {
  if (cols.has("date") && (cols.has("energy (kcal)") || cols.has("energy (kj)"))) return "daily";
  if (cols.has("day") && cols.has("metric") && cols.has("amount")) return "biometrics";
  if (cols.has("day") && cols.has("exercise") && cols.has("calories burned")) return "exercises";
  return null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function dateOk(s: string): boolean {
  if (!DATE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** A number from a cell (comma decimals too), or NaN. Empty is NaN. */
function num(cell: string | undefined): number {
  const t = (cell ?? "").trim().replace(",", ".");
  return t === "" ? NaN : Number(t);
}

const round = (n: number, decimals: number): number => {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
};

const KJ_PER_KCAL = 4.184;
const KG_PER_LB = 0.45359237;

/* ---------------- reading ---------------- */

/** Reads one exported file. It never throws: a file that can't be used comes back with `error`. */
export function readCronometerFile(name: string, text: string): ReadFile {
  const out: ReadFile = { name, kind: null, days: [], weights: [], burned: [], skipped: 0, ignored: 0 };
  const rows = parseCsv(text);
  if (!rows.length) return { ...out, error: "The file is empty." };

  const cols = columns(rows[0]);
  const kind = kindOf(cols);
  const hint = nameHint(name);
  if (!kind) {
    return {
      ...out,
      error: hint
        ? `This looks like Cronometer's ${KIND_LABELS[hint].toLowerCase()} export by its name, but its columns aren't the ones Cronometer exports.`
        : "This isn't one of Cronometer's daily summary, biometrics or exercises exports.",
    };
  }
  out.kind = kind;
  const data = rows.slice(1);
  const at = (row: string[], key: string): string | undefined => {
    const i = cols.get(key);
    return i === undefined ? undefined : row[i];
  };

  if (kind === "daily") {
    const kj = !cols.has("energy (kcal)");
    const missing = ["protein (g)", "carbs (g)", "fat (g)"].filter((c) => !cols.has(c));
    if (missing.length) return { ...out, error: `The daily summary has no ${missing.map((m) => `"${m}"`).join(", ")} column.` };
    for (const row of data) {
      const date = (at(row, "date") ?? "").trim();
      const energy = num(at(row, kj ? "energy (kj)" : "energy (kcal)"));
      if (!dateOk(date) || !Number.isFinite(energy) || energy < 0) {
        out.skipped++;
        continue;
      }
      const m = (k: string) => {
        const v = num(at(row, k));
        return Number.isFinite(v) && v > 0 ? v : 0;
      };
      const kcal = kj ? energy / KJ_PER_KCAL : energy;
      const protein = m("protein (g)");
      const carbs = m("carbs (g)");
      const fat = m("fat (g)");
      if (kcal <= 0 && protein + carbs + fat <= 0) {
        out.ignored++; // a day with nothing logged
        continue;
      }
      out.days.push({ date, kcal: Math.round(kcal), protein: round(protein, 1), carbs: round(carbs, 1), fat: round(fat, 1) });
    }
  } else if (kind === "biometrics") {
    const byDate = new Map<string, number>();
    for (const row of data) {
      if (norm(at(row, "metric") ?? "") !== "weight") {
        out.ignored++;
        continue;
      }
      const date = (at(row, "day") ?? "").trim();
      const amount = num(at(row, "amount"));
      const unit = norm(at(row, "unit") ?? "kg");
      const factor = unit === "kg" || unit === "" ? 1 : unit === "lb" || unit === "lbs" ? KG_PER_LB : NaN;
      const kg = amount * factor;
      if (!dateOk(date) || !Number.isFinite(kg) || kg <= 0) {
        out.skipped++;
        continue;
      }
      byDate.set(date, round(kg, 2)); // several weigh-ins in a day: the last one
    }
    out.weights = [...byDate].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, kg]) => ({ date, kg }));
  } else {
    const byDate = new Map<string, number>();
    for (const row of data) {
      const date = (at(row, "day") ?? "").trim();
      const burned = Math.abs(num(at(row, "calories burned")));
      if (!dateOk(date) || !Number.isFinite(burned)) {
        out.skipped++;
        continue;
      }
      byDate.set(date, (byDate.get(date) ?? 0) + burned);
    }
    out.burned = [...byDate]
      .filter(([, kcal]) => kcal > 0)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, kcal]) => ({ date, kcal: Math.round(kcal) }));
  }
  return out;
}

/** Combines the files that were read into one import; a kind given twice uses the file later in the list. */
export function combineFiles(files: ReadFile[]): { days: DayRow[]; weights: WeightRow[]; burned: BurnedRow[] } {
  const latest = new Map<CronometerKind, ReadFile>();
  for (const f of files) if (f.kind && !f.error) latest.set(f.kind, f);
  return {
    days: latest.get("daily")?.days ?? [],
    weights: latest.get("biometrics")?.weights ?? [],
    burned: latest.get("exercises")?.burned ?? [],
  };
}
