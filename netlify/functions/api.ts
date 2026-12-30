/**
 * Gym Tracker API — the entire backend, as one Netlify Function.
 *
 * Every route the SPA calls lives here; `config.path` matches `/api/*` ahead
 * of the SPA fallback in `netlify.toml`.
 *
 * - sign-in is username + password against the accounts in `APP_USERS` and
 *   the stored accounts (Netlify Database, or a local file for a local run —
 *   see `lib/accounts.ts`); people can sign up from the login screen and
 *   change their username or password, or delete their account, in Settings;
 * - storage is one JSON document per account (see `lib/state.ts`) in Netlify
 *   Blobs, so no one can reach another account's workouts — except the owner,
 *   who can download (never change) a backup of any account at `/api/admin/*`;
 * - `/api/sync` lets the owner's phone copy every account's data both ways
 *   between its local server and this site (`tools/sync.cjs`, key: SYNC_SECRET);
 * - responses are private/no-store and mutations must be same-origin;
 * - `/api/import` merges a workbook the browser parsed (see
 *   `src/lib/workbook.ts`); `/api/fetch-workbook` downloads a workbook from a
 *   pasted OneDrive/SharePoint share link so the browser can parse that too;
 * - `/api/rest-timer` lets a local server (Termux) post the rest timer's
 *   10-second and end-of-rest alerts as notifications, which work with the
 *   screen off and don't pause music (see `lib/restAlerts.ts`).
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
  type AppState,
  type Result,
} from "../lib/state";
import { importNutrition, restoreNutrition, saveNutritionDay, saveNutritionSettings } from "../lib/nutrition";
import { deleteDoc, readDoc, withLock, writeDoc } from "../lib/store";
import { checkSyncData, exportSnapshot, fingerprint, importData, SYNC_FORMAT, SYNC_VERSION } from "../lib/sync";
import { digestMatches } from "../lib/crypto";
import { downloadWorkbook } from "../lib/remoteWorkbook";
import { cancelRest, restAlertsAvailable, scheduleRest } from "../lib/restAlerts";
import {
  accountStoreAvailable,
  createAccount,
  envAccounts,
  findAccount,
  isEnvDerived,
  listAccounts,
  ownerUsername,
  passwordFingerprint,
  passwordMatches,
  registrationOpen,
  removeAccount,
  renameAccount,
  renameProblem,
  setPassword,
  usernameOk,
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

const whoAmI = async (username: string) => ({ username, owner: username === (await ownerUsername()) });

/** A fresh session cookie for the credential currently in force for `acct`. */
async function signedInResponse(secret: string, acct: Account, request: Request, status = 200): Promise<Response> {
  const token = await issueToken(secret, { user: acct.username, fingerprint: await passwordFingerprint(acct) });
  return json({ ok: true, user: await whoAmI(acct.username) }, status, {
    "Set-Cookie": sessionCookie(token, request),
  });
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

async function changeUsername(
  request: Request,
  context: Context | undefined,
  secret: string,
  acct: Account,
): Promise<Response> {
  const parsed = (await body(request)) as { newUsername?: unknown; password?: unknown } | null;
  const next = typeof parsed?.newUsername === "string" ? parsed.newUsername.trim().toLowerCase() : "";
  const password = typeof parsed?.password === "string" ? parsed.password : "";
  if (!next || !password) return json({ error: "New username and current password required" }, 400);

  const key = `${clientIp(context)}|${acct.username}`;
  const { blocked, retryAfter } = throttleState(key);
  if (blocked) return tooMany(retryAfter);
  if (!(await passwordMatches(acct, password))) {
    noteFailure(key);
    return json({ error: "Password is incorrect." }, 403);
  }
  clearFailures(key);

  const problem = await renameProblem(acct, next);
  if (problem && !problem.ok) return json({ error: problem.error }, problem.status);

  // Copy the workouts across first, so a failed rename can never strand them.
  const doc = await readDoc(stateKey(acct.username));
  if (doc) await writeDoc(stateKey(next), doc);
  const r = await renameAccount(acct, next, password);
  if (!r.ok) {
    if (doc) await deleteDoc(stateKey(next));
    return json({ error: r.error }, r.status);
  }
  await deleteDoc(stateKey(acct.username));

  const updated = await findAccount(next);
  if (!updated) return json({ error: "Account not found" }, 404);
  // Other devices still hold cookies for the old name and are signed out;
  // this one gets a fresh cookie.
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

/* ---------------- owner: read-only backups of every account ---------------- */

const isWorkoutDoc = (doc: AppState | null): doc is AppState =>
  !!doc && Array.isArray(doc.exercises) && Array.isArray(doc.templates) && Array.isArray(doc.sessions);

/**
 * The owner (first `APP_USERS` account) can download a backup of any account, so someone who
 * loses access can get their history back: they sign up again and use Settings → Import workouts.
 *
 * Read-only by design: only GET is answered, and documents are read directly — not through
 * `loadState`, which would create a missing one. Nothing here can change anyone's data.
 */
async function adminRoutes(request: Request, user: string, pathname: string): Promise<Response> {
  const owner = await ownerUsername();
  if (!owner || user !== owner)
    return json({ error: "Only the owner of this tracker can download other accounts' backups." }, 403);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);

  if (pathname === "/api/admin/backups") {
    const accounts: {
      username: string;
      owner: boolean;
      /** `empty`: never opened the app, so nothing is saved yet. */
      status: "saved" | "empty" | "unreadable";
      sessions: number;
      lastSession: string | null;
    }[] = [];
    for (const username of await listAccounts()) {
      let status: "saved" | "empty" | "unreadable" = "empty";
      let doc: AppState | null = null;
      try {
        const got = await readDoc<AppState>(stateKey(username));
        if (isWorkoutDoc(got)) {
          doc = got;
          status = "saved";
        } else if (got) status = "unreadable";
      } catch (e) {
        status = "unreadable";
        console.error("admin backups: can't read", stateKey(username), e);
      }
      accounts.push({
        username,
        owner: username === owner,
        status,
        sessions: doc ? doc.sessions.length : 0,
        lastSession: doc ? doc.sessions.reduce<string | null>((m, s) => (m === null || s.date > m ? s.date : m), null) : null,
      });
    }
    return json({ accounts });
  }

  const one = /^\/api\/admin\/backups\/([^/]+)$/.exec(pathname);
  if (one) {
    let name = "";
    try {
      name = decodeURIComponent(one[1]).trim().toLowerCase();
    } catch {
      /* malformed escape: rejected below */
    }
    if (!usernameOk(name)) return json({ error: "Invalid username" }, 400);
    const doc = await readDoc<AppState>(stateKey(name));
    if (!doc) return json({ error: `“${name}” has no saved workouts.` }, 404);
    if (!isWorkoutDoc(doc)) return json({ error: `The saved data of “${name}” can't be read.` }, 500);
    // The same shape as Settings → JSON backup, which Settings → Import workouts restores.
    return json({
      exercises: doc.exercises,
      templates: doc.templates,
      sessions: doc.sessions,
      nutrition: doc.nutrition ?? [],
      nutrition_settings: doc.nutrition_settings?.[0] ?? null,
    });
  }

  return json({ error: "Not found" }, 404);
}

/* ---------------- phone ⇄ site sync (tools/sync.cjs) ---------------- */

/** Netlify refuses bodies above ~6 MB; stay clear of it with a clear message. */
const MAX_SYNC_BYTES = 5_500_000;

/**
 * The phone's sync reads (GET) and replaces (PUT) every account's data here. It is not a browser
 * route: it takes no cookie, only `Authorization: Bearer <SYNC_SECRET>`, so cross-site requests
 * can't use it. Off unless SYNC_SECRET (at least 32 characters) is set on the site.
 */
async function syncRoute(request: Request, context: Context): Promise<Response> {
  // `sync: true` tells the phone this site has sync (an older version answers 401 "Sign in required").
  const refuse = (error: string, status: number) => json({ error, sync: true }, status);
  const expected = process.env.SYNC_SECRET ?? "";
  if (!expected) return refuse("Sync isn't set up on this site: SYNC_SECRET is missing from its environment variables.", 503);
  if (expected.length < 32)
    return refuse("SYNC_SECRET on the site is too short: use at least 32 characters (e.g. 64 random hex digits).", 503);

  const key = `sync|${clientIp(context)}`;
  const { blocked, retryAfter } = throttleState(key);
  if (blocked) return json({ error: `Too many attempts. Try again in ${retryAfter}s.`, sync: true }, 429, { "Retry-After": String(retryAfter) });
  const token = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  if (!token || !(await digestMatches(token, expected))) {
    noteFailure(key);
    return refuse("The sync key doesn't match this site's SYNC_SECRET.", 401);
  }
  clearFailures(key);

  if (request.method === "GET")
    return withLock("sync", async () => {
      const snapshot = await exportSnapshot();
      return json({ ...snapshot, fingerprint: await fingerprint(snapshot) });
    });

  if (request.method === "PUT") {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_SYNC_BYTES) return json({ error: "Too much data for one sync request." }, 413);
    let payload: { format?: unknown; version?: unknown; basedOn?: unknown; data?: unknown } | null = null;
    try {
      payload = JSON.parse(text);
    } catch {
      /* answered below */
    }
    if (!payload || payload.format !== SYNC_FORMAT || typeof payload.basedOn !== "string")
      return json({ error: "Bad sync request." }, 400);
    if (payload.version !== SYNC_VERSION)
      return json({ error: `The phone and the site run different versions of the sync (${String(payload.version)} and ${SYNC_VERSION}). Update both, then sync again.` }, 409);
    const data = checkSyncData(payload.data);
    if (typeof data === "string") return json({ error: `Refused: ${data}` }, 400);
    const basedOn = payload.basedOn;

    return withLock("sync", async () => {
      // Someone may have saved a workout here since the phone read the data: then start over.
      const current = await exportSnapshot();
      if ((await fingerprint(current)) !== basedOn)
        return json({ error: "Something changed on the site during the sync. Nothing was changed — sync again." }, 409);
      if (Object.keys(data.accounts).length > 0 && !current.accountStore)
        return refuse("This site has no account storage (Netlify Database), so accounts can't be synced to it.", 503);
      const done = await importData(data, current);
      return json({ ok: true, ...done, fingerprint: await fingerprint(data) });
    });
  }

  return json({ error: "Method not allowed" }, 405);
}

