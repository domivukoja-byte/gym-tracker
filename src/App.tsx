import { useEffect, useState, type FormEvent } from "react";
import { Route, Routes } from "react-router-dom";
import { Dumbbell } from "lucide-react";
import { api } from "./lib/api";
import { DataProvider, useData } from "./state/store";
import Nav from "./components/Nav";
import ScrollMemory from "./components/ScrollMemory";
import SwipeNav from "./components/SwipeNav";
import { RestTimerBar, RestTimerProvider, useRestTimer } from "./components/RestTimer";
import Dashboard from "./pages/Dashboard";
import LogWorkout from "./pages/LogWorkout";
import History, { SessionDetail } from "./pages/History";
import Exercises from "./pages/Exercises";
import Settings from "./pages/Settings";
import Nutrition from "./pages/Nutrition";
import { lastUser, rememberUser } from "./lib/lastUser";

/** Mirrors the server's rules (netlify/lib/accounts.ts) so mistakes are caught before a round trip. */
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

function SignIn() {
  const { reload } = useData();
  const [mode, setMode] = useState<"signin" | "register">("signin");
  const [canRegister, setCanRegister] = useState(false);
  const [username, setUsername] = useState(lastUser);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const registering = mode === "register";
  const ready =
    username.trim().length > 0 && password.length > 0 && (!registering || confirm.length > 0);

  // Only offer sign-up when the server says it is available (database present, not switched off).
  useEffect(() => {
    let live = true;
    void api.authInfo().then((info) => {
      if (live) setCanRegister(info.registration);
    });
    return () => {
      live = false;
    };
  }, []);

  function switchMode(next: "signin" | "register") {
    setMode(next);
    setUsername(next === "register" ? "" : lastUser());
    setPassword("");
    setConfirm("");
    setError(null);
  }

  /** Client-side check for sign-up; sign-in is left to the server. */
  function signUpProblem(name: string): string | null {
    if (!USERNAME_RE.test(name))
      return "Usernames are 1–32 characters: lowercase letters, digits, dot, underscore or hyphen, starting with a letter or digit.";
    if (password.length < MIN_PASSWORD) return `Password must be at least ${MIN_PASSWORD} characters.`;
    if (password.length > MAX_PASSWORD) return `Password must be at most ${MAX_PASSWORD} characters.`;
    if (password !== confirm) return "The two passwords don't match.";
    return null;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    const name = username.trim().toLowerCase();
    if (registering) {
      const bad = signUpProblem(name);
      if (bad) {
        setError(bad);
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      const who = registering ? await api.register(name, password) : await api.login(username.trim(), password);
      rememberUser(who.username);
      setPassword("");
      setConfirm("");
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-6 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-400">
        <Dumbbell className="h-8 w-8" />
      </div>
      <div>
        <h1 className="text-2xl font-bold text-white">Gym Tracker</h1>
        <p className="mt-1 max-w-sm text-sm text-stone-400">
          {registering
            ? "Create an account — other users never see your workouts (the tracker's owner can download a backup copy for you)."
            : "Your workouts, sets and 1RM progress — synced to the cloud."}
        </p>
      </div>
      <form className="flex w-full max-w-xs flex-col gap-2" onSubmit={submit}>
        <label className="text-left text-xs text-stone-500" htmlFor="username">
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
        <label className="text-left text-xs text-stone-500" htmlFor="password">
          Password
        </label>
        <input
          id="password"
          className="field w-full"
          type="password"
          autoComplete={registering ? "new-password" : "current-password"}
          autoFocus={username.length > 0}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {registering && (
          <>
            <label className="text-left text-xs text-stone-500" htmlFor="confirm">
              Repeat password
            </label>
            <input
              id="confirm"
              className="field w-full"
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
            <p className="text-left text-[11px] text-stone-600">
              Username: lowercase letters, digits, “.”, “_” or “-” (max 32). Password: at least {MIN_PASSWORD}{" "}
              characters.
            </p>
          </>
        )}
        <button className="btn-primary mt-1 px-5 py-3 text-base" type="submit" disabled={busy || !ready}>
          {registering ? (busy ? "Creating account…" : "Create account") : busy ? "Signing in…" : "Sign in"}
        </button>
        {error && <p className="text-xs text-red-300">{error}</p>}
      </form>
      {(canRegister || registering) && (
        <p className="text-sm text-stone-500">
          {registering ? "Already have an account?" : "New here?"}{" "}
          <button
            type="button"
            className="font-medium text-amber-400 hover:text-amber-300"
            onClick={() => switchMode(registering ? "signin" : "register")}
          >
            {registering ? "Sign in" : "Create an account"}
          </button>
        </p>
      )}
    </div>
  );
}

function Splash() {
  return (
    <div className="flex min-h-dvh items-center justify-center">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-line border-t-amber-400" />
    </div>
  );
}

function Shell() {
  const { loading, needsAuth, error, reload } = useData();
  const timer = useRestTimer(); // also starts the timer ticker for the whole app
  // The timer floats above the bottom of the screen; while it is showing, leave room
  // under the page so the last buttons (like "Add exercise") can be scrolled clear of it.
  const timerShown = timer.remaining > 0 || timer.finished;

  if (loading) return <Splash />;
  if (needsAuth) return <SignIn />;

  return (
    <div className="min-h-dvh">
      <ScrollMemory />
      <SwipeNav />
      <Nav />
      <main
        className={`mx-auto w-full max-w-5xl px-4 pt-4 lg:ml-60 lg:pl-6 lg:pr-6 ${
          timerShown ? "pb-52 lg:pb-40" : "pb-28 lg:pb-10"
        }`}
      >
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
          <Route path="/nutrition" element={<Nutrition />} />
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
