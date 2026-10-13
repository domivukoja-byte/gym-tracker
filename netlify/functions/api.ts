/**
 * Gym Tracker API — the entire backend, as one Netlify Function.
 *
 * Every route the SPA calls lives here; `config.path` matches `/api/*` ahead
 * of the SPA fallback in `netlify.toml`.
 *
 * - sign-in is a single-user passphrase (see `lib/session.ts`) rather than a
 *   hosted provider, so the app owns its own login;
 * - storage is one JSON document (see `lib/state.ts`) in Netlify Blobs;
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
import {
  clearCookie,
  clearFailures,
  issueToken,
  noteFailure,
  passphraseMatches,
  readSessionCookie,
  sameOrigin,
  sessionCookie,
  throttleState,
  verifyToken,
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
  const passphrase = process.env.APP_PASSPHRASE ?? "";
  const secret = process.env.SESSION_SECRET ?? "";
  if (!passphrase || !secret)
    return json(
      {
        error:
          "Sign-in is not configured on this server yet: set APP_PASSPHRASE and SESSION_SECRET in the site's environment variables.",
      },
      503,
    );

  const key = (context as { ip?: string } | undefined)?.ip ?? "unknown";
  const { blocked, retryAfter } = throttleState(key);
  if (blocked)
    return json({ error: `Too many attempts. Try again in ${retryAfter}s.` }, 429, {
      "Retry-After": String(retryAfter),
    });

  const parsed = (await body(request)) as { passphrase?: unknown } | null;
  const submitted = typeof parsed?.passphrase === "string" ? parsed.passphrase : "";
  if (!submitted) return json({ error: "Passphrase required" }, 400);

  if (!(await passphraseMatches(submitted, passphrase))) {
    noteFailure(key);
    return json({ error: "Incorrect passphrase." }, 401);
  }

  clearFailures(key);
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(await issueToken(secret), request) });
}

export default async function handler(request: Request, context: Context): Promise<Response> {
  const { pathname } = new URL(request.url);

  // CSRF first: state-changing requests must be same-origin, signed in or not.
  if (!sameOrigin(request)) return json({ error: "Forbidden origin" }, 403);

  // Public: a probe for checking a fresh deployment, plus sign in / sign out.
  if (pathname === "/api/auth" && request.method === "GET") return json({ mode: "passphrase" });
  if (pathname === "/api/login" && request.method === "POST") return login(request, context);
  if (pathname === "/api/logout" && request.method === "POST")
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });

  // Everything below needs a valid session.
  const secret = process.env.SESSION_SECRET ?? "";
  if (!secret || !(await verifyToken(secret, readSessionCookie(request))))
    return json({ error: "Sign in required" }, 401);

  if (pathname === "/api/bootstrap" && request.method === "GET") {
    const state = await loadState();
    return json({
      exercises: state.exercises,
      templates: state.templates,
      sessions: state.sessions,
      onedrive: { connected: false },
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
    const r = await importWorkbook(payload, !!payload?.dryRun);
    // The summary is what the Settings preview renders, so return it whole.
    return result(r);
  }

  /* ---------------- sessions ---------------- */

  const session = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (session) {
    const date = decodeURIComponent(session[1]);
    if (request.method === "PUT") return result(await saveSession(date, await body(request)));
    if (request.method === "DELETE") return result(await deleteSession(date));
    return json({ error: "Method not allowed" }, 405);
  }

  /* ---------------- exercises ---------------- */

  if (pathname === "/api/exercises" && request.method === "POST")
    return result(await createExercise(await body(request)));

  const exercise = /^\/api\/exercises\/([^/]+)$/.exec(pathname);
  if (exercise) {
    const id = decodeURIComponent(exercise[1]);
    if (request.method === "PATCH") return result(await updateExercise(id, await body(request)));
    if (request.method === "DELETE") return result(await deleteExercise(id));
    return json({ error: "Method not allowed" }, 405);
  }

  /* ---------------- templates ---------------- */

  if (pathname === "/api/templates" && request.method === "POST")
    return result(await createTemplate(await body(request)));

  const template = /^\/api\/templates\/([^/]+)$/.exec(pathname);
  if (template) {
    const id = decodeURIComponent(template[1]);
    if (request.method === "PATCH") return result(await updateTemplate(id, await body(request)));
    if (request.method === "DELETE") return result(await deleteTemplate(id));
    return json({ error: "Method not allowed" }, 405);
  }

  return json({ error: "Not found" }, 404);
}
