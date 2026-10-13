import { Route, Routes } from "react-router-dom";
import { Dumbbell } from "lucide-react";
import { DataProvider, useData } from "./state/store";
import Nav from "./components/Nav";
import { RestTimerBar, RestTimerProvider, useRestTimer } from "./components/RestTimer";
import Dashboard from "./pages/Dashboard";
import LogWorkout from "./pages/LogWorkout";
import History, { SessionDetail } from "./pages/History";
import Exercises from "./pages/Exercises";
import Settings from "./pages/Settings";

function SignIn() {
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
      <a className="btn-primary px-5 py-3 text-base" href="/auth/freebuff/signin?returnTo=/">
        Sign in with Freebuff
      </a>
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
