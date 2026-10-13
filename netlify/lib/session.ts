/**
 * Single-user passphrase sign-in.
 *
 * The model is deliberately small: one passphrase (a server-side secret)
 * exchanged for a signed, HttpOnly session cookie. A hosted identity provider
 * would add an external dependency and an origin-locked callback for an app
 * with exactly one user.
 *
 * - The passphrase is never stored, only compared against `APP_PASSPHRASE`
 *   through a fixed-length digest in constant time.
 * - The cookie carries an expiry plus an HMAC-SHA256 signature keyed by
 *   `SESSION_SECRET`, so it cannot be forged or extended by the client.
 * - Wrong passphrases are throttled per client IP (in-memory, per instance —
 *   best effort on serverless, so the passphrase itself must be strong).
 */

const COOKIE_NAME = "gt_session";
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FAILURES = 5;
const LOCKOUT_MS = 60_000;

const encoder = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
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

/** Constant-time passphrase check against the configured secret. */
export async function passphraseMatches(submitted: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256Hex(submitted), sha256Hex(expected)]);
  return constantTimeEqual(a, b);
}

export async function issueToken(secret: string): Promise<string> {
  const exp = String(Date.now() + TTL_MS);
  return `${exp}.${await hmac(secret, exp)}`;
}

export async function verifyToken(secret: string, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const exp = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expMs = Number(exp);
  if (!Number.isFinite(expMs) || expMs <= Date.now()) return false;
  return constantTimeEqual(sig, await hmac(secret, exp));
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

/* ---------------- login throttle ---------------- */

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
