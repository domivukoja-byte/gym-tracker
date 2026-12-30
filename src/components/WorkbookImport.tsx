/**
 * Import an .xlsx workout log — a file from this device, or a pasted
 * OneDrive/SharePoint share link (a one-off import, not a sync).
 *
 * The workbook is parsed in the browser (`src/lib/workbook.ts`); only the
 * resulting rows are sent to `/api/import`. For a link, the server first
 * downloads the file (the browser can't, for lack of CORS) and hands it back.
 * Applying is always preceded by a dry run, so the button states exactly what
 * will change before anything is written.
 */

import { useRef, useState, type FormEvent } from "react";
import { Check, FileSpreadsheet, Link2, Upload } from "lucide-react";
import { api, WorkbookLinkError } from "../lib/api";
import type { ImportSummary } from "../lib/types";
import { parseBackup, parseWorkbook, type Sheet, type WorkbookImport } from "../lib/workbook";
import { useData } from "../state/store";

type Stage =
  | { kind: "idle" }
  | { kind: "reading" }
  | { kind: "ready"; file: string; workbook: WorkbookImport; preview: ImportSummary }
  | { kind: "applying"; file: string; preview: ImportSummary }
  | { kind: "done"; file: string; applied: ImportSummary };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function describe(p: ImportSummary) {
  const bits: string[] = [];
  const inFile = p.sessionsAdded.length + p.sessionsUpdated.length;
  bits.push(`${plural(inFile, "session")} in the file`);
  if (p.exercisesAdded.length) bits.push(`${plural(p.exercisesAdded.length, "new exercise")}`);
  const plans = p.templatesAdded.length + p.templatesSkipped.length;
  if (plans) bits.push(`${plural(plans, "day plan")}`);
  return bits.join(" · ");
}

