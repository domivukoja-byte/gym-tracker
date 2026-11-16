/**
 * Gym Tracker API — the entire backend, as one Netlify Function.
 *
 * Every route the SPA calls lives here; `config.path` matches `/api/*` ahead
 * of the SPA fallback in `netlify.toml`.
 *
 * - sign-in is username + password against the accounts in `APP_USERS` and
 *   the `accounts` table in Netlify Database (see `lib/accounts.ts`); people
 *   can sign up from the login screen and change their password or delete
 *   their account in Settings;
 * - storage is one JSON document per account (see `lib/state.ts`) in Netlify
 *   Blobs, so no one can reach another account's workouts;
 * - responses are private/no-store and mutations must be same-origin;
 * - `/api/import` merges a workbook the browser parsed locally (see
 *   `src/lib/workbook.ts`), so no file ever leaves the device;
 * - the OneDrive/Excel sync is parked: its endpoints answer, but always report
 *   `configured: false`, so Settings shows its "not enabled yet" state.
 */

import type { Config, Context } from "@netlify/functions";
import {
  createExercise,
  createTemplate,
  deleteExercise,
  deleteSession,
  deleteTemplate,
  importWorkbook,
  loadState,
  saveSession,
  updateExercise,
  stateKey,
  updateTemplate,
  type Result,
} from "../lib/state";
import { deleteDoc } from "../lib/store";
import {
  accountStoreAvailable,
  createAccount,
  envAccounts,
  findAccount,
  ownerUsername,
  passwordFingerprint,
  passwordMatches,
  registrationOpen,
  removeAccount,
  setPassword,
  type Account,
} from "../lib/accounts";
import {
  clearCookie,
  clearFailures,
  issueToken,
  noteFailure,
  readSessionCookie,
  sameOrigin,
  sessionAccount,
  sessionCookie,
  throttleState,
} from "../lib/session";

export const config: Config = { path: "/api/*" };

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      ...headers,
    },
  });
}

/** Map a state-layer result onto the Worker's `{ ok: true, ... }` responses. */
function result<T>(r: Result<T>): Response {
  if (!r.ok) return json({ error: r.error }, r.status);
  if (r.value && typeof r.value === "object") return json({ ok: true, ...(r.value as object) });
  return json({ ok: true });
}

async function body(request: Request): Promise<unknown> {
  return request.json().catch(() => null);
}

const clientIp = (context: Context | undefined): string =>
  (context as { ip?: string } | undefined)?.ip ?? "unknown";

const tooMany = (retryAfter: number): Response =>
  json({ error: `Too many attempts. Try again in ${retryAfter}s.` }, 429, { "Retry-After": String(retryAfter) });

const notConfigured = (): Response =>
  json(
    {
      error:
        "Sign-in is not configured on this server yet: set SESSION_SECRET (and optionally APP_USERS) in the site's environment variables.",
    },
    503,
  );

const whoAmI = (username: string) => ({ username, owner: username === ownerUsername() });

/** A fresh session cookie for the credential currently in force for `acct`. */
async function signedInResponse(secret: string, acct: Account, request: Request, status = 200): Promise<Response> {
  const token = await issueToken(secret, { user: acct.username, fingerprint: await passwordFingerprint(acct) });
  return json({ ok: true, user: whoAmI(acct.username) }, status, { "Set-Cookie": sessionCookie(token, request) });
}

async function login(request: Request, context: Context | undefined): Promise<Response> {
  const secret = process.env.SESSION_SECRET ?? "";
  if (!secret || (envAccounts().length === 0 && !accountStoreAvailable())) return notConfigured();

  const parsed = (await body(request)) as { username?: unknown; password?: unknown } | null;
  const username = typeof parsed?.username === "string" ? parsed.username.trim().toLowerCase() : "";
  const submitted = typeof parsed?.password === "string" ? parsed.password : "";
  if (!username || !submitted) return json({ error: "Username and password required" }, 400);

  // Throttled per client *and* per name, so hammering one account cannot lock
  // everyone out — and naming someone else's account is not a shortcut in.
  const key = `${clientIp(context)}|${username}`;
  const { blocked, retryAfter } = throttleState(key);
  if (blocked) return tooMany(retryAfter);

  const acct = await findAccount(username);
  if (!acct || !(await passwordMatches(acct, submitted))) {
    noteFailure(key);
    // One message for an unknown name and a wrong password alike.
    return json({ error: "Incorrect username or password." }, 401);
  }

  clearFailures(key);
  return signedInResponse(secret, acct, request);
}

