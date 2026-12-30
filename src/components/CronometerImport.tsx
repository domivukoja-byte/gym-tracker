import { useRef, useState } from "react";
import { AlertTriangle, Check, FileUp } from "lucide-react";
import { useNutrition, useData } from "../state/store";
import { combineFiles, KIND_LABELS, readCronometerFile, type ReadFile } from "../lib/cronometer";
import { fmtDate } from "../lib/fitness";
import type { NutritionImportSummary } from "../lib/types";

const range = (dates: string[]): string =>
  dates.length ? `${fmtDate(dates[0], { day: "numeric", month: "short", year: "numeric" })} – ${fmtDate(dates[dates.length - 1], { day: "numeric", month: "short", year: "numeric" })}` : "";

/** What a read file holds, in a line. */
function describe(f: ReadFile): string {
  if (f.kind === "daily") return `${KIND_LABELS.daily}: ${f.days.length} days of calories and macros · ${range(f.days.map((d) => d.date))}`;
  if (f.kind === "biometrics") return `${KIND_LABELS.biometrics}: ${f.weights.length} weigh-ins · ${range(f.weights.map((w) => w.date))}`;
  if (f.kind === "exercises") return `${KIND_LABELS.exercises}: calories burned on ${f.burned.length} days (used for your goal, not shown)`;
  return "";
}

/**
 * Pick Cronometer's exported CSV files (any of the three, in any order and under any name: files are
 * recognised by their columns), look at what was found, and import. Dates that are in the files
 * replace what the app has for those dates; everything else stays.
 */
export default function CronometerImport() {
  const { importNutrition } = useData();
  const { days } = useNutrition();
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<ReadFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<NutritionImportSummary | null>(null);

  const combined = combineFiles(files);
  const usable = files.filter((f) => f.kind && !f.error);
  const dupes = (["daily", "biometrics", "exercises"] as const).filter((k) => usable.filter((f) => f.kind === k).length > 1);
  const nothing = !combined.days.length && !combined.weights.length && !combined.burned.length;

  const pick = async (list: FileList | null) => {
    setDone(null);
    setError(null);
    if (!list?.length) return setFiles([]);
    const read: ReadFile[] = [];
    for (const file of Array.from(list)) {
      try {
        read.push(readCronometerFile(file.name, await file.text()));
      } catch {
        read.push({ name: file.name, kind: null, error: "This file couldn't be read.", days: [], weights: [], burned: [], skipped: 0, ignored: 0 });
      }
    }
    setFiles(read);
  };

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setDone(await importNutrition(combined));
      setFiles([]);
      if (input.current) input.current.value = "";
    } catch (e) {
      setError(e instanceof Error ? e.message : "The import failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card p-4">
      <h2 className="text-sm font-semibold text-white">Import from Cronometer</h2>
      <p className="mb-3 text-xs text-stone-500">
        Use Cronometer's data export and pick its CSV files: the daily summary for calories and macros, biometrics for weight, exercises to raise
        your goal on days you trained. Any of them, in any order — files are recognised by what is inside, so a name like “exercises (1).csv” is fine.
      </p>

      <input ref={input} type="file" accept=".csv,text/csv" multiple className="hidden" onChange={(e) => void pick(e.target.files)} />
      <button className="btn-ghost" onClick={() => input.current?.click()} disabled={busy}>
        <FileUp className="h-4 w-4" /> Choose CSV files
      </button>

      {files.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="flex items-start gap-2 rounded-lg border border-line bg-black/20 px-3 py-2 text-xs">
              {f.error ? <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" /> : <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />}
              <div className="min-w-0">
                <div className="truncate font-medium text-stone-300">{f.name}</div>
                <div className={f.error ? "text-red-300" : "text-stone-500"}>
                  {f.error ?? describe(f)}
                  {!f.error && f.skipped > 0 ? ` · ${f.skipped} unreadable rows skipped` : ""}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {dupes.length > 0 && (
        <p className="mt-2 text-[11px] text-amber-300/90">
          More than one {dupes.map((k) => KIND_LABELS[k].toLowerCase()).join(" / ")} file was chosen: the last one in the list is used.
        </p>
      )}

      {files.length > 0 && !nothing && (
        <div className="mt-3 space-y-2">
          <p className="text-[11px] text-stone-500">
            Dates in these files replace what you have for the same dates (calories, macros, weight, exercise); other days stay as they are.
            {days.length === 0 ? "" : ` You have ${days.length} days saved.`}
          </p>
          <button className="btn-primary" onClick={() => void run()} disabled={busy}>
            {busy ? "Importing…" : "Import"}
          </button>
        </div>
      )}

      {error && <p className="mt-3 text-xs text-red-300">{error}</p>}

      {done && (
        <div className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          <div className="font-medium">Imported.</div>
          <div className="text-emerald-300/80">
            {done.days > 0 && `${done.days} days of calories and macros · `}
            {done.weights > 0 && `${done.weights} weigh-ins · `}
            {done.burned > 0 && `exercise calories for ${done.burned} days · `}
            {done.created} new days, {done.updated} changed, {done.unchanged} already the same
            {done.skipped > 0 ? ` · ${done.skipped} rows couldn't be used` : ""}.
          </div>
        </div>
      )}
    </section>
  );
}
