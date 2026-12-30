import { useMemo, useState } from "react";
import { Check, ClipboardCopy, Download } from "lucide-react";
import { useData, useSessions } from "../state/store";
import { defaultRestSeconds, setDefaultRestSeconds } from "../components/RestTimer";
import WorkbookImport from "../components/WorkbookImport";
import AccountSettings from "../components/AccountSettings";
import AdminBackups from "../components/AdminBackups";
import { download } from "../lib/download";

const REST_CHOICES = [60, 90, 120, 180, 240];

/** Copies text to the clipboard; falls back to a hidden textarea where the clipboard API isn't available. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;top:0;left:0;opacity:0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export default function Settings() {
  const { data } = useData();
  const sessions = useSessions();
  const [rest, setRest] = useState(defaultRestSeconds());

  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const csv = useMemo(() => {
    const exMap = new Map((data?.exercises ?? []).map((e) => [e.id, e.name]));
    const rows = ["date,exercise,set,warmup,reps,weight_kg"];
    for (const s of sessions)
      for (const it of s.items)
        it.sets.forEach((set, idx) => {
          if (set.reps == null && set.weight == null) return;
          rows.push(
            [s.date, `"${exMap.get(it.exercise_id) ?? it.exercise_id}"`, idx + 1, set.warmup ? 1 : 0, set.reps ?? "", set.weight ?? ""].join(","),
          );
        });
    return rows.join("\n");
  }, [data, sessions]);

  const json = useMemo(
    () =>
      JSON.stringify(
        {
          exercises: data?.exercises ?? [],
          templates: data?.templates ?? [],
          sessions,
          nutrition: data?.nutrition ?? [],
          nutrition_settings: data?.nutrition_settings ?? null,
        },
        null,
        1,
      ),
    [data, sessions],
  );

  return (
    <div className="max-w-xl space-y-6">
      <header>
        <h1 className="text-xl font-bold text-white">Settings</h1>
        <p className="text-sm text-stone-500">Rest timer, data export and import, account.</p>
      </header>

      <section className="card p-4">
        <h2 className="text-sm font-semibold text-white">Default rest time</h2>
        <p className="mb-3 text-xs text-stone-500">Starts automatically when you log a working set.</p>
        <div className="flex flex-wrap gap-2">
          {REST_CHOICES.map((s) => (
            <button
              key={s}
              className={`chip px-3 py-1.5 ${
                rest === s ? "border-amber-500/60 bg-amber-500/15 text-amber-300" : "border-line text-stone-500"
              }`}
              onClick={() => {
                setRest(s);
                setDefaultRestSeconds(s);
              }}
            >
              {s < 60 ? `${s}s` : `${s / 60} min`}
            </button>
          ))}
        </div>
      </section>

      <section className="card p-4">
        <h2 className="text-sm font-semibold text-white">Export your data</h2>
        <p className="mb-3 text-xs text-stone-500">
          {sessions.length} sessions · {data?.exercises.length ?? 0} exercises
          {data?.nutrition?.length ? ` · ${data.nutrition.length} nutrition days` : ""} — keep a backup anywhere.
        </p>
        <div className="flex flex-wrap gap-2">
          <button className="btn-ghost" onClick={() => download("gym-tracker.json", "application/json", json)}>
            <Download className="h-4 w-4" /> JSON backup
          </button>
          <button className="btn-ghost" onClick={() => download("gym-tracker.csv", "text/csv", csv)}>
            <Download className="h-4 w-4" /> CSV (spreadsheet)
          </button>
          <button
            className="btn-ghost"
            onClick={async () => {
              setCopied((await copyText(csv)) ? "ok" : "failed");
              window.setTimeout(() => setCopied(null), 2500);
            }}
          >
            {copied === "ok" ? <Check className="h-4 w-4" /> : <ClipboardCopy className="h-4 w-4" />}
            {copied === "ok" ? "Copied!" : copied === "failed" ? "Couldn't copy" : "Copy CSV"}
          </button>
        </div>
      </section>

      <WorkbookImport />

      {data?.user?.owner && <AdminBackups />}

      <AccountSettings />

      <p className="text-center text-[11px] text-stone-700">
        Gym Tracker · weights in kg · e1RM formulas preserved from your original spreadsheet
      </p>
    </div>
  );
}