export default function WorkbookImport() {
  const { reloadQuiet } = useData();
  const fileInput = useRef<HTMLInputElement>(null);
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  /** What each download attempt answered, when a pasted link couldn't be fetched. */
  const [detail, setDetail] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [link, setLink] = useState("");

  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** Parse locally, then ask the server what it *would* change. */
  async function inspect(file: File) {
    setError(null);
    setStage({ kind: "reading" });
    try {
      let workbook: WorkbookImport;
      if (/\.json$/i.test(file.name)) {
        workbook = parseBackup(await file.text());
      } else {
        if (!/\.xlsx?$/i.test(file.name)) throw new Error("Pick the .xlsx workbook or a .json backup.");
        // Loaded on demand: the reader is only needed once someone picks a file.
        const { default: readXlsxFile } = await import("read-excel-file/browser");
        // The library declares cells as `typeof Date` where it means `Date`.
        const sheets = (await readXlsxFile(file)) as unknown as Sheet[];
        workbook = parseWorkbook(sheets);
      }
      const preview = await api.importWorkbook(workbook, true);
      setStage({ kind: "ready", file: file.name, workbook, preview });
    } catch (e) {
      setStage({ kind: "idle" });
      setError(message(e));
    }
  }

  /** Download the workbook behind a share link, then treat it like a picked file. */
  async function fromLink(e: FormEvent) {
    e.preventDefault();
    const url = link.trim();
    if (!url || busy) return;
    setError(null);
    setDetail([]);
    setStage({ kind: "reading" });
    try {
      await inspect(await api.fetchWorkbook(url));
    } catch (err) {
      setStage({ kind: "idle" });
      setError(message(err));
      if (err instanceof WorkbookLinkError) setDetail(err.detail);
    }
  }

  async function apply(file: string, workbook: WorkbookImport, preview: ImportSummary) {
    setError(null);
    setStage({ kind: "applying", file, preview });
    try {
      const applied = await api.importWorkbook(workbook, false);
      // Quiet, so the confirmation below survives rather than being replaced by
      // the app-wide splash while the data refetches.
      await reloadQuiet();
      setStage({ kind: "done", file, applied });
    } catch (e) {
      setError(message(e));
      setStage({ kind: "ready", file, workbook, preview });
    }
  }

  const reset = () => {
    setError(null);
    setStage({ kind: "idle" });
    if (fileInput.current) fileInput.current.value = "";
  };

  const busy = stage.kind === "reading" || stage.kind === "applying";
  const pending =
    stage.kind === "ready" ? stage.preview.sessionsAdded.length + stage.preview.sessionsUpdated.length : 0;

  return (
    <section className="card p-4">
      <h2 className="text-sm font-semibold text-white">Import workouts</h2>
      <p className="mb-3 text-xs text-stone-500">
        Pick a <span className="text-stone-400">Gym.xlsx</span> workbook or a <span className="text-stone-400">JSON backup</span> from this device, or paste a OneDrive / SharePoint share
        link to it. It&rsquo;s a one-off import, not a sync: sessions on the dates in the file are replaced by its
        version; other dates, notes and your own exercises are left alone.
      </p>

      <input
        ref={fileInput}
        type="file"
        accept=".xlsx,.json,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void inspect(file);
        }}
      />

      {(stage.kind === "idle" || stage.kind === "reading") && (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const file = e.dataTransfer.files?.[0];
            if (file) void inspect(file);
          }}
          className={`flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center transition ${
            dragging ? "border-amber-500/70 bg-amber-500/5" : "border-line"
          }`}
        >
          <FileSpreadsheet className="h-6 w-6 text-stone-600" />
          <button className="btn-ghost" onClick={() => fileInput.current?.click()} disabled={busy}>
            <Upload className="h-4 w-4" /> {busy ? "Reading…" : "Choose file"}
          </button>
          <p className="text-[11px] text-stone-600">or drop the file here</p>
        </div>
      )}

      {(stage.kind === "idle" || stage.kind === "reading") && (
        <form className="mt-3 space-y-2" onSubmit={fromLink}>
          <label className="text-xs text-stone-500" htmlFor="workbook-link">
            …or paste a share link
          </label>
          <div className="flex gap-2">
            <input
              id="workbook-link"
              className="field min-w-0 flex-1 text-xs"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://… (OneDrive / SharePoint, “Anyone with the link”)"
              value={link}
              onChange={(e) => setLink(e.target.value)}
            />
            <button className="btn-ghost shrink-0" type="submit" disabled={busy || !link.trim()}>
              <Link2 className="h-4 w-4" /> {busy ? "Fetching…" : "Fetch"}
            </button>
          </div>
          <p className="text-[11px] text-stone-600">
            The link must allow viewing without signing in. If it doesn&rsquo;t, download the file and choose it above.
          </p>
        </form>
      )}

      {stage.kind === "ready" && (
        <div className="space-y-3">
          <p className="text-xs text-stone-400">
            <span className="font-medium text-white">{stage.file}</span> · sheet &ldquo;{stage.workbook.sheet}&rdquo; ·{" "}
            {describe(stage.preview)}
          </p>
          <dl className="space-y-1 text-xs">
            <Row
              label="New sessions"
              value={stage.preview.sessionsAdded.length ? stage.preview.sessionsAdded.join(", ") : "none"}
              tone={stage.preview.sessionsAdded.length ? "ok" : "muted"}
            />
            <Row
              label="Replaced"
              value={
                stage.preview.sessionsUpdated.length ? stage.preview.sessionsUpdated.join(", ") : "none — nothing gone"
              }
              tone={stage.preview.sessionsUpdated.length ? "warn" : "muted"}
            />
            <Row
              label="New exercises"
              value={stage.preview.exercisesAdded.length ? stage.preview.exercisesAdded.join(", ") : "none — all known"}
              tone={stage.preview.exercisesAdded.length ? "ok" : "muted"}
            />
            <Row
              label="Day plans"
              value={
                stage.preview.templatesAdded.length
                  ? `added ${stage.preview.templatesAdded.join(", ")}`
                  : `${stage.preview.templatesSkipped.length} kept as yours`
              }
              tone={stage.preview.templatesAdded.length ? "ok" : "muted"}
            />
            {stage.preview.sessionsIgnored > 0 && (
              <Row label="Skipped" value={`${plural(stage.preview.sessionsIgnored, "date")} with no useable set`} tone="muted" />
            )}
          </dl>
          <div className="flex flex-wrap gap-2">
            <button
              className="btn-primary"
              disabled={!pending}
              onClick={() => void apply(stage.file, stage.workbook, stage.preview)}
            >
              <Upload className="h-4 w-4" /> {pending ? `Import ${plural(pending, "session")}` : "Nothing to import"}
            </button>
            <button className="btn-ghost" onClick={reset}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {stage.kind === "applying" && (
        <p className="text-xs text-stone-400">
          Importing {stage.preview.sessionsAdded.length + stage.preview.sessionsUpdated.length} sessions…
        </p>
      )}

      {stage.kind === "done" && (
        <div className="space-y-2">
          <p className="flex items-center gap-1.5 text-xs text-amber-300">
            <Check className="h-4 w-4" />
            {stage.file}: {stage.applied.sessionsAdded.length} added
            {stage.applied.sessionsUpdated.length ? `, ${stage.applied.sessionsUpdated.length} replaced` : ""}
            {stage.applied.exercisesAdded.length ? ` · new exercises: ${stage.applied.exercisesAdded.join(", ")}` : ""}
            {stage.applied.nutrition?.days ? ` · ${stage.applied.nutrition.days} nutrition days` : ""}
            {stage.applied.nutrition?.goals ? " · nutrition goals" : ""}
          </p>
          <button className="btn-ghost" onClick={reset}>
            Import another file
          </button>
        </div>
      )}

      {error && <p className="mt-3 text-xs text-red-300">{error}</p>}
      {error && detail.length > 0 && (
        <details className="mt-2 text-[11px] text-stone-500">
          <summary className="cursor-pointer select-none">What happened (for troubleshooting)</summary>
          <pre className="mt-1 whitespace-pre-wrap break-all rounded-lg border border-line bg-black/30 p-2 text-[10px] leading-relaxed">
            {detail.join("\n")}
          </pre>
        </details>
      )}
    </section>
  );
}

function Row({ label, value, tone }: { label: string; value: string; tone: "ok" | "warn" | "muted" }) {
  return (
    <div className="flex gap-2">
      <dt className="w-28 shrink-0 text-stone-500">{label}</dt>
      <dd
        className={
          tone === "ok" ? "text-amber-300" : tone === "warn" ? "text-orange-400" : "text-stone-500"
        }
      >
        {value}
      </dd>
    </div>
  );
}