export default async function handler(request: Request, context: Context): Promise<Response> {
  try {
    return await route(request, context);
  } catch (e) {
    // e.g. the saved document can't be read: fail the request, change nothing.
    console.error("api error:", request.method, new URL(request.url).pathname, e);
    return json({ error: "Couldn't read or save your data just now. Nothing was changed — try again." }, 500);
  }
}

async function route(request: Request, context: Context): Promise<Response> {
  const { pathname } = new URL(request.url);

  // The phone's sync authenticates with its own key, never a cookie, so the browser CSRF check doesn't apply.
  if (pathname === "/api/sync") return syncRoute(request, context);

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

  // Every route below reads the account's document, changes it and writes it back, so two
  // requests at once could overwrite each other (a refresh during a workout does exactly that:
  // an autosave and a page load together). They run one at a time per account instead. Routes
  // that don't touch the document and can be slow stay outside the queue.
  if (pathname === "/api/fetch-workbook" || pathname === "/api/rest-timer")
    return signedInRoutes(request, context, secret, signedIn, pathname);
  // The owner's backup download only reads other accounts' documents, never its own.
  if (pathname === "/api/admin" || pathname.startsWith("/api/admin/")) return adminRoutes(request, signedIn.user, pathname);
  return withLock(`account:${signedIn.user}`, () => signedInRoutes(request, context, secret, signedIn, pathname));
}

