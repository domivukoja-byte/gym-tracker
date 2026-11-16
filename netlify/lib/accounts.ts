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
 * 2. The `accounts` table in Netlify Database: people who signed up in the app,
 *    plus any `APP_USERS` account whose password was changed in the app. A row
 *    takes precedence over the environment entry of the same name, so changing
 *    a password in Settings works for every account. Only a salted PBKDF2 hash
 *    is stored.
 *
 * Usernames are compared case-insensitively and stored lowercased. A short
 * digest of the current credential rides inside the session cookie, so a
 * password change retires every session issued under the old one.
 */

import { eq } from "drizzle-orm";
import { getDb } from "../../db/index.js";
import { accounts as accountsTable } from "../../db/schema.js";
import { digestMatches, hashPassword, sha256Hex, verifyPassword } from "./crypto";

export interface EnvAccount {
  username: string;
  password: string;
}

export interface Account {
  username: string;
  /** Where the credential currently in force comes from. */
  source: "env" | "db";
  /** The plain password for `env`, the stored hash for `db`. Never leaves the server. */
  secret: string;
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

/** The first configured account — the one the workbook history belongs to. */
export function ownerUsername(): string | null {
  return envAccounts()[0]?.username ?? null;
}

/** True when this environment has a database, i.e. accounts can be created and passwords changed. */
export const accountStoreAvailable = (): boolean => getDb() !== null;

/** Sign-up is on whenever the database is, unless `ALLOW_REGISTRATION=false`. */
export function registrationOpen(): boolean {
  return accountStoreAvailable() && (process.env.ALLOW_REGISTRATION ?? "").trim().toLowerCase() !== "false";
}

export async function findAccount(username: string): Promise<Account | undefined> {
  const name = username.trim().toLowerCase();
  if (!usernameOk(name)) return undefined;
  const env = envAccounts().find((a) => a.username === name);
  const db = getDb();
  if (db) {
    const [row] = await db
      .select({ passwordHash: accountsTable.passwordHash })
      .from(accountsTable)
      .where(eq(accountsTable.username, name))
      .limit(1);
    if (row) return { username: name, source: "db", secret: row.passwordHash, inEnv: Boolean(env) };
  }
  return env ? { username: name, source: "env", secret: env.password, inEnv: true } : undefined;
}

/** Always performs the hashing work, even for an account that does not exist. */
export async function passwordMatches(acct: Account | undefined, submitted: string): Promise<boolean> {
  if (acct?.source === "db") return verifyPassword(submitted, acct.secret);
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
  error: "Accounts can't be changed on this server: Netlify Database is not available.",
};

/** Creates a brand-new account; refuses names already in use in either source. */
export async function createAccount(username: string, password: string): Promise<AccountResult> {
  const db = getDb();
  if (!db) return unavailable;
  if (!usernameOk(username))
    return {
      ok: false,
      status: 400,
      error:
        "Usernames are 1–32 characters: lowercase letters, digits, dot, underscore or hyphen, starting with a letter or digit.",
    };
  const problem = passwordProblem(password);
  if (problem) return { ok: false, status: 400, error: problem };
  const taken = { ok: false as const, status: 409, error: "That username is already taken." };
  if (envAccounts().some((a) => a.username === username)) return taken;
  const inserted = await db
    .insert(accountsTable)
    .values({ username, passwordHash: await hashPassword(password) })
    .onConflictDoNothing()
    .returning({ username: accountsTable.username });
  return inserted.length ? { ok: true } : taken;
}

/** Sets a new password for an existing account (environment accounts get a row that overrides them). */
export async function setPassword(username: string, password: string): Promise<AccountResult> {
  const db = getDb();
  if (!db) return unavailable;
  const problem = passwordProblem(password);
  if (problem) return { ok: false, status: 400, error: problem };
  const passwordHash = await hashPassword(password);
  await db
    .insert(accountsTable)
    .values({ username, passwordHash })
    .onConflictDoUpdate({ target: accountsTable.username, set: { passwordHash, updatedAt: new Date() } });
  return { ok: true };
}

/** Removes an app-created account. Accounts listed in `APP_USERS` can't be deleted here. */
export async function removeAccount(acct: Account): Promise<AccountResult> {
  const db = getDb();
  if (!db) return unavailable;
  if (acct.inEnv)
    return {
      ok: false,
      status: 409,
      error: "This account is defined in the site's APP_USERS setting, so it can't be deleted from the app.",
    };
  await db.delete(accountsTable).where(eq(accountsTable.username, acct.username));
  return { ok: true };
}
