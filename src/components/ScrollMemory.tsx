import { useEffect, useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router-dom";

/**
 * Each tab remembers how far it was scrolled and goes back to that spot when you return to it
 * (the page is one long document, so without this every tab would inherit the previous tab's
 * scroll position). Detail pages open at the top. Positions are kept for the browser session, so
 * a reload keeps them too.
 */

const TABS = new Set(["/", "/log", "/history", "/exercises", "/settings"]);
const STORE = "gym.scroll";
/** Give up looking for the saved spot after this many animation frames (~0.75 s). */
const MAX_FRAMES = 45;

function load(): Record<string, number> {
  try {
    const raw = JSON.parse(sessionStorage.getItem(STORE) ?? "{}") as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "number" && v >= 0) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export default function ScrollMemory() {
  const { pathname } = useLocation();
  const saved = useRef<Record<string, number>>(load());
  const current = useRef(pathname);
  /** True while scrolling back to a saved spot: those scroll events aren't the user's. */
  const restoring = useRef(false);

  useEffect(() => {
    // The browser would otherwise guess; this does it per tab.
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
    const onScroll = () => {
      if (!restoring.current && TABS.has(current.current)) saved.current[current.current] = window.scrollY;
    };
    const persist = () => {
      try {
        sessionStorage.setItem(STORE, JSON.stringify(saved.current));
      } catch {
        /* private mode: positions last until the page is closed */
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", persist);
    document.addEventListener("visibilitychange", persist);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", persist);
      document.removeEventListener("visibilitychange", persist);
    };
  }, []);

  useLayoutEffect(() => {
    current.current = pathname;
    const target = TABS.has(pathname) ? (saved.current[pathname] ?? 0) : 0;
    if (target <= 0) {
      window.scrollTo(0, 0);
      return;
    }
    // The page may still be filling in (a workout loads a moment after it opens), so keep
    // trying until it is tall enough to reach the saved spot, unless you start scrolling yourself.
    restoring.current = true;
    let frame = 0;
    let tries = 0;
    const stop = () => {
      restoring.current = false;
      cancelAnimationFrame(frame);
      for (const e of ["touchstart", "wheel", "mousedown", "keydown"]) window.removeEventListener(e, stop);
    };
    for (const e of ["touchstart", "wheel", "mousedown", "keydown"]) window.addEventListener(e, stop, { passive: true });
    const step = () => {
      window.scrollTo(0, target);
      if (Math.abs(window.scrollY - target) <= 1 || ++tries >= MAX_FRAMES) {
        stop();
        return;
      }
      frame = requestAnimationFrame(step);
    };
    step();
    return stop;
  }, [pathname]);

  return null;
}