async function signedInRoutes(
  request: Request,
  context: Context,
  secret: string,
  signedIn: { user: string; account: Account },
  pathname: string,
): Promise<Response> {
  const user = signedIn.user;

  if (pathname === "/api/bootstrap" && request.method === "GET") {
    const state = await loadState(user);
    return json({
      exercises: state.exercises,
      templates: state.templates,
      sessions: state.sessions,
      nutrition: state.nutrition ?? [],
      nutrition_settings: state.nutrition_settings?.[0] ?? null,
      user: await whoAmI(user),
    });
  }

  /* ---------------- account settings ---------------- */

  if (pathname === "/api/account" && request.method === "GET")
    return json({
      ...(await whoAmI(user)),
      canChangePassword: accountStoreAvailable(),
      canChangeUsername: accountStoreAvailable(),
      canDelete: accountStoreAvailable() && !(await isEnvDerived(signedIn.account)),
    });
  if (pathname === "/api/account/password" && request.method === "POST")
    return changePassword(request, context, secret, signedIn.account);
  if (pathname === "/api/account/username" && request.method === "POST")
    return changeUsername(request, context, secret, signedIn.account);
  if (pathname === "/api/account" && request.method === "DELETE") return deleteAccount(request, context, signedIn.account);

  /* ---------------- rest timer alerts ---------------- */

  // `alerts: true` tells the page the server will notify, so it stays quiet itself.
  if (pathname === "/api/rest-timer" && request.method === "POST") {
    const payload = (await body(request)) as { seconds?: unknown } | null;
    const seconds = payload?.seconds;
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600)
      return json({ error: "seconds must be a whole number from 1 to 3600" }, 400);
    if (!restAlertsAvailable()) return json({ alerts: false });
    scheduleRest(user, seconds);
    return json({ alerts: true });
  }
  if (pathname === "/api/rest-timer" && request.method === "DELETE") {
    if (restAlertsAvailable()) cancelRest(user);
    return json({ alerts: restAlertsAvailable() });
  }

  /* ---------------- workbook import ---------------- */

  // Download a workbook from a pasted share link; the browser parses it and
  // previews the import exactly as for a file picked from disk.
  if (pathname === "/api/fetch-workbook" && request.method === "POST") {
    const payload = (await body(request)) as { url?: unknown } | null;
    const got = await downloadWorkbook(typeof payload?.url === "string" ? payload.url : "");
    if (!got.ok) {
      console.warn("fetch-workbook failed:", got.status, got.detail?.join(" | "));
      return json({ error: got.error, detail: got.detail }, got.status);
    }
    return new Response(new Uint8Array(got.bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "private, no-store",
        "X-Filename": encodeURIComponent(got.filename),
      },
    });
  }

  if (pathname === "/api/import" && request.method === "POST") {
    const payload = (await body(request)) as { dryRun?: unknown } | null;
    const r = await importWorkbook(user, payload, !!payload?.dryRun);
    // A JSON backup may carry nutrition days and goals too: restore them after the workouts.
    if (r.ok && !payload?.dryRun) {
      const n = await restoreNutrition(user, payload);
      if (!n.ok) return result(n);
      if (n.value) return json({ ok: true, ...r.value, nutrition: n.value });
    }
    // The summary is what the Settings preview renders, so return it whole.
    return result(r);
  }

  /* ---------------- nutrition ---------------- */

  if (pathname === "/api/nutrition/import" && request.method === "POST")
    return result(await importNutrition(user, await body(request)));

  if (pathname === "/api/nutrition-settings" && request.method === "PUT")
    return result(await saveNutritionSettings(user, await body(request)));

  const nutritionDay = /^\/api\/nutrition\/([^/]+)$/.exec(pathname);
  if (nutritionDay) {
    if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
    return result(await saveNutritionDay(user, decodeURIComponent(nutritionDay[1]), await body(request)));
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
