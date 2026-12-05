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
import { Pause, Play, X } from "lucide-react";
import { api } from "../lib/api";

const KEY = "gym.restSeconds";

export function defaultRestSeconds(): number {
  const n = Number(localStorage.getItem(KEY));
  return Number.isFinite(n) && n >= 15 && n <= 600 ? n : 120;
}
export function setDefaultRestSeconds(sec: number) {
  localStorage.setItem(KEY, String(sec));
}

/* ---------------- sound ----------------
 *
 * Two ways to alert you at 10 s left and at 0:
 *
 * 1. Notifications from the local server (Termux:API). They work with the
 *    screen off and, being notifications rather than audio playback, don't make
 *    Android pause your music. When the server says it will do this
 *    (`alerts: true`), the page stays quiet.
 * 2. Otherwise (e.g. on Netlify) the page makes short beeps itself, but only
 *    while it is on screen. These are synthesised with Web Audio, which, unlike
 *    an <audio> element, doesn't take over the phone's audio from other apps.
 */

let audio: AudioContext | null = null;

/** Browsers only allow sound after a tap, so this is called from taps. */
function unlockAudio() {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    audio ??= new AC();
    if (audio.state === "suspended") void audio.resume();
  } catch {
    /* no sound — the timer still works */
  }
}

function beep(freq: number, delay: number, length: number) {
  const ctx = audio;
  if (!ctx || ctx.state !== "running") return;
  const t0 = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(0.4, t0 + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + length + 0.05);
}

/** One short, low beep: 10 seconds of rest left. */
const playWarning = () => beep(660, 0, 0.18);
/** Two quick, higher beeps: rest is over. */
const playDone = () => {
  beep(880, 0, 0.16);
  beep(1175, 0.24, 0.28);
};

const WARN_AT = 10;

/* ---------------- timer ----------------
 *
 * The countdown is a point in real time (`endAt`, from Date.now()), never a
 * counter that is decremented once a second: a page that is frozen with the
 * screen off simply finds the right answer when it wakes up. The running timer
 * is also saved, so reloading the page, or Android discarding the tab,
 * doesn't lose it.
 */

const SAVED = "gym.restTimer";
const DONE_BANNER_MS = 20_000;

interface Saved {
  running: boolean;
  endAt: number;
  left: number;
}

function save(state: Saved | null) {
  try {
    if (state) localStorage.setItem(SAVED, JSON.stringify(state));
    else localStorage.removeItem(SAVED);
  } catch {
    /* private mode: the timer just won't survive a reload */
  }
}

function load(): Saved | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SAVED) ?? "null") as Partial<Saved> | null;
    if (!raw || typeof raw.endAt !== "number" || typeof raw.left !== "number") return null;
    return { running: raw.running === true, endAt: raw.endAt, left: raw.left };
  } catch {
    return null;
  }
}

const secondsUntil = (endAt: number) => Math.max(0, Math.ceil((endAt - Date.now()) / 1000));

interface RestCtx {
  /** Whole seconds left (0 once finished). */
  remaining: number;
  running: boolean;
  /** True from the moment the countdown reaches 0 until dismissed. */
  finished: boolean;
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
  // Pick up a timer that was running when the page was last closed or discarded.
  const [initial] = useState(() => {
    const s = load();
    if (!s) return { remaining: 0, running: false, endAt: 0 };
    if (s.running) {
      const rem = secondsUntil(s.endAt);
      if (rem > 0) return { remaining: rem, running: true, endAt: s.endAt };
      save(null);
      return { remaining: 0, running: false, endAt: 0 };
    }
    return s.left > 0 ? { remaining: s.left, running: false, endAt: 0 } : { remaining: 0, running: false, endAt: 0 };
  });
  const [remaining, setRemaining] = useState(initial.remaining);
  const [running, setRunning] = useState(initial.running);
  const [finished, setFinished] = useState(false);
  const endAt = useRef(initial.endAt);
  const shown = useRef(initial.remaining);
  /** True when the server has taken over the alerts (see "sound" above). */
  const serverAlerts = useRef(false);

  /** Tell the server about the new end time (`null` = nothing to alert any more). */
  const syncServer = useCallback((seconds: number | null) => {
    const call = seconds === null ? api.cancelRestAlerts() : api.scheduleRestAlerts(seconds);
    void call
      .then((r) => {
        serverAlerts.current = r.alerts;
      })
      .catch(() => {
        serverAlerts.current = false;
      });
  }, []);

  /** Page beeps, used only when the server isn't alerting and the page is on screen. */
  const localBeep = useCallback((play: () => void) => {
    if (!serverAlerts.current && document.visibilityState === "visible") play();
  }, []);

