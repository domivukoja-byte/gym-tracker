/**
 * Accounts: username + password sign-in, from two sources.
 *
 * 1. `APP_USERS` in the environment, as before:
 *
 *      APP_USERS=owner:a-long-password,alex:another-long-password
 *
 *    - entries are separated by commas, semicolons or newlines;
 *    - only the *first* colon of an entry splits it, so a password may contain one;
 *    - the **first** account listed is the owner: it is the one seeded with the
 *      workbook history in `data/seed.json`.
 *
 *    A password may also be given already hashed (`username:pbkdf2$…`, as printed by
 *    `npm run accounts:export`), so accounts can be carried to another deployment
 *    without writing any password down.
 * 2. Accounts stored by the app: people who signed up, plus any `APP_USERS`
 *    account whose password or username was changed in Settings. They live in
 *    the `accounts` table in Netlify Database or, for a local run
 *    (`LOCAL_ACCOUNTS=1`, which `npm run dev:netlify` sets), in
 *    `.data/accounts.json`. A stored row takes precedence over the environment
 *    entry of the same name, so changing a password in Settings works for every
 *    account. Only a salted PBKDF2 hash is stored.
 *
 *    Renaming an `APP_USERS` account cannot edit the environment, so the old
 *    name is recorded as "renamed" (`.data/account-renames.json` / Blobs): it
 *    stops signing in, and the account carries on under its new name.
 *
 * Usernames are compared case-insensitively and stored lowercased. A short
 * digest of the current credential rides inside the session cookie, so a
 * password change retires every session issued under the old one.
 */

import { eq } from "drizzle-orm";
import { getDb } from "../../db/index.js";
import { accounts as accountsTable } from "../../db/schema.js";
import { digestMatches, hashPassword, sha256Hex, verifyPassword } from "./crypto";
import { readDoc, writeDoc } from "./store";

export interface EnvAccount {
  username: string;
  password: string;
}

export interface Account {
  username: string;
  /** Where the credential currently in force comes from (`db` = a stored row: database or local file). */
  source: "env" | "db";
  /** The plain password for a plain `env` entry; a hash for stored rows and hashed `env` entries. Never leaves the server. */
  secret: string;
  /** `secret` is a `pbkdf2$…` hash rather than a plain password. */
  hashed: boolean;
  /** Listed in `APP_USERS` — such an account cannot be deleted from the app. */
  inEnv: boolean;
}

/** Lowercase letters, digits, dot, underscore, hyphen — safe in a cookie and a storage key. */
const USERNAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Compared against when the username does not exist, so a miss costs the same as a wrong password. */
const DECOY = "no-such-account-placeholder-password";
const DECOY_HASH = "pbkdf2$100000$00000000000000000000000000000000$00";

export const MIN_PASSWORD = 8;
export const MAX_PASSWORD = 200;

export const usernameOk = (s: string): boolean => USERNAME.test(s);

export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD) return `Password must be at least ${MIN_PASSWORD} characters.`;
  if (password.length > MAX_PASSWORD) return `Password must be at most ${MAX_PASSWORD} characters.`;
  return null;
}

/** A password in the format `hashPassword` produces. */
export const isPasswordHash = (value: string): boolean => /^pbkdf2\$\d+\$[0-9a-f]{32}\$[0-9a-f]+$/.test(value);

export function envAccounts(): EnvAccount[] {
  const raw = process.env.APP_USERS ?? "";
  const out: EnvAccount[] = [];
  const seen = new Set<string>();
  for (const chunk of raw.split(/[,;\n\r]+/)) {
    const entry = chunk.trim();
    if (!entry || entry.startsWith("#")) continue;
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const username = entry.slice(0, colon).trim().toLowerCase();
    const password = entry.slice(colon + 1).trim();
    if (!usernameOk(username) || !password || seen.has(username)) continue;
    seen.add(username);
    out.push({ username, password });
  }
  return out;
}

/** Where renamed `APP_USERS` accounts are remembered: old environment name -> current name. */
const RENAMES_KEY = "account-renames";
type Renames = Record<string, string>;
const renames = async (strong = false): Promise<Renames> => (await readDoc<Renames>(RENAMES_KEY, { strong })) ?? {};

/** The first configured account — the one the workbook history belongs to, under its current name. */
export async function ownerUsername(): Promise<string | null> {
  const first = envAccounts()[0]?.username;
  if (!first) return null;
  return (await renames())[first] ?? first;
}

/** Local run: accounts live in `.data/accounts.json`. Never set on Netlify, whose filesystem is read-only. */
const localAccounts = (): boolean => process.env.LOCAL_ACCOUNTS === "1";