async function register(request: Request, context: Context | undefined): Promise<Response> {
  const secret = process.env.SESSION_SECRET ?? "";
  if (!secret) return notConfigured();
  if (!registrationOpen()) return json({ error: "Creating new accounts is turned off on this server." }, 403);

  // Throttle sign-ups per client so one visitor can't mint accounts in bulk.
  const key = `register|${clientIp(context)}`;
  const { blocked, retryAfter } = throttleState(key);
  if (blocked) return tooMany(retryAfter);

  const parsed = (await body(request)) as { username?: unknown; password?: unknown } | null;
  const username = typeof parsed?.username === "string" ? parsed.username.trim().toLowerCase() : "";
  const password = typeof parsed?.password === "string" ? parsed.password : "";
  if (!username || !password) return json({ error: "Username and password required" }, 400);

  const created = await createAccount(username, password);
  noteFailure(key); // every attempt counts toward the limit, successful or not
  if (!created.ok) return json({ error: created.error }, created.status);
  const acct = await findAccount(username);
  if (!acct) return json({ error: "Account was created but could not be loaded. Try signing in." }, 500);
  return signedInResponse(secret, acct, request, 201);
}

async function changePassword(
  request: Request,
  context: Context | undefined,
  secret: string,
  acct: Account,
): Promise<Response> {
  const parsed = (await body(request)) as { currentPassword?: unknown; newPassword?: unknown } | null;
  const current = typeof parsed?.currentPassword === "string" ? parsed.currentPassword : "";
  const next = typeof parsed?.newPassword === "string" ? parsed.newPassword : "";
  if (!current || !next) return json({ error: "Current and new password required" }, 400);

  const key = `${clientIp(context)}|${acct.username}`;
  const { blocked, retryAfter } = throttleState(key);
  if (blocked) return tooMany(retryAfter);
  if (!(await passwordMatches(acct, current))) {
    noteFailure(key);
    return json({ error: "Current password is incorrect." }, 403);
  }
  clearFailures(key);
  if (current === next) return json({ error: "The new password must be different from the current one." }, 400);

  const r = await setPassword(acct.username, next);
  if (!r.ok) return json({ error: r.error }, r.status);
  const updated = await findAccount(acct.username);
  if (!updated) return json({ error: "Account not found" }, 404);
  // Other devices hold cookies for the old password and are now signed out;
  // this one gets a fresh cookie so it stays signed in.
  return signedInResponse(secret, updated, request);
}

async function deleteAccount(request: Request, context: Context | undefined, acct: Account): Promise<Response> {
  const parsed = (await body(request)) as { password?: unknown } | null;
  const password = typeof parsed?.password === "string" ? parsed.password : "";
  if (!password) return json({ error: "Password required" }, 400);

  const key = `${clientIp(context)}|${acct.username}`;
  const { blocked, retryAfter } = throttleState(key);
  if (blocked) return tooMany(retryAfter);
  if (!(await passwordMatches(acct, password))) {
    noteFailure(key);
    return json({ error: "Password is incorrect." }, 403);
  }
  clearFailures(key);

  const r = await removeAccount(acct);
  if (!r.ok) return json({ error: r.error }, r.status);
  await deleteDoc(stateKey(acct.username));
  return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
}

