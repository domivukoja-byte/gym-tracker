import { useEffect, useMemo, useState } from "react";
import { Download, LogOut, RefreshCw, Unlink } from "lucide-react";
import { api, type AuthMode } from "../lib/api";
import type { OdStatus, SyncResult } from "../lib/types";
import { useData, useSessions } from "../state/store";
import { defaultRestSeconds, setDefaultRestSeconds } from "../components/RestTimer";

const REST_CHOICES = [60, 90, 120, 180, 240];

/** The user's original workbook (pre-filled as the sharing URL). */
const DEFAULT_SHARE =
  "https://ferhr-my.sharepoint.com/:x:/g/personal/dv54717_fer_hr/IQB4EuO0zYMBTJT8lOjJpsFfATsoFKxLkeyl1nnUlnTfXzI?e=dgr5Ul";

type Msg = { kind: "ok" | "warn" | "err"; text: string };

function syncSummary(r: SyncResult): { kind: Msg["kind"]; text: string } {
  const bits: string[] = [];
  if (r.pulled.length) bits.push(`${r.pulled.length} date${r.pulled.length > 1 ? "s" : ""} imported from the sheet`);
  if (r.pushed.length) bits.push(`${r.pushed.length} date${r.pushed.length > 1 ? "s" : ""} written to the sheet`);
  if (r.created.length) bits.push(`added to app: ${r.created.join(", ")}`);
  if (r.extended.length) bits.push(`added to sheet: ${r.extended.join(", ")}`);
  const text = bits.length
    ? bits.join(" · ")
    : `Already in sync — ${r.unchanged} dates checked.`;
  return r.conflicts.length
    ? { kind: "warn", text: `⚠ Changed in both places on ${r.conflicts.join(", ")} — the app version was written to the sheet. ${text}` }
    : { kind: "ok", text };
}