/** True when accounts can be created and changed: a database, or a local run. */
export const accountStoreAvailable = (): boolean => getDb() !== null || localAccounts();

/** Sign-up is on whenever accounts can be stored, unless `ALLOW_REGISTRATION=false`. */
export function registrationOpen(): boolean {
  return accountStoreAvailable() && (process.env.ALLOW_REGISTRATION ?? "").trim().toLowerCase() !== "false";
}

/* ---------------- stored rows: database, or one local document ---------------- */

type LocalRows = Record<string, { passwordHash: string; createdAt: string; updatedAt: string }>;
const ROWS_KEY = "accounts";
const localRows = async (): Promise<LocalRows> => (await readDoc<LocalRows>(ROWS_KEY)) ?? {};

async function rowHash(username: string): Promise<string | undefined> {
  const db = getDb();
  if (db) {
    const [row] = await db
      .select({ passwordHash: accountsTable.passwordHash })
      .from(accountsTable)
      .where(eq(accountsTable.username, username))
      .limit(1);
    return row?.passwordHash;
  }
  if (!localAccounts()) return undefined;
  return (await localRows())[username]?.passwordHash;
}

/** False when the name already has a row. */
async function insertRow(username: string, passwordHash: string): Promise<boolean> {
  const db = getDb();
  if (db) {
    const inserted = await db
      .insert(accountsTable)
      .values({ username, passwordHash })
      .onConflictDoNothing()
      .returning({ username: accountsTable.username });
    return inserted.length > 0;
  }
  const rows = await localRows();
  if (rows[username]) return false;
  const now = new Date().toISOString();
  rows[username] = { passwordHash, createdAt: now, updatedAt: now };
  await writeDoc(ROWS_KEY, rows);
  return true;
}

async function upsertRow(username: string, passwordHash: string): Promise<void> {
  const db = getDb();
  if (db) {
    await db
      .insert(accountsTable)
      .values({ username, passwordHash })
      .onConflictDoUpdate({ target: accountsTable.username, set: { passwordHash, updatedAt: new Date() } });
    return;
  }
  const rows = await localRows();
  const now = new Date().toISOString();
  rows[username] = { passwordHash, createdAt: rows[username]?.createdAt ?? now, updatedAt: now };
  await writeDoc(ROWS_KEY, rows);
}

/** Moves a row to a new name. False when `from` has no row or `to` is taken. */
async function renameRow(from: string, to: string): Promise<boolean> {
  const db = getDb();
  if (db) {
    try {
      const moved = await db
        .update(accountsTable)
        .set({ username: to, updatedAt: new Date() })
        .where(eq(accountsTable.username, from))
        .returning({ username: accountsTable.username });
      return moved.length > 0;
    } catch {
      return false; // the primary key refused: `to` already exists
    }
  }
  const rows = await localRows();
  if (!rows[from] || rows[to]) return false;
  rows[to] = { ...rows[from], updatedAt: new Date().toISOString() };
  delete rows[from];
  await writeDoc(ROWS_KEY, rows);
  return true;
}

async function deleteRow(username: string): Promise<void> {
  const db = getDb();
  if (db) {
    await db.delete(accountsTable).where(eq(accountsTable.username, username));
    return;
  }
  const rows = await localRows();
  if (!rows[username]) return;
  delete rows[username];
  await writeDoc(ROWS_KEY, rows);
}

/** Every stored row (username, hash), oldest first. */
async function allRows(): Promise<[string, string][]> {
  const db = getDb();
  if (db) {
    const rows = await db.select({ username: accountsTable.username, passwordHash: accountsTable.passwordHash }).from(accountsTable);
    return rows.map((r) => [r.username, r.passwordHash]);
  }
  if (!localAccounts()) return [];
  return Object.entries(await localRows()).map(([username, row]) => [username, row.passwordHash]);
}

export async function findAccount(username: string): Promise<Account | undefined> {
  const name = username.trim().toLowerCase();
  if (!usernameOk(name)) return undefined;
  let env = envAccounts().find((a) => a.username === name);
  // An environment account renamed in the app no longer signs in under its old name.
  if (env && name in (await renames())) env = undefined;
  const hash = accountStoreAvailable() ? await rowHash(name) : undefined;
  if (hash) return { username: name, source: "db", secret: hash, hashed: true, inEnv: Boolean(env) };
  return env
    ? { username: name, source: "env", secret: env.password, hashed: isPasswordHash(env.password), inEnv: true }
    : undefined;
}

