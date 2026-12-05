/**
 * Rest-timer alerts as Android notifications (Termux).
 *
 * A web page can't make a sound while the phone's screen is off, and playing
 * audio from the page makes Android pause your music. A notification does
 * neither: the local server, which keeps running in Termux, posts one at
 * "10 seconds left" and one when the rest is over (each 3 s early, to allow for
 * the time a notification takes to appear), using Termux:API's
 * `termux-notification`. Android plays its normal notification sound for it and
 * music apps carry on (they may dip for a moment).
 *
 * Only a long-running local server can do this, so it is on only when
 * REST_ALERTS=termux (set by `npm run dev:netlify` when `termux-notification`
 * exists). On Netlify, which is stateless, the endpoints just say "no" and the
 * page beeps for itself while it is open.
 */

import { execFile } from "node:child_process";

const NOTIFICATION_ID = "gym-rest";
/** A notification takes about this long to reach the screen, so each is sent this many seconds early. */
const LEAD_SECONDS = 3;
/** Milliseconds per "second" — only the tests change this, to run quickly. */
const msPerSecond = (): number => Number(process.env.REST_ALERTS_MS_PER_SECOND) || 1000;

export const restAlertsAvailable = (): boolean => process.env.REST_ALERTS === "termux";

const pending = new Map<string, NodeJS.Timeout[]>();

function run(command: string, args: string[]): void {
  // No shell, fixed arguments, and a timeout in case Termux:API isn't installed.
  execFile(command, args, { timeout: 10_000 }, () => undefined);
}

function notify(content: string, vibrate: string): void {
  run("termux-notification", [
    "--id",
    NOTIFICATION_ID,
    "--title",
    "Gym Tracker",
    "--content",
    content,
    "--sound",
    "--vibrate",
    vibrate,
    "--priority",
    "high",
  ]);
}

const clearNotification = (): void => run("termux-notification-remove", [NOTIFICATION_ID]);

function clearTimers(user: string): void {
  for (const t of pending.get(user) ?? []) clearTimeout(t);
  pending.delete(user);
}

/**
 * (Re)start the alerts for `user`: a warning for 10 s left (if there is that long) and one for the end,
 * each sent LEAD_SECONDS early — so 13 s and 3 s before the end — to arrive on time.
 */
export function scheduleRest(user: string, seconds: number): void {
  clearTimers(user);
  const ms = msPerSecond();
  const at = (secondsFromNow: number) => Math.max(0, secondsFromNow) * ms;
  const timers: NodeJS.Timeout[] = [];
  if (seconds > 10)
    timers.push(setTimeout(() => notify("10 seconds left", "150"), at(seconds - 10 - LEAD_SECONDS)));
  timers.push(setTimeout(() => notify("Rest done — go!", "300,150,300"), at(seconds - LEAD_SECONDS)));
  // Tidy up the notification a little while after the rest is over.
  timers.push(setTimeout(clearNotification, (seconds + 25) * ms));
  pending.set(user, timers);
}

/** Rest skipped, paused or replaced: drop the pending alerts and any notification showing. */
export function cancelRest(user: string): void {
  const had = pending.has(user);
  clearTimers(user);
  if (had) clearNotification();
}
