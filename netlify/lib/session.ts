/**
 * Signed session cookies.
 *
 * The model is deliberately small: a username and password (checked against
 * the accounts in the environment or database, see `accounts.ts`) are exchanged for a
 * signed, HttpOnly cookie. A hosted identity provider would add an external
 * dependency and an origin-locked callback for an app that signs in a handful
 * of people.
 *
 * - Passwords are never stored; they are compared through a fixed-length
 *   digest in constant time.
 * - The cookie is `expiry.fingerprint.user.signature`, where the signature is
 *   HMAC-SHA256 over the first three parts, keyed by `SESSION_SECRET`. A client
 *   can therefore neither forge a cookie nor extend one.
 * - The fingerprint is a digest of the account's current credential: change a
 *   password (in the app or the environment) and every session it issued stops
 *   verifying.
 * - Failed sign-ins are throttled per client IP and username (in-memory, per
 *   instance — best effort on serverless, so passwords must still be strong).
 */

import { findAccount, passwordFingerprint, usernameOk, type Account } from "./accounts";
import { constantTimeEqual, hmacHex } from "./crypto";

const COOKIE_NAME = "gt_session";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const LOCKOUT_MS = 60_000;

export interface Session {
  user: string;
  fingerprint: string;
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name) out[name] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

export async function issueToken(secret: string, session: Session): Promise<string> {
  const payload = [
    String(Date.now() + TTL_MS),
    session.fingerprint,
    encodeURIComponent(session.user),
  ].join(".");
  return `${payload}.${await hmacHex(secret, payload)}`;
}

export async function verifyToken(secret: string, token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [exp, fingerprint, rawUser, sig] = parts;
  const expMs = Number(exp);
  if (!Number.isFinite(expMs) || expMs <= Date.now()) return null;
  if (!/^[0-9a-f]{16}$/.test(fingerprint)) return null;
  if (!constantTimeEqual(sig, await hmacHex(secret, `${exp}.${fingerprint}.${rawUser}`))) return null;
  let user: string;
  try {
    user = decodeURIComponent(rawUser);
  } catch {
    return null;
  }
  if (!usernameOk(user)) return null;
  return { user, fingerprint };
}

/**
 * The account a cookie belongs to, or null. A cookie outlives a password
 * change only until it is presented, at which point the fingerprint no longer
 * matches the configured password and the session is dropped.
 */
export async function sessionAccount(
  secret: string,
  token: string | undefined,
): Promise<(Session & { account: Account }) | null> {
  const session = await verifyToken(secret, token);
  if (!session) return null;
  const acct = await findAccount(session.user);
  if (!acct) return null;
  return (await passwordFingerprint(acct)) === session.fingerprint ? { ...session, account: acct } : null;
}

/** Cookie value for a successful sign-in. `Secure` is dropped on loopback http. */
export function sessionCookie(token: string, request: Request): string {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(TTL_MS / 1000)}`,
  ];
  if (new URL(request.url).protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

export function clearCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function readSessionCookie(request: Request): string | undefined {
  return parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
}

/* ---------------- CSRF ---------------- */

/**
 * State-changing requests must come from our own origin. The browser sets
 * `Origin` on every cross-site POST, so a foreign origin (or none, which
 * non-browser callers and `Origin: null` send) is rejected.
 */
export function sameOrigin(request: Request): boolean {
  if (request.method === "GET" || request.method === "HEAD") return true;
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return false;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  // Behind Netlify, the request URL and the Host header both name this site.
  if (request.headers.get("host") === host) return true;
  if (new URL(request.url).host === host) return true;
  for (const value of [process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.APP_ORIGIN]) {
    if (!value) continue;
    try {
      if (new URL(value).host === host) return true;
    } catch {
      /* ignore malformed configuration */
    }
  }
  return false;
}

/* ---------------- sign-in throttle ---------------- */

const failures = new Map<string, { count: number; until: number }>();

export function throttleState(key: string): { blocked: boolean; retryAfter: number } {
  const entry = failures.get(key);
  if (!entry || entry.until <= Date.now()) return { blocked: false, retryAfter: 0 };
  return { blocked: true, retryAfter: Math.ceil((entry.until - Date.now()) / 1000) };
}

export function noteFailure(key: string): void {
  const entry = failures.get(key) ?? { count: 0, until: 0 };
  entry.count += 1;
  if (entry.count >= MAX_FAILURES) {
    entry.until = Date.now() + LOCKOUT_MS;
    entry.count = 0;
  }
  failures.set(key, entry);
}

export function clearFailures(key: string): void {
  failures.delete(key);
}
