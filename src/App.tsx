import { useState, type FormEvent } from "react";
import { Route, Routes } from "react-router-dom";
import { Dumbbell } from "lucide-react";
import { api } from "./lib/api";
import { DataProvider, useData } from "./state/store";
import Nav from "./components/Nav";
import { RestTimerBar, RestTimerProvider, useRestTimer } from "./components/RestTimer";
import Dashboard from "./pages/Dashboard";
import LogWorkout from "./pages/LogWorkout";
import History, { SessionDetail } from "./pages/History";
import Exercises from "./pages/Exercises";
import Settings from "./pages/Settings";

/** Last username used on this device, so returning here only asks for a password. */
const LAST_USER = "gt_last_user";

function lastUser(): string {
  try {
    return localStorage.getItem(LAST_USER) ?? "";
  } catch {
    return "";
  }
}

function SignIn() {
  const { reload } = useData();
  const [username, setUsername] = useState(lastUser);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = username.trim().length > 0 && password.length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const who = await api.login(username.trim(), password);
      try {
        localStorage.setItem(LAST_USER, who.username);
      } catch {
        /* private mode — the app just asks for the name next time */
      }
      setPassword("");
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-6 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-emerald-500/15 text-emerald-400">
        <Dumbbell className="h-8 w-8" />
      </div>
      <div>
        <h1 className="text-2xl font-bold text-white">Gym Tracker</h1>
        <p className="mt-1 max-w-sm text-sm text-slate-400">
          Your workouts, sets and 1RM progress — synced to the cloud.
        </p>
      </div>
      <form className="flex w-full max-w-xs flex-col gap-2" onSubmit={submit}>
        <label className="text-left text-xs text-slate-500" htmlFor="username">
          Username
        </label>
        <input
          id="username"
          className="field w-full"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoFocus={!username}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
        <label className="text-left text-xs text-slate-500" htmlFor="password">
          Password
        </label>
        <input
          id="password"
          className="field w-full"
          type="password"
          autoComplete="current-password"
          autoFocus={username.length > 0}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button className="btn-primary mt-1 px-5 py-3 text-base" type="submit" disabled={busy || !ready}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        {error && <p className="text-xs text-red-300">{error}</p>}
      </form>
    </div>
  );
}

function Splash() {
  return (
    <div className="flex min-h-dvh items-center justify-center">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-line border-t-emerald-400" />
    </div>
  );
}

function Shell() {
  const { loading, needsAuth, error, reload } = useData();
  useRestTimer(); // start the timer ticker for the whole app

  if (loading) return <Splash />;
  if (needsAuth) return <SignIn />;

  return (
    <div className="min-h-dvh">
      <Nav />
      <main className="mx-auto w-full max-w-5xl px-4 pb-28 pt-4 lg:ml-60 lg:pb-10 lg:pl-6 lg:pr-6">
        {error && (
          <div className="mb-4 flex items-center justify-between rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">
            <span>Failed to load data: {error}</span>
            <button className="btn-ghost" onClick={() => void reload()}>
              Retry
            </button>
          </div>
        )}
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/log" element={<LogWorkout />} />
          <Route path="/history" element={<History />} />
          <Route path="/history/:date" element={<SessionDetail />} />
          <Route path="/exercises" element={<Exercises />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<Dashboard />} />
        </Routes>
      </main>
      <RestTimerBar />
    </div>
  );
}

export default function App() {
  return (
    <DataProvider>
      <RestTimerProvider>
        <Shell />
      </RestTimerProvider>
    </DataProvider>
  );
}
