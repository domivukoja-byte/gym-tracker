import { useEffect, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import { AuthError, api } from "../lib/api";
import { download } from "../lib/download";
import { fmtDate, todayISO } from "../lib/fitness";
import type { AccountBackupInfo } from "../lib/types";

function errorText(e: unknown): string {
  if (e instanceof AuthError) return "Your session has expired — sign in again.";
  return e instanceof Error ? e.message : String(e);
}

function summary(a: AccountBackupInfo): string {
  if (a.status === "unreadable") return "saved data can't be read";
  if (a.status === "empty") return "hasn't opened the app yet";
  if (a.sessions === 0) return "no workouts yet";
  const last = a.lastSession ? ` · last ${fmtDate(a.lastSession, { day: "numeric", month: "short", year: "numeric" })}` : "";
  return `${a.sessions} ${a.sessions === 1 ? "session" : "sessions"}${last}`;
}

/**
 * Owner only: a read-only backup of every account, for when someone loses access to theirs.
 * The server refuses these requests for anyone else, so hiding the card is only cosmetic.
 */
export default function AdminBackups() {
  const [accounts, setAccounts] = useState<AccountBackupInfo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      setAccounts((await api.accountBackups()).accounts);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function save(username: string) {
    setSaving(username);
    setError(null);
    try {
      const backup = await api.accountBackup(username);
      download(`${username}-backup-${todayISO()}.json`, "application/json", JSON.stringify(backup, null, 1));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(null);
    }
  }

  return (
    <section className="card p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">Backups of every account</h2>
          <p className="mb-3 text-xs text-stone-500">
            Only you, as the owner, see this. Downloads are read-only copies — nothing here changes anyone's
            workouts. If someone loses access, send them their file: after they create a new account, Settings →
            Import workouts restores it.
          </p>
        </div>
        <button className="btn-ghost shrink-0" onClick={() => void load()} disabled={loading} aria-label="Refresh the list">
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {accounts && accounts.length > 0 && (
        <ul className="divide-y divide-line/60">
          {accounts.map((a) => (
            <li key={a.username} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm text-stone-200">
                  {a.username}
                  {a.owner && <span className="text-stone-500"> · you</span>}
                </p>
                <p className="text-[11px] text-stone-500">{summary(a)}</p>
              </div>
              <button
                className="btn-ghost shrink-0"
                onClick={() => void save(a.username)}
                disabled={a.status !== "saved" || saving !== null}
                aria-label={`Download the backup of ${a.username}`}
              >
                <Download className="h-4 w-4" /> {saving === a.username ? "Saving…" : "JSON"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {accounts && accounts.length === 0 && <p className="text-xs text-stone-500">No accounts found.</p>}
      {!accounts && loading && <p className="text-xs text-stone-500">Loading accounts…</p>}
      {error && <p className="mt-2 text-xs text-red-300">{error}</p>}
    </section>
  );
}
