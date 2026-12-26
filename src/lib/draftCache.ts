/**
 * The workout being logged, kept on this device.
 *
 * Only sets you have actually filled in are saved to the server, so exercises
 * you picked from a template but haven't started would vanish whenever the page
 * is reloaded, discarded by the phone, or left and re-opened. This keeps the
 * full draft (planned exercises and empty rows included) in localStorage.
 *
 * `synced` is the "filled content" the server last confirmed. On opening a day
 * the cached draft is used only when it is consistent with the server — equal to
 * it, or built on top of it (unsent edits) — and dropped when the server's copy
 * changed elsewhere (another device, an import, a deletion), so it can never
 * bring back something that was deleted or overwrite newer data.
 */

import type { SessionDraft } from "./api";
import { addDays } from "./fitness";

const PREFIX = "gym.draft:";
const KEEP_DAYS = 14;

interface Cached {
  draft: SessionDraft;
  /** `filledKey` of the version the server last confirmed, or null if never. */
  synced: string | null;
}

interface Filled {
  items: { exercise_id: string; wave_position?: number; sets: { warmup: boolean; reps: number | null; weight: number | null }[] }[];
}

/** A comparable fingerprint of what the server would hold: filled sets only, no empty rows or exercises. */
export function filledKey(d: Filled | null | undefined): string {
  const items = (d?.items ?? [])
    .map((i) => ({
      e: i.exercise_id,
      s: i.sets.filter((s) => s.reps != null || s.weight != null).map((s) => [s.warmup ? 1 : 0, s.reps, s.weight]),
      // Which workout of the wave it was counts as content, but only when there is one (older keys stay valid).
      ...(i.wave_position !== undefined ? { p: i.wave_position } : {}),
    }))
    .filter((i) => i.s.length > 0);
  return JSON.stringify(items);
}

/**
 * Whether to open a day from the cached draft instead of the server's session, and whether
 * that draft holds edits the server never received (which then get sent).
 */
export function pickDraft(cached: Cached | null, serverKey: string): { use: boolean; unsent: boolean } {
  if (!cached) return { use: false, unsent: false };
  if (filledKey(cached.draft) === serverKey) return { use: true, unsent: false };
  if (cached.synced === serverKey) return { use: true, unsent: true };
  return { use: false, unsent: false };
}

const key = (user: string, date: string) => `${PREFIX}${user}:${date}`;

export function loadDraft(user: string, date: string): Cached | null {
  try {
    const raw = JSON.parse(localStorage.getItem(key(user, date)) ?? "null") as Partial<Cached> | null;
    if (!raw || !raw.draft || !Array.isArray(raw.draft.items)) return null;
    return { draft: raw.draft, synced: typeof raw.synced === "string" ? raw.synced : null };
  } catch {
    return null;
  }
}

export function saveDraft(user: string, date: string, cached: Cached): void {
  try {
    localStorage.setItem(key(user, date), JSON.stringify(cached));
  } catch {
    /* private mode or full: the draft just won't survive a reload */
  }
}

export function clearDraft(user: string, date: string): void {
  try {
    localStorage.removeItem(key(user, date));
  } catch {
    /* nothing to clear */
  }
}

/** Record that the server now holds `syncedKey` for this day (no-op without a cached draft). */
export function markSynced(user: string, date: string, syncedKey: string): void {
  const cur = loadDraft(user, date);
  if (cur) saveDraft(user, date, { ...cur, synced: syncedKey });
}

/** Drop drafts of days more than two weeks old. */
export function pruneDrafts(user: string, today: string): void {
  try {
    const limit = addDays(today, -KEEP_DAYS);
    const prefix = `${PREFIX}${user}:`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix) && k.slice(prefix.length) < limit) localStorage.removeItem(k);
    }
  } catch {
    /* best effort */
  }
}
