/**
 * Accounts: username + password sign-in, configured entirely through the
 * environment so one deployment can hold any number of users.
 *
 *   APP_USERS=owner:a-long-password,alex:another-long-password
 *
 * - entries are separated by commas, semicolons or newlines, so the value can
 *   be written on one long line or spread over several;
 * - only the *first* colon of an entry splits it, so a password may contain
 *   one (it may not contain a comma — use `;` or a newline instead);
 * - usernames are compared case-insensitively and stored lowercased;
 * - the **first** account listed is the owner: it is the one seeded with the
 *   workbook history in `data/seed.json`. An account added later starts with
 *   the exercise catalogue and day plans but no history of its own.
 *
 * Passwords live only in the environment (Netlify site variables in
 * production, `.env` locally) — never in the stored data, never in a response.
 * They are compared through a fixed-length digest in constant time, and a
 * short digest of the password rides inside the session cookie so that
 * changing a password in the environment retires its outstanding sessions.
 */

import { digestMatches, sha256Hex } from "./crypto";

export interface Account {
  username: string;
  password: string;
}

/** Lowercase letters, digits, dot, underscore, hyphen — safe in a cookie and a storage key. */
const USERNAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Compared against when the username does not exist, so a miss costs the same as a wrong password. */
const DECOY = "no-such-account-placeholder-password";

export const usernameOk = (s: string): boolean => USERNAME.test(s);

export function accounts(): Account[] {
  const raw = process.env.APP_USERS ?? "";
  const out: Account[] = [];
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

export function account(username: string): Account | undefined {
  const name = username.trim().toLowerCase();
  if (!usernameOk(name)) return undefined;
  return accounts().find((a) => a.username === name);
}

/** The first configured account — the one the workbook history belongs to. */
export function ownerUsername(): string | null {
  return accounts()[0]?.username ?? null;
}

/** Always performs the digest work, even for an account that does not exist. */
export async function passwordMatches(acct: Account | undefined, submitted: string): Promise<boolean> {
  const ok = await digestMatches(submitted, acct?.password ?? DECOY);
  return Boolean(acct) && ok;
}

/** Short digest of a password, embedded in the session cookie. */
export async function passwordFingerprint(password: string): Promise<string> {
  return (await sha256Hex(password)).slice(0, 16);
}
