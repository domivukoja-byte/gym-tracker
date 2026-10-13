import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Pause, Play, Plus, X } from "lucide-react";

const KEY = "gym.restSeconds";

export function defaultRestSeconds(): number {
  const n = Number(localStorage.getItem(KEY));
  return Number.isFinite(n) && n >= 15 && n <= 600 ? n : 120;
}
export function setDefaultRestSeconds(sec: number) {
  localStorage.setItem(KEY, String(sec));
}

interface RestCtx {
  remaining: number;
  running: boolean;
  /** Restart the rest countdown (e.g. right after a set is completed). */
  start: (seconds?: number) => void;
  stop: () => void;
  toggle: () => void;
  add: (sec: number) => void;
}

const Ctx = createContext<RestCtx | null>(null);

export function useRestTimer(): RestCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useRestTimer outside provider");
  return v;
}

export function RestTimerProvider({ children }: { children: ReactNode }) {
  const [remaining, setRemaining] = useState(0);
  const [running, setRunning] = useState(false);
  const tick = useRef<number | null>(null);

  useEffect(() => {
    if (!running) return;
    tick.current = window.setInterval(() => {
      setRemaining((r) => {
        if (r <= 1) {
          setRunning(false);
          return 0;
        }
        return r - 1;
      });
    }, 1000);
    return () => {
      if (tick.current) window.clearInterval(tick.current);
    };
  }, [running]);

  const start = useCallback((seconds?: number) => {
    setRemaining(seconds ?? defaultRestSeconds());
    setRunning(true);
  }, []);
  const stop = useCallback(() => {
    setRemaining(0);
    setRunning(false);
  }, []);
  const toggle = useCallback(() => setRunning((r) => !r), []);
  const add = useCallback((sec: number) => setRemaining((r) => Math.max(0, r + sec)), []);

  const value = useMemo(
    () => ({ remaining, running, start, stop, toggle, add }),
    [remaining, running, start, stop, toggle, add],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function RestTimerBar() {
  const { remaining, running, stop, toggle, add } = useRestTimer();
  if (remaining <= 0) return null;
  const mm = Math.floor(remaining / 60);
  const ss = remaining % 60;
  const done = !running;
  return (
    <div className="fixed inset-x-0 bottom-16 z-40 flex justify-center px-4 lg:bottom-6 lg:left-60">
      <div
        className={[
          "flex items-center gap-3 rounded-full border px-4 py-2.5 shadow-xl backdrop-blur",
          done
            ? "border-emerald-500/50 bg-emerald-500/20 text-emerald-200"
            : "border-line bg-panel/95 text-slate-100",
        ].join(" ")}
      >
        <span className="font-mono text-lg font-bold tabular-nums">
          {mm}:{String(ss).padStart(2, "0")}
        </span>
        <span className="text-xs text-slate-400">{done ? "Rest done — go!" : "Rest"}</span>
        <div className="flex items-center gap-1">
          <button className="rounded-lg p-1.5 hover:bg-white/10" onClick={() => add(15)} aria-label="Add 15 seconds">
            <Plus className="h-4 w-4" />
          </button>
          <button className="rounded-lg p-1.5 hover:bg-white/10" onClick={toggle} aria-label={running ? "Pause" : "Resume"}>
            {running ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </button>
          <button className="rounded-lg p-1.5 hover:bg-white/10" onClick={stop} aria-label="Skip rest">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