/** From `APP_USERS`, either still under that name or renamed in the app. Such accounts can't be deleted. */
export async function isEnvDerived(acct: Account): Promise<boolean> {
  return acct.inEnv || Object.values(await renames()).includes(acct.username);
}

/** Always performs the hashing work, even for an account that does not exist. */
export async function passwordMatches(acct: Account | undefined, submitted: string): Promise<boolean> {
  if (acct?.hashed) return verifyPassword(submitted, acct.secret);
  if (!acct) {
    // Pay for both kinds of check so a miss is indistinguishable by timing.
    await verifyPassword(submitted, DECOY_HASH);
    await digestMatches(submitted, DECOY);
    return false;
  }
  return digestMatches(submitted, acct.secret);
}

/**
 * Short digest of the credential in force, embedded in the session cookie.
 * For environment accounts this is the same digest as before, so existing
 * sessions survive the upgrade.
 */
export async function passwordFingerprint(acct: Account): Promise<string> {
  return (await sha256Hex(acct.source === "db" ? `db:${acct.secret}` : acct.secret)).slice(0, 16);
}

export type AccountResult = { ok: true } | { ok: false; status: number; error: string };

const unavailable: AccountResult = {
  ok: false,
  status: 503,
  error: "Accounts can't be changed on this server: no account storage (Netlify Database) is available.",
};

const BAD_USERNAME =
  "Usernames are 1–32 characters: lowercase letters, digits, dot, underscore or hyphen, starting with a letter or digit.";
const TAKEN: AccountResult = { ok: false, status: 409, error: "That username is already taken." };

/** A name is taken by an active environment account or by a stored row. */
async function usernameTaken(name: string): Promise<boolean> {
  const renamed = await renames();
  if (envAccounts().some((a) => a.username === name && !(name in renamed))) return true;
  return (await rowHash(name)) !== undefined;
}

/** Creates a brand-new account; refuses names already in use in either source. */
export async function createAccount(username: string, password: string): Promise<AccountResult> {
  if (!accountStoreAvailable()) return unavailable;
  if (!usernameOk(username)) return { ok: false, status: 400, error: BAD_USERNAME };
  const problem = passwordProblem(password);
  if (problem) return { ok: false, status: 400, error: problem };
  if (await usernameTaken(username)) return TAKEN;
  return (await insertRow(username, await hashPassword(password))) ? { ok: true } : TAKEN;
}

/** Sets a new password for an existing account (environment accounts get a row that overrides them). */
export async function setPassword(username: string, password: string): Promise<AccountResult> {
  if (!accountStoreAvailable()) return unavailable;
  const problem = passwordProblem(password);
  if (problem) return { ok: false, status: 400, error: problem };
  await upsertRow(username, await hashPassword(password));
  return { ok: true };
}

/** Why `acct` can't take the name `next`, or null when it can. Checked before anything is moved. */
export async function renameProblem(acct: Account, next: string): Promise<AccountResult | null> {
  if (!accountStoreAvailable()) return unavailable;
  if (!usernameOk(next)) return { ok: false, status: 400, error: BAD_USERNAME };
  if (next === acct.username) return { ok: false, status: 400, error: "That is already your username." };
  if (await usernameTaken(next)) return TAKEN;
  return null;
}

/**
 * Renames an account. A stored row moves to the new name; an `APP_USERS`
 * account gets a row (carrying `password`) and its old environment name is
 * recorded as renamed so it stops signing in. The caller moves the workouts.
 */
export async function renameAccount(acct: Account, next: string, password: string): Promise<AccountResult> {
  const problem = await renameProblem(acct, next);
  if (problem) return problem;
  const moved =
    acct.source === "db" ? await renameRow(acct.username, next) : await insertRow(next, await hashPassword(password));
  if (!moved) return TAKEN;

  const map = await renames();
  if (acct.inEnv) map[acct.username] = next;
  for (const key of Object.keys(map)) if (map[key] === acct.username) map[key] = next;
  await writeDoc(RENAMES_KEY, map);
  return { ok: true };
}

/** Removes an app-created account. Accounts from `APP_USERS` (even renamed ones) can't be deleted here. */
export async function removeAccount(acct: Account): Promise<AccountResult> {
  if (!accountStoreAvailable()) return unavailable;
  if (await isEnvDerived(acct))
    return {
      ok: false,
      status: 409,
      error: "This account is defined in the server's APP_USERS setting, so it can't be deleted from the app.",
    };
  await deleteRow(acct.username);
  return { ok: true };
}

/**
 * Every account the app has stored (database row or local file), with its timestamps — for the
 * phone ⇄ site sync. Only salted hashes, never a password.
 */
