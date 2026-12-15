import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { TAB_PATHS } from "./Nav";

/**
 * Swipe left / right on a tab's page to go to the next / previous tab, as in most phone apps —
 * the same as tapping that tab in the bottom bar. Nothing moves on screen until the tab changes.
 *
 * A swipe doesn't switch tabs when it starts on something that has its own use for a sideways
 * drag: a text field or dropdown, the 1RM chart, anything fixed on screen (pop-ups, the bottom
 * bar, the rest timer), or a strip that scrolls sideways (the calendar) — the strip only hands
 * the swipe on once it is already scrolled to its end. Detail pages (one session in History)
 * don't switch either. There is no wrap-around: Dashboard is first, Settings last.
 */

/** Sideways travel needed, in CSS pixels. */
const MIN_DISTANCE = 60;
/** Up/down movement allowed, as a share of the sideways travel (keeps page scrolling safe). */
const MAX_SLOPE = 0.5;
/** A slower drag than this is a press-and-drag (e.g. selecting text), not a swipe. */
const MAX_DURATION_MS = 1000;

interface Gesture {
  x: number;
  y: number;
  t: number;
  /** Furthest the finger got from the start, up or down. */
  maxDy: number;
  /** Sideways-scrolling strips under the finger, and where each was scrolled to at the start. */
  scrollers: { el: HTMLElement; left: number }[];
  /** Selected text at the start — a swipe that ends with other text selected was selecting it. */
  selection: string;
}

/** True for places where a sideways drag already means something. */
function ownsSidewaysDrag(target: EventTarget | null): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== document.body; el = el.parentElement) {
    if (el.matches("input, textarea, select, .recharts-wrapper")) return true;
    if (el instanceof HTMLElement && el.isContentEditable) return true;
    if (getComputedStyle(el).position === "fixed") return true;
  }
  return false;
}

function sidewaysScrollers(target: EventTarget | null): { el: HTMLElement; left: number }[] {
  const out: { el: HTMLElement; left: number }[] = [];
  for (let el = target instanceof HTMLElement ? target : null; el && el !== document.body; el = el.parentElement) {
    const { overflowX } = getComputedStyle(el);
    if ((overflowX === "auto" || overflowX === "scroll") && el.scrollWidth > el.clientWidth + 1)
      out.push({ el, left: el.scrollLeft });
  }
  return out;
}

const selectedText = (): string => window.getSelection()?.toString() ?? "";

export default function SwipeNav() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const path = useRef(pathname);
  const go = useRef(navigate);
  path.current = pathname;
  go.current = navigate;

  useEffect(() => {
    let gesture: Gesture | null = null;

    const onStart = (e: TouchEvent) => {
      gesture = null;
      if (e.touches.length !== 1 || !TAB_PATHS.includes(path.current) || ownsSidewaysDrag(e.target)) return;
      const t = e.touches[0];
      gesture = {
        x: t.clientX,
        y: t.clientY,
        t: Date.now(),
        maxDy: 0,
        scrollers: sidewaysScrollers(e.target),
        selection: selectedText(),
      };
    };

    const onMove = (e: TouchEvent) => {
      if (!gesture) return;
      if (e.touches.length !== 1) {
        gesture = null; // a second finger: pinch-zoom, not a swipe
        return;
      }
      gesture.maxDy = Math.max(gesture.maxDy, Math.abs(e.touches[0].clientY - gesture.y));
    };

    const onEnd = (e: TouchEvent) => {
      const g = gesture;
      gesture = null;
      if (!g || e.touches.length > 0 || e.changedTouches.length !== 1) return;
      const end = e.changedTouches[0];
      const dx = end.clientX - g.x;
      const dy = Math.max(g.maxDy, Math.abs(end.clientY - g.y));
      if (Date.now() - g.t > MAX_DURATION_MS) return;
      if (Math.abs(dx) < MIN_DISTANCE || dy > Math.abs(dx) * MAX_SLOPE) return;
      // The calendar (or another sideways strip) scrolled: the swipe was for it.
      if (g.scrollers.some((s) => Math.abs(s.el.scrollLeft - s.left) >= 1)) return;
      const sel = selectedText();
      if (sel && sel !== g.selection) return; // the finger was selecting text (clearing a selection is fine)

      const here = TAB_PATHS.indexOf(path.current);
      if (here < 0) return;
      const next = here + (dx < 0 ? 1 : -1); // finger moves left → the tab on the right
      if (next >= 0 && next < TAB_PATHS.length) go.current(TAB_PATHS[next]);
    };

    const onCancel = () => {
      gesture = null;
    };

    // Passive: listening never delays or blocks scrolling.
    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: true });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", onCancel, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onCancel);
    };
  }, []);

  return null;
}
