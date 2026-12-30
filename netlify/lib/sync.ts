/**
 * Phone ⇄ site sync: reading and writing one place's whole dataset — stored accounts (salted
 * hashes only), renamed accounts, and every account's workouts.
 *
 * The same code runs on the site (`GET` / `PUT /api/sync`, see `functions/api.ts`) and on the phone
 * (`tools/sync.cjs`, on the local `.data` folder). Combining the two is `syncMerge.ts`.
 */

import {
  accountStoreAvailable,
  envAccounts,
  isPasswordHash,
  readRenames,
  replaceStoredRows,
  storedRows,
  usernameOk,
  writeRenames,
  type StoredRow,
} from "./accounts";
import { sha256Hex } from "./crypto";
import { dateOk, stateKey, type AppState } from "./state";
import { deleteDoc, listKeys, readDoc, writeDoc } from "./store";
import { canonical, sameDoc, type SyncData, type SyncSide } from "./syncMerge";

export const SYNC_FORMAT = "gym-tracker-sync";
/** Bump when the format changes: the phone and the site must run the same version to sync. */
export const SYNC_VERSION = 1;

export interface Snapshot extends SyncSide {
  format: typeof SYNC_FORMAT;
  version: number;
  exportedAt: string;
  /** Whether this place can store accounts (Netlify Database, or the local file). */
  accountStore: boolean;
}

const STATE_PREFIX = "state:";

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const isWorkoutDoc = (doc: unknown): doc is AppState =>
  isObject(doc) && Array.isArray(doc.exercises) && Array.isArray(doc.templates) && Array.isArray(doc.sessions);

/** Everything this place holds. A document that can't be read stops the export: it is never treated as missing. */
export async function exportSnapshot(): Promise<Snapshot> {
  const states: Record<string, AppState> = {};
  for (const key of await listKeys(STATE_PREFIX)) {
    const user = key.slice(STATE_PREFIX.length);
    if (!usernameOk(user)) continue; // not an account's document
    const doc = await readDoc<AppState>(key, { strong: true });
    if (doc === null) continue; // deleted while listing
    if (!isWorkoutDoc(doc)) throw new Error(`The saved workouts of “${user}” can't be read, so nothing was synced.`);
    states[user] = doc;
  }
  return {
    format: SYNC_FORMAT,
    version: SYNC_VERSION,
    exportedAt: new Date().toISOString(),
    accountStore: accountStoreAvailable(),
    envUsers: envAccounts().map((a) => a.username),
    accounts: await storedRows(),
    renames: await readRenames(),
    states,
  };
}

export const dataOf = (s: SyncData): SyncData => ({ accounts: s.accounts, renames: s.renames, states: s.states });

/** Identifies one place's data exactly, so an upload can check that nothing changed since it was read. */
export const fingerprint = (s: SyncData): Promise<string> => sha256Hex(canonical(dataOf(s)));

/**
 * Makes this place hold exactly `next`. Only what differs is written: new and changed workouts
 * first, then accounts and renames, and deleted workouts last — so an interruption leaves extra
 * data behind, never missing data, and running the sync again finishes the job.
 */
