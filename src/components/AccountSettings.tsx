import { useEffect, useState, type FormEvent } from "react";
import { KeyRound, LogOut, Trash2, UserPen } from "lucide-react";
import { AuthError, api } from "../lib/api";
import type { AccountInfo } from "../lib/types";
import { rememberUser } from "../lib/lastUser";
import { useData } from "../state/store";

/** Mirrors the server's limits (netlify/lib/accounts.ts). */
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

type Msg = { kind: "ok" | "err"; text: string };

function errorText(e: unknown): string {
  if (e instanceof AuthError) return "Your session has expired — sign in again.";
  return e instanceof Error ? e.message : String(e);
}

function Feedback({ msg }: { msg: Msg | null }) {
  if (!msg) return null;
  return <p className={`text-xs ${msg.kind === "ok" ? "text-amber-300" : "text-red-300"}`}>{msg.text}</p>;
}

function ChangePassword({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [done, setDone] = useState(false);
  const ready = current.length > 0 && next.length > 0 && confirm.length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    if (next.length < MIN_PASSWORD) return setMsg({ kind: "err", text: `New password must be at least ${MIN_PASSWORD} characters.` });
    if (next.length > MAX_PASSWORD) return setMsg({ kind: "err", text: `New password must be at most ${MAX_PASSWORD} characters.` });
    if (next !== confirm) return setMsg({ kind: "err", text: "The two new passwords don't match." });
    if (next === current) return setMsg({ kind: "err", text: "The new password must be different from the current one." });
    setBusy(true);
    setMsg(null);
    try {
      await api.changePassword(current, next);
      setCurrent("");
      setNext("");
      setConfirm("");
      setDone(true);
      setMsg({ kind: "ok", text: "Password changed. You stay signed in here; other devices were signed out." });
    } catch (err) {
      setMsg({ kind: "err", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="mt-3 space-y-2 rounded-lg border border-line bg-black/20 p-3" onSubmit={submit}>
      <h3 className="text-xs font-semibold text-stone-300">Change password</h3>
      {!done && (
        <>
          <input
            className="field w-full"
            type="password"
            autoComplete="current-password"
            placeholder="Current password"
            aria-label="Current password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
          <input
            className="field w-full"
            type="password"
            autoComplete="new-password"
            placeholder={`New password (min. ${MIN_PASSWORD} characters)`}
            aria-label="New password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
          <input
            className="field w-full"
            type="password"
            autoComplete="new-password"
            placeholder="Repeat new password"
            aria-label="Repeat new password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </>
      )}
      <Feedback msg={msg} />
      <div className="flex gap-2">
        {!done && (
          <button className="btn-primary" type="submit" disabled={busy || !ready}>
            {busy ? "Saving…" : "Save password"}
          </button>
        )}
        <button className="btn-ghost" type="button" onClick={onClose} disabled={busy}>
          {done ? "Close" : "Cancel"}
        </button>
      </div>
    </form>
  );
}

function ChangeUsername({ current, onChanged, onClose }: { current: string; onChanged: () => Promise<void>; onClose: () => void }) {
  const [next, setNext] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [done, setDone] = useState(false);
  const ready = next.trim().length > 0 && password.length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    const name = next.trim().toLowerCase();
    if (!USERNAME_RE.test(name))
      return setMsg({
        kind: "err",
        text: "Usernames are 1–32 characters: lowercase letters, digits, dot, underscore or hyphen, starting with a letter or digit.",
      });
    if (name === current) return setMsg({ kind: "err", text: "That is already your username." });
    setBusy(true);
    setMsg(null);
    try {
      const { user } = await api.changeUsername(name, password);
      rememberUser(user.username);
      setPassword("");
      setNext("");
      setDone(true);
      setMsg({ kind: "ok", text: `Username changed to “${user.username}”. Your workouts came with it; other devices were signed out.` });
      await onChanged();
    } catch (err) {
      setMsg({ kind: "err", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="mt-3 space-y-2 rounded-lg border border-line bg-black/20 p-3" onSubmit={submit}>
      <h3 className="text-xs font-semibold text-stone-300">Change username</h3>
      {!done && (
        <>
          <input
            className="field w-full"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="New username"
            aria-label="New username"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
          <input
            className="field w-full"
            type="password"
            autoComplete="current-password"
            placeholder="Your password, to confirm"
            aria-label="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <p className="text-[11px] text-stone-600">
            Lowercase letters, digits, “.”, “_” or “-” (max 32). Your password stays the same.
          </p>
        </>
      )}
      <Feedback msg={msg} />
      <div className="flex gap-2">
        {!done && (
          <button className="btn-primary" type="submit" disabled={busy || !ready}>
            {busy ? "Saving…" : "Save username"}
          </button>
        )}
        <button className="btn-ghost" type="button" onClick={onClose} disabled={busy}>
          {done ? "Close" : "Cancel"}
        </button>
      </div>
    </form>
  );
}

function DeleteAccount({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.deleteAccount(password);
      window.location.href = "/"; // the server cleared the cookie; land on the sign-in screen
    } catch (err) {
      setMsg({ kind: "err", text: errorText(err) });
      setBusy(false);
    }
  }

  return (
    <form className="mt-3 space-y-2 rounded-lg border border-red-500/30 bg-red-500/5 p-3" onSubmit={submit}>
      <h3 className="text-xs font-semibold text-red-300">Delete account</h3>
      <p className="text-xs text-stone-400">
        This permanently deletes the account and all of its workouts, exercises and templates. It can't be
        undone — export a backup above first if you might want the data.
      </p>
      <input
        className="field w-full"
        type="password"
        autoComplete="current-password"
        placeholder="Enter your password to confirm"
        aria-label="Password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <Feedback msg={msg} />
      <div className="flex gap-2">
        <button className="btn-danger" type="submit" disabled={busy || !password}>
          <Trash2 className="h-4 w-4" /> {busy ? "Deleting…" : "Delete permanently"}
        </button>
        <button className="btn-ghost" type="button" onClick={onClose} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export default function AccountSettings() {
  const { data, reloadQuiet } = useData();
  const [info, setInfo] = useState<AccountInfo | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [panel, setPanel] = useState<"none" | "username" | "password" | "delete">("none");

  useEffect(() => {
    api
      .account()
      .then(setInfo)
      .catch(() => setLoadFailed(true));
  }, []);

  /** After a rename: show the new name here and everywhere else the app displays it. */
  async function refreshAfterRename() {
    await reloadQuiet();
    setInfo(await api.account().catch(() => null));
  }

  /** Clears the session cookie, then reloads so the app lands on the sign-in screen. */
  async function signOut() {
    await api.logout();
    window.location.href = "/";
  }

  const username = info?.username ?? data?.user?.username ?? "…";
  const owner = info?.owner ?? data?.user?.owner;

  return (
    <section className="card p-4">
      <h2 className="text-sm font-semibold text-white">Account</h2>
      <p className="text-xs text-stone-500">
        Signed in as <span className="font-medium text-stone-300">{username}</span>
        {owner ? " · owner of this tracker" : ""}. Your workouts are stored in the cloud and other accounts never
        see them.{" "}
        {owner
          ? "As the owner, you can download a read-only backup of every account (above)."
          : "The tracker's owner can download a read-only backup of them, so they can be restored if you ever lose access."}
      </p>

      <div className="mt-3 flex flex-wrap gap-2">
        {info?.canChangeUsername && (
          <button
            className="btn-ghost"
            onClick={() => setPanel(panel === "username" ? "none" : "username")}
            aria-expanded={panel === "username"}
          >
            <UserPen className="h-4 w-4" /> Change username
          </button>
        )}
        {info?.canChangePassword && (
          <button
            className="btn-ghost"
            onClick={() => setPanel(panel === "password" ? "none" : "password")}
            aria-expanded={panel === "password"}
          >
            <KeyRound className="h-4 w-4" /> Change password
          </button>
        )}
        <button className="btn-danger" onClick={() => void signOut()}>
          <LogOut className="h-4 w-4" /> Sign out
        </button>
      </div>

      {panel === "username" && (
        <ChangeUsername current={username} onChanged={refreshAfterRename} onClose={() => setPanel("none")} />
      )}
      {panel === "password" && <ChangePassword onClose={() => setPanel("none")} />}

      {info && !info.canChangePassword && (
        <p className="mt-3 text-xs text-stone-500">
          Changing the username or password isn't available on this server right now (it needs Netlify Database).
        </p>
      )}
      {loadFailed && !info && (
        <p className="mt-3 text-xs text-stone-500">Couldn't load account options. Reload the page to try again.</p>
      )}

      {info?.canDelete && (
        <div className="mt-5 border-t border-line pt-3">
          {panel !== "delete" && (
            <button className="text-xs text-red-300/80 hover:text-red-300" onClick={() => setPanel("delete")}>
              Delete this account…
            </button>
          )}
          {panel === "delete" && <DeleteAccount onClose={() => setPanel("none")} />}
        </div>
      )}
      {info && !info.canDelete && (
        <p className="mt-3 text-[11px] text-stone-600">
          This account is defined in the server's configuration, so it can't be deleted from the app.
        </p>
      )}
    </section>
  );
}