export default async function handler(request: Request, context: Context): Promise<Response> {
  const { pathname } = new URL(request.url);

  // CSRF first: state-changing requests must be same-origin, signed in or not.
  if (!sameOrigin(request)) return json({ error: "Forbidden origin" }, 403);

  // Public: a probe for checking a fresh deployment, plus sign in / sign out.
  if (pathname === "/api/auth" && request.method === "GET")
    return json({
      mode: "accounts",
      configured: Boolean(process.env.SESSION_SECRET) && (envAccounts().length > 0 || accountStoreAvailable()),
      registration: Boolean(process.env.SESSION_SECRET) && registrationOpen(),
    });
  if (pathname === "/api/login" && request.method === "POST") return login(request, context);
  if (pathname === "/api/register" && request.method === "POST") return register(request, context);
  if (pathname === "/api/logout" && request.method === "POST")
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });

  // Everything below needs a valid session — which also names the one account
  // whose document this request is allowed to touch.
  const secret = process.env.SESSION_SECRET ?? "";
  const signedIn = secret ? await sessionAccount(secret, readSessionCookie(request)) : null;
  if (!signedIn) return json({ error: "Sign in required" }, 401);
  const user = signedIn.user;

  if (pathname === "/api/bootstrap" && request.method === "GET") {
    const state = await loadState(user);
    return json({
      exercises: state.exercises,
      templates: state.templates,
      sessions: state.sessions,
      onedrive: { connected: false },
      user: whoAmI(user),
    });
  }

  /* ---------------- account settings ---------------- */

  if (pathname === "/api/account" && request.method === "GET")
    return json({
      ...whoAmI(user),
      canChangePassword: accountStoreAvailable(),
      canDelete: accountStoreAvailable() && !signedIn.account.inEnv,
    });
  if (pathname === "/api/account/password" && request.method === "POST")
    return changePassword(request, context, secret, signedIn.account);
  if (pathname === "/api/account" && request.method === "DELETE") return deleteAccount(request, context, signedIn.account);

  /* ---------------- OneDrive (not enabled on this deployment) ---------------- */

  if (pathname === "/api/onedrive/status" && request.method === "GET")
    return json({
      configured: false,
      connected: false,
      shareUrl: null,
      lastSyncAt: null,
      workbook: null,
    });

  if (pathname.startsWith("/api/onedrive/")) {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (pathname === "/api/onedrive/disconnect") return json({ ok: true });
    if (pathname === "/api/onedrive/sync")
      return json({
        connected: false,
        pulled: [],
        pushed: [],
        conflicts: [],
        created: [],
        extended: [],
        unchanged: 0,
      });
    return json({ error: "OneDrive sync is not enabled on this deployment." }, 501);
  }

  /* ---------------- workbook import ---------------- */

  if (pathname === "/api/import" && request.method === "POST") {
    const payload = (await body(request)) as { dryRun?: unknown } | null;
    const r = await importWorkbook(user, payload, !!payload?.dryRun);
    // The summary is what the Settings preview renders, so return it whole.
    return result(r);
  }

  /* ---------------- sessions ---------------- */

  const session = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (session) {
    const date = decodeURIComponent(session[1]);
    if (request.method === "PUT") return result(await saveSession(user, date, await body(request)));
    if (request.method === "DELETE") return result(await deleteSession(user, date));
    return json({ error: "Method not allowed" }, 405);
  }

  /* ---------------- exercises ---------------- */

  if (pathname === "/api/exercises" && request.method === "POST")
    return result(await createExercise(user, await body(request)));

  const exercise = /^\/api\/exercises\/([^/]+)$/.exec(pathname);
  if (exercise) {
    const id = decodeURIComponent(exercise[1]);
    if (request.method === "PATCH") return result(await updateExercise(user, id, await body(request)));
    if (request.method === "DELETE") return result(await deleteExercise(user, id));
    return json({ error: "Method not allowed" }, 405);
  }

  /* ---------------- templates ---------------- */

  if (pathname === "/api/templates" && request.method === "POST")
    return result(await createTemplate(user, await body(request)));

  const template = /^\/api\/templates\/([^/]+)$/.exec(pathname);
  if (template) {
    const id = decodeURIComponent(template[1]);
    if (request.method === "PATCH") return result(await updateTemplate(user, id, await body(request)));
    if (request.method === "DELETE") return result(await deleteTemplate(user, id));
    return json({ error: "Method not allowed" }, 405);
  }

  return json({ error: "Not found" }, 404);
}
