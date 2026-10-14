/**
 * Gym Tracker API — the entire backend, as one Netlify Function.
 *
 * Every route the SPA calls lives here; `config.path` matches `/api/*` ahead
 * of the SPA fallback in `netlify.toml`.
 *
 * - sign-in is username + password against the accounts in `APP_USERS` (see
 *   `lib/accounts.ts`) rather than a hosted provider, so the app owns its own
 *   login and serves any number of users;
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
  updateTemplate,
  type Result,
} from "../lib/state";
import { account, accounts, ownerUsername, passwordFingerprint, passwordMatches } from "../lib/accounts";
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

async function login(request: Request, context: Context | undefined): Promise<Response> {
  const secret = process.env.SESSION_SECRET ?? "";
  if (accounts().length === 0 || !secret)
    return json(
      {
        error:
          "Sign-in is not configured on this server yet: set APP_USERS (for example `paketic:your-password`) and SESSION_SECRET in the site's environment variables.",
      },
      503,
    );

  const parsed = (await body(request)) as { username?: unknown; password?: unknown } | null;
  const username = typeof parsed?.username === "string" ? parsed.username.trim().toLowerCase() : "";
  const submitted = typeof parsed?.password === "string" ? parsed.password : "";
  if (!username || !submitted) return json({ error: "Username and password required" }, 400);

  // Throttled per client *and* per name, so hammering one account cannot lock
  // everyone out — and naming someone else's account is not a shortcut in.
  const ip = (context as { ip?: string } | undefined)?.ip ?? "unknown";
  const key = `${ip}|${username}`;
  const { blocked, retryAfter } = throttleState(key);
  if (blocked)
    return json({ error: `Too many attempts. Try again in ${retryAfter}s.` }, 429, {
      "Retry-After": String(retryAfter),
    });

  const acct = account(username);
  if (!(await passwordMatches(acct, submitted))) {
    noteFailure(key);
    // One message for an unknown name and a wrong password alike.
    return json({ error: "Incorrect username or password." }, 401);
  }

  clearFailures(key);
  const signedIn = acct as { username: string; password: string };
  const token = await issueToken(secret, {
    user: signedIn.username,
    fingerprint: await passwordFingerprint(signedIn.password),
  });
  return json(
    { ok: true, user: { username: signedIn.username, owner: signedIn.username === ownerUsername() } },
    200,
    { "Set-Cookie": sessionCookie(token, request) },
  );
}

export default async function handler(request: Request, context: Context): Promise<Response> {
  const { pathname } = new URL(request.url);

  // CSRF first: state-changing requests must be same-origin, signed in or not.
  if (!sameOrigin(request)) return json({ error: "Forbidden origin" }, 403);

  // Public: a probe for checking a fresh deployment, plus sign in / sign out.
  if (pathname === "/api/auth" && request.method === "GET")
    return json({ mode: "accounts", configured: accounts().length > 0 });
  if (pathname === "/api/login" && request.method === "POST") return login(request, context);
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
      user: { username: user, owner: user === ownerUsername() },
    });
  }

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