function download(filename: string, mime: string, content: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function Settings() {
  const { data, syncNow } = useData();
  const sessions = useSessions();
  const [rest, setRest] = useState(defaultRestSeconds());

  const [od, setOd] = useState<OdStatus | null>(null);
  const [share, setShare] = useState(DEFAULT_SHARE);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);

  useEffect(() => {
    api
      .authMode()
      .then(setAuthMode)
      .catch(() => undefined);
  }, []);

  /** Passphrase deployments clear the cookie in place; the hosted login needs a form POST. */
  async function signOut() {
    await api.logout();
    window.location.href = "/";
  }

  useEffect(() => {
    api
      .onedriveStatus()
      .then((s) => {
        setOd(s);
        if (s.shareUrl) setShare(s.shareUrl);
      })
      .catch(() => undefined);
  }, []);

  async function runSync() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await syncNow();
      if (!r.connected) setMsg({ kind: "err", text: "Not connected — link OneDrive first." });
      else {
        setMsg(syncSummary(r));
        api.onedriveStatus().then(setOd).catch(() => undefined);
      }
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  // Return from Microsoft's consent screen: /settings?onedrive=connected|error
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const flag = p.get("onedrive");
    if (!flag) return;
    const detail = p.get("detail");
    p.delete("onedrive");
    p.delete("detail");
    const qs = p.toString();
    window.history.replaceState({}, "", window.location.pathname + (qs ? `?${qs}` : ""));
    if (flag === "connected") {
      setMsg({ kind: "ok", text: "Connected to OneDrive — running first sync…" });
      void runSync();
    } else {
      setMsg({ kind: "err", text: detail ? decodeURIComponent(detail) : "Connection cancelled." });
      api.onedriveStatus().then(setOd).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function connect() {
    setBusy(true);
    setMsg(null);
    try {
      const { url } = await api.onedriveConnect(share.trim());
      window.location.href = url;
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setMsg(null);
    try {
      await api.onedriveDisconnect();
      setOd(await api.onedriveStatus());
      setMsg({ kind: "ok", text: "Disconnected. Your data stays in the app." });
    } catch (e) {
      setMsg({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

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
    () => JSON.stringify({ exercises: data?.exercises ?? [], templates: data?.templates ?? [], sessions }, null, 1),
    [data, sessions],
  );

  return (
    <div className="max-w-xl space-y-6">
      <header>
        <h1 className="text-xl font-bold text-white">Settings</h1>
        <p className="text-sm text-slate-500">Rest timer, data export, account.</p>
      </header>

      <section className="card p-4">
        <h2 className="text-sm font-semibold text-white">Default rest time</h2>
        <p className="mb-3 text-xs text-slate-500">Starts automatically when you log a working set.</p>
        <div className="flex flex-wrap gap-2">
          {REST_CHOICES.map((s) => (
            <button
              key={s}
              className={`chip px-3 py-1.5 ${
                rest === s ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-300" : "border-line text-slate-500"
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
        <p className="mb-3 text-xs text-slate-500">
          {sessions.length} sessions · {data?.exercises.length ?? 0} exercises — keep a backup anywhere.
        </p>
        <div className="flex flex-wrap gap-2">
          <button className="btn-ghost" onClick={() => download("gym-tracker.json", "application/json", json)}>
            <Download className="h-4 w-4" /> JSON backup
          </button>
          <button className="btn-ghost" onClick={() => download("gym-tracker.csv", "text/csv", csv)}>
            <Download className="h-4 w-4" /> CSV (spreadsheet)
          </button>
        </div>
      </section>

      <section className="card p-4">
        <h2 className="text-sm font-semibold text-white">OneDrive spreadsheet sync</h2>
        <p className="mb-3 text-xs text-slate-500">
          Two-way sync with your original Excel workbook: log a workout here → it lands in the sheet; edit the
          sheet → it appears here. Changes sync on save, on load, and on demand.
        </p>

        {od && !od.configured && (
          <p className="text-xs text-amber-300/90">
            Sync is not enabled on the server yet (Azure app registration pending).
          </p>
        )}

        {od?.connected ? (
          <div className="space-y-3">
            <p className="text-xs text-slate-400">
              Linked{od.workbook ? ` · sheet “${od.workbook}”` : ""}
              {od.lastSyncAt ? ` · last sync ${new Date(od.lastSyncAt).toLocaleString()}` : " · not synced yet"}
            </p>
            <div className="flex flex-wrap gap-2">
              <button className="btn-primary" onClick={() => void runSync()} disabled={busy}>
                <RefreshCw className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} /> {busy ? "Syncing…" : "Sync now"}
              </button>
              <button className="btn-ghost" onClick={() => void disconnect()} disabled={busy}>
                <Unlink className="h-4 w-4" /> Disconnect
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <input
              className="field w-full text-xs"
              value={share}
              onChange={(e) => setShare(e.target.value)}
              placeholder="Paste the OneDrive sharing URL of the workbook"
              spellCheck={false}
            />
            <button className="btn-primary" onClick={() => void connect()} disabled={busy || !od?.configured}>
              {busy ? "Opening Microsoft…" : "Link OneDrive"}
            </button>
          </div>
        )}

        {msg && (
          <p
            className={`mt-3 text-xs ${
              msg.kind === "ok"
                ? "text-emerald-300"
                : msg.kind === "warn"
                  ? "text-amber-300"
                  : "text-red-300"
            }`}
          >
            {msg.text}
          </p>
        )}
      </section>

      <section className="card p-4">
        <h2 className="text-sm font-semibold text-white">Account</h2>
        <p className="mb-3 text-xs text-slate-500">Your workouts are stored in the cloud, scoped to your account.</p>
        {authMode === "freebuff" ? (
          <form action="/auth/freebuff/signout" method="post">
            <button className="btn-danger" type="submit">
              <LogOut className="h-4 w-4" /> Sign out
            </button>
          </form>
        ) : (
          <button className="btn-danger" onClick={() => void signOut()} disabled={authMode === null}>
            <LogOut className="h-4 w-4" /> Sign out
          </button>
        )}
      </section>

      <p className="text-center text-[11px] text-slate-700">
        Gym Tracker · weights in kg · e1RM formulas preserved from your original spreadsheet
      </p>
    </div>
  );
}