export async function importData(next: SyncData, current?: SyncData): Promise<{
  statesWritten: number;
  statesDeleted: number;
  accountsWritten: number;
  accountsDeleted: number;
  renamesWritten: boolean;
}> {
  const now = current ?? (await exportSnapshot());
  let statesWritten = 0;
  for (const [user, doc] of Object.entries(next.states))
    if (!sameDoc(now.states[user], doc)) {
      await writeDoc(stateKey(user), doc);
      statesWritten++;
    }
  const rows = await replaceStoredRows(next.accounts);
  let renamesWritten = false;
  if (canonical(now.renames) !== canonical(next.renames)) {
    await writeRenames(next.renames);
    renamesWritten = true;
  }
  let statesDeleted = 0;
  for (const user of Object.keys(now.states))
    if (!(user in next.states)) {
      await deleteDoc(stateKey(user));
      statesDeleted++;
    }
  return { statesWritten, statesDeleted, accountsWritten: rows.written, accountsDeleted: rows.deleted, renamesWritten };
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/**
 * Checks a dataset before anything is written (an upload, a download, or the merge's result).
 * Returns the cleaned data, or what is wrong with it.
 */
export function checkSyncData(raw: unknown): SyncData | string {
  if (!isObject(raw) || !isObject(raw.accounts) || !isObject(raw.renames) || !isObject(raw.states))
    return "The data is incomplete (accounts, renames and workouts are all required).";

  const accounts: Record<string, StoredRow> = {};
  for (const [user, value] of Object.entries(raw.accounts)) {
    if (!usernameOk(user)) return `“${user}” isn't a valid username.`;
    const row = value as Partial<StoredRow> | null;
    if (!row || typeof row.passwordHash !== "string" || !isPasswordHash(row.passwordHash))
      return `The account “${user}” has no valid password hash.`;
    if (typeof row.createdAt !== "string" || !ISO_TIME.test(row.createdAt) || typeof row.updatedAt !== "string" || !ISO_TIME.test(row.updatedAt))
      return `The account “${user}” has invalid dates.`;
    accounts[user] = { passwordHash: row.passwordHash, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }

  const renames: Record<string, string> = {};
  for (const [old, next] of Object.entries(raw.renames)) {
    if (!usernameOk(old) || typeof next !== "string" || !usernameOk(next) || old === next) return `The rename of “${old}” is invalid.`;
    renames[old] = next;
  }

  const states: Record<string, AppState> = {};
  for (const [user, doc] of Object.entries(raw.states)) {
    if (!usernameOk(user)) return `“${user}” isn't a valid username.`;
    if (!isWorkoutDoc(doc)) return `The workouts of “${user}” are invalid.`;
    const dates = new Set<string>();
    for (const s of doc.sessions as unknown[]) {
      const session = s as { date?: unknown; items?: unknown } | null;
      if (!session || typeof session.date !== "string" || !dateOk(session.date) || !Array.isArray(session.items))
        return `A workout of “${user}” is invalid.`;
      if (dates.has(session.date)) return `“${user}” has two workouts on ${session.date}.`;
      dates.add(session.date);
    }
    for (const list of ["exercises", "templates"] as const) {
      const ids = new Set<string>();
      for (const x of doc[list] as unknown[]) {
        const id = (x as { id?: unknown } | null)?.id;
        if (typeof id !== "string" || !id || id.length > 100) return `An item in the ${list} of “${user}” is invalid.`;
        if (ids.has(id)) return `“${user}” has two ${list} with the id “${id}”.`;
        ids.add(id);
      }
    }
    // Nutrition is optional; when there, its days need valid unique dates and its goals one item.
    if (doc.nutrition !== undefined) {
      if (!Array.isArray(doc.nutrition)) return `The nutrition of “${user}” is invalid.`;
      const days = new Set<string>();
      for (const d of doc.nutrition as unknown[]) {
        const date = (d as { date?: unknown } | null)?.date;
        if (typeof date !== "string" || !dateOk(date)) return `A nutrition day of “${user}” is invalid.`;
        if (days.has(date)) return `“${user}” has two nutrition days on ${date}.`;
        days.add(date);
      }
    }
    if (doc.nutrition_settings !== undefined) {
      const goals = doc.nutrition_settings as unknown;
      if (!Array.isArray(goals) || goals.length > 1 || (goals[0] !== undefined && (goals[0] as { id?: unknown } | null)?.id !== "goals"))
        return `The nutrition goals of “${user}” are invalid.`;
    }
    if (doc.changed !== undefined && !isObject(doc.changed)) return `The change times of “${user}” are invalid.`;
    states[user] = doc;
  }

  return { accounts, renames, states };
}