  useEffect(() => {
    if (!running) return;
    const tick = () => {
      const rem = secondsUntil(endAt.current);
      if (rem === shown.current) return;
      const prev = shown.current;
      shown.current = rem;
      setRemaining(rem);
      if (rem > 0) {
        if (prev > WARN_AT && rem <= WARN_AT) localBeep(playWarning);
        return;
      }
      setRunning(false);
      setFinished(true);
      save(null);
      // A beep that is long overdue (the screen was off) would only confuse.
      if (Date.now() - endAt.current < 5000) localBeep(playDone);
    };
    tick();
    const id = window.setInterval(tick, 250);
    // Catch up the moment the screen comes back on, without waiting for the next tick.
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("pageshow", tick);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("pageshow", tick);
      window.removeEventListener("focus", tick);
    };
  }, [running, localBeep]);

  useEffect(() => {
    if (!finished) return;
    const id = window.setTimeout(() => setFinished(false), DONE_BANNER_MS);
    return () => window.clearTimeout(id);
  }, [finished]);

  // A timer restored after a reload: re-confirm with the server, and allow beeps from the first tap.
  useEffect(() => {
    if (initial.running) syncServer(initial.remaining);
    const onTap = () => unlockAudio();
    window.addEventListener("pointerdown", onTap, { once: true });
    return () => window.removeEventListener("pointerdown", onTap);
  }, [initial, syncServer]);

  const start = useCallback(
    (seconds?: number) => {
      unlockAudio();
      const s = Math.max(1, Math.round(seconds ?? defaultRestSeconds()));
      shown.current = s;
      endAt.current = Date.now() + s * 1000;
      save({ running: true, endAt: endAt.current, left: s });
      syncServer(s);
      setRemaining(s);
      setFinished(false);
      setRunning(true);
    },
    [syncServer],
  );

  const stop = useCallback(() => {
    shown.current = 0;
    save(null);
    syncServer(null);
    setRemaining(0);
    setRunning(false);
    setFinished(false);
  }, [syncServer]);

  const toggle = useCallback(() => {
    unlockAudio();
    if (running) {
      const rem = Math.max(1, secondsUntil(endAt.current));
      shown.current = rem;
      save({ running: false, endAt: 0, left: rem });
      syncServer(null);
      setRemaining(rem);
      setRunning(false);
    } else if (shown.current > 0) {
      endAt.current = Date.now() + shown.current * 1000;
      save({ running: true, endAt: endAt.current, left: shown.current });
      syncServer(shown.current);
      setRunning(true);
    }
  }, [running, syncServer]);

  const add = useCallback(
    (sec: number) => {
      unlockAudio();
      if (finished) return start(sec); // after "rest done", +15 s means "a bit more rest"
      if (running) {
        endAt.current += sec * 1000;
        const rem = Math.max(1, secondsUntil(endAt.current));
        shown.current = rem;
        save({ running: true, endAt: endAt.current, left: rem });
        syncServer(rem); // the alerts move with the new end time
        setRemaining(rem);
      } else {
        const rem = Math.max(1, shown.current + sec);
        shown.current = rem;
        save({ running: false, endAt: 0, left: rem });
        setRemaining(rem);
      }
    },
    [finished, running, start, syncServer],
  );

  const value = useMemo(
    () => ({ remaining, running, finished, start, stop, toggle, add }),
    [remaining, running, finished, start, stop, toggle, add],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function RestTimerBar() {
  const { remaining, running, finished, stop, toggle, add } = useRestTimer();
  if (remaining <= 0 && !finished) return null;
  const mm = Math.floor(remaining / 60);
  const ss = remaining % 60;
  const paused = !running && !finished;
  const urgent = running && remaining <= WARN_AT;
  const tone = finished
    ? "border-amber-400/70 bg-amber-400/20 text-amber-100"
    : urgent
      ? "border-orange-500/60 bg-orange-500/15 text-orange-200"
      : "border-line bg-panel/95 text-stone-100";
  const label = finished ? "Rest done — go!" : paused ? "Paused" : "Rest";
  const button = "flex h-12 items-center justify-center rounded-2xl bg-white/10 text-sm font-semibold active:bg-white/20";
  return (
    <div className="fixed inset-x-0 bottom-16 z-40 flex justify-center px-3 lg:bottom-6 lg:left-60">
      <div
        className={`flex w-full max-w-md items-center gap-3 rounded-3xl border px-5 py-3.5 shadow-2xl backdrop-blur ${tone}`}
        role="timer"
        aria-live="off"
      >
        <div className="flex flex-col leading-none">
          <span className="font-mono text-5xl font-bold tabular-nums">
            {mm}:{String(ss).padStart(2, "0")}
          </span>
          <span className="mt-1.5 text-sm font-medium opacity-80">{label}</span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <button className={`${button} px-3`} onClick={() => add(15)} aria-label="Add 15 seconds">
            +15s
          </button>
          {!finished && (
            <button className={`${button} w-12`} onClick={toggle} aria-label={running ? "Pause" : "Resume"}>
              {running ? <Pause className="h-6 w-6" /> : <Play className="h-6 w-6" />}
            </button>
          )}
          <button className={`${button} w-12`} onClick={stop} aria-label={finished ? "Dismiss" : "Skip rest"}>
            <X className="h-6 w-6" />
          </button>
        </div>
      </div>
    </div>
  );
}