export interface StoredRow {
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

const iso = (d: Date | string, what: string): string => {
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) throw new Error(`The stored account ${what} has an invalid date.`);
  return date.toISOString();
};

export async function storedRows(): Promise<Record<string, StoredRow>> {
  const out: Record<string, StoredRow> = {};
  const db = getDb();
  if (db) {
    const rows = await db
      .select({
        username: accountsTable.username,
        passwordHash: accountsTable.passwordHash,
        createdAt: accountsTable.createdAt,
        updatedAt: accountsTable.updatedAt,
      })
      .from(accountsTable);
    for (const r of rows)
      out[r.username] = { passwordHash: r.passwordHash, createdAt: iso(r.createdAt, r.username), updatedAt: iso(r.updatedAt, r.username) };
    return out;
  }
  if (!localAccounts()) return out;
  for (const [username, r] of Object.entries(await localRows()))
    out[username] = { passwordHash: r.passwordHash, createdAt: iso(r.createdAt, username), updatedAt: iso(r.updatedAt, username) };
  return out;
}

const sameRow = (a: StoredRow | undefined, b: StoredRow | undefined): boolean =>
  !!a && !!b && a.passwordHash === b.passwordHash && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt;

/**
 * Makes the stored accounts exactly `next` (sync): rows that differ are written with their own
 * timestamps, rows missing from `next` are deleted. New and changed rows go first, deletions last.
 */
export async function replaceStoredRows(next: Record<string, StoredRow>): Promise<{ written: number; deleted: number }> {
  const current = await storedRows();
  const changed = Object.keys(next).filter((u) => !sameRow(current[u], next[u]));
  const gone = Object.keys(current).filter((u) => !(u in next));
  if (!changed.length && !gone.length) return { written: 0, deleted: 0 };
  if (!accountStoreAvailable()) throw new Error("This server has no account storage (Netlify Database), so accounts can't be synced to it.");

  const db = getDb();
  if (db) {
    for (const username of changed) {
      const row = next[username];
      const values = {
        passwordHash: row.passwordHash,
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
      };
      await db
        .insert(accountsTable)
        .values({ username, ...values })
        .onConflictDoUpdate({ target: accountsTable.username, set: values });
    }
    for (const username of gone) await db.delete(accountsTable).where(eq(accountsTable.username, username));
    return { written: changed.length, deleted: gone.length };
  }
  const rows: LocalRows = {};
  for (const [username, row] of Object.entries(next))
    rows[username] = { passwordHash: row.passwordHash, createdAt: row.createdAt, updatedAt: row.updatedAt };
  await writeDoc(ROWS_KEY, rows);
  return { written: changed.length, deleted: gone.length };
}

/** Renamed `APP_USERS` accounts: old name -> current name (sync; always the latest version). */
export const readRenames = (): Promise<Record<string, string>> => renames(true);

export async function writeRenames(map: Record<string, string>): Promise<void> {
  await writeDoc(RENAMES_KEY, map);
}

/**
 * Every account that can sign in right now (usernames only): the owner first, then A–Z. Used by
 * the owner's read-only backup download, so nothing about passwords is looked at here.
 */
export async function listAccounts(): Promise<string[]> {
  const renamed = await renames();
  const names = new Set<string>();
  for (const e of envAccounts()) if (!(e.username in renamed)) names.add(e.username); // renamed: listed under the new name
  for (const [username] of await allRows()) names.add(username);
  const owner = await ownerUsername();
  return [...names].sort((a, b) => (a === owner ? -1 : b === owner ? 1 : a.localeCompare(b)));
}

/**
 * Every account that can sign in right now, each with a password hash that can be pasted into
 * `APP_USERS` on another deployment (the owner, whose account holds the built-in history, comes
 * first). Plain `APP_USERS` passwords are hashed on the way out, so nothing readable is exported.
 */
export async function exportableAccounts(): Promise<{ username: string; hash: string }[]> {
  const renamed = await renames();
  const found = new Map<string, string>();
  for (const e of envAccounts()) {
    if (e.username in renamed) continue; // renamed in the app: continues under its new name below
    const stored = accountStoreAvailable() ? await rowHash(e.username) : undefined;
    found.set(e.username, stored ?? (isPasswordHash(e.password) ? e.password : await hashPassword(e.password)));
  }
  for (const [username, hash] of await allRows()) if (!found.has(username)) found.set(username, hash);
  const owner = await ownerUsername();
  return [...found]
    .map(([username, hash]) => ({ username, hash }))
    .sort((a, b) => (a.username === owner ? -1 : b.username === owner ? 1 : 0));
}
