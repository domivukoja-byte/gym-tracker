import { createFreebuffAuth, isSameOriginRequest, type FreebuffAuth } from "@freebuff/auth";
import { Hono, type Context } from "hono";
import { migrate, seedIfEmpty } from "./db";
import {
  SyncError,
  disconnect as odDisconnect,
  finishConnect,
  getStatus as odStatus,
  runSync,
  startConnect,
} from "./onedrive";
import type { Bindings, D1Like, User } from "./types";

/**
 * Gym Tracker API.
 * - auth.wrap intercepts /auth/freebuff/*; every /api route requires getUser.
 * - All rows keyed by user.sub (auth subject), never client-supplied identity.
 * - Mutations require same-origin (CSRF); responses are private/no-store.
 */

type Variables = { user: User };

let auth: FreebuffAuth | undefined;
function theAuth(): FreebuffAuth {
  if (!auth) throw new Error("auth not initialized");
  return auth;
}

let ready: Promise<void> | null = null;
function ensureSchema(db: D1Like): Promise<void> {
  ready ??= migrate(db).catch((e) => {
    ready = null;
    throw e;
  });
  return ready;
}

const api = new Hono<{ Bindings: Bindings; Variables: Variables }>();

api.use("*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await ensureSchema(c.env.DB as unknown as D1Like);
  await next();
});

// CSRF first: state-changing requests must be same-origin, whatever the auth state.
api.use("*", async (c, next) => {
  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") {
    if (!isSameOriginRequest(c.req.raw, c.env.APP_ORIGIN))
      return c.json({ error: "Forbidden origin" }, 403);
  }
  await next();
});

// Server-side authorization for every API route.
api.use("*", async (c, next) => {
  const user = await theAuth().getUser(c.req.raw);
  if (!user) return c.json({ error: "Sign in required" }, 401);
  c.set("user", user);
  await next();
});

const dbOf = (c: { env: Bindings }) => c.env.DB as unknown as D1Like;
const slugOk = (s: string) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(s);
const dateOk = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/* ---------------- bootstrap ---------------- */

api.get("/api/bootstrap", async (c) => {
  const sub = c.get("user").sub;
  const db = dbOf(c);
  await seedIfEmpty(db, sub);

  const exercises = (
    await db
      .prepare(
        "SELECT id, name, muscle_group, formula, warmup_slots, working_sets, order_index FROM exercises WHERE user_sub = ? ORDER BY order_index, id",
      )
      .bind(sub)
      .all<{
        id: string;
        name: string;
        muscle_group: string;
        formula: string;
        warmup_slots: number;
        working_sets: number;
        order_index: number;
      }>()
  ).results.map((r) => ({
    id: r.id,
    name: r.name,
    group: r.muscle_group,
    formula: r.formula,
    warmup_slots: r.warmup_slots,
    working_sets: r.working_sets,
    order_index: r.order_index,
  }));

  const templateRows = (
    await db
      .prepare("SELECT id, name FROM templates WHERE user_sub = ? ORDER BY id")
      .bind(sub)
      .all<{ id: string; name: string }>()
  ).results;
  const itemRows = (
    await db
      .prepare(
        "SELECT template_id, exercise_id, position, target_sets FROM template_items WHERE user_sub = ? ORDER BY template_id, position",
      )
      .bind(sub)
      .all<{ template_id: string; exercise_id: string; position: number; target_sets: number }>()
  ).results;
  const templates = templateRows.map((t) => ({
    id: t.id,
    name: t.name,
    items: itemRows
      .filter((i) => i.template_id === t.id)
      .map((i) => ({ exercise_id: i.exercise_id, target_sets: i.target_sets })),
  }));

  const sessionRows = (
    await db
      .prepare("SELECT date, template_id, notes FROM sessions WHERE user_sub = ? ORDER BY date")
      .bind(sub)
      .all<{ date: string; template_id: string | null; notes: string | null }>()
  ).results;
  const itemAll = (
    await db
      .prepare(
        "SELECT date, exercise_id, position FROM session_items WHERE user_sub = ? ORDER BY date, position",
      )
      .bind(sub)
      .all<{ date: string; exercise_id: string; position: number }>()
  ).results;
  const setAll = (
    await db
      .prepare(
        "SELECT date, exercise_id, position, warmup, reps, weight FROM sets WHERE user_sub = ? ORDER BY date, exercise_id, position",
      )
      .bind(sub)
      .all<{
        date: string;
        exercise_id: string;
        position: number;
        warmup: number;
        reps: number | null;
        weight: number | null;
      }>()
  ).results;

  const setsBy = new Map<string, { warmup: boolean; reps: number | null; weight: number | null }[]>();
  for (const s of setAll) {
    const key = s.date + "|" + s.exercise_id;
    const arr = setsBy.get(key) ?? [];
    arr.push({ warmup: !!s.warmup, reps: s.reps, weight: s.weight });
    setsBy.set(key, arr);
  }
  const itemsByDate = new Map<string, { exercise_id: string; sets: unknown[] }[]>();
  for (const it of itemAll) {
    const arr = itemsByDate.get(it.date) ?? [];
    arr.push({
      exercise_id: it.exercise_id,
      sets: setsBy.get(it.date + "|" + it.exercise_id) ?? [],
    });
    itemsByDate.set(it.date, arr);
  }
  const sessions = sessionRows.map((s) => ({
    date: s.date,
    template_id: s.template_id,
    notes: s.notes,
    items: itemsByDate.get(s.date) ?? [],
  }));

  const od = await db
    .prepare(
      "SELECT 1 AS x FROM onedrive WHERE user_sub = ? AND (refresh_token IS NOT NULL OR access_token IS NOT NULL)",
    )
    .bind(sub)
    .first();

  return c.json({ exercises, templates, sessions, onedrive: { connected: !!od } });
});

/* ---------------- OneDrive / Excel sync ---------------- */

function odErr(c: Context<{ Bindings: Bindings; Variables: Variables }>, e: unknown): Response {
  if (e instanceof SyncError) return c.json({ error: e.message }, e.status);
  console.warn(`onedrive sync error: ${e instanceof Error ? e.message : String(e)}`);
  return c.json({ error: "OneDrive sync failed unexpectedly." }, 500);
}

api.get("/api/onedrive/status", async (c) => {
  try {
    return c.json(await odStatus(dbOf(c), c.get("user").sub, c.env));
  } catch (e) {
    return odErr(c, e);
  }
});

api.post("/api/onedrive/connect", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { shareUrl?: unknown } | null;
  const shareUrl = typeof body?.shareUrl === "string" ? body.shareUrl.trim() : "";
  if (!shareUrl) return c.json({ error: "Sharing URL required" }, 400);
  try {
    return c.json(await startConnect(dbOf(c), c.get("user").sub, c.env, shareUrl));
  } catch (e) {
    return odErr(c, e);
  }
});

api.get("/api/onedrive/callback", async (c) => {
  const sub = c.get("user").sub;
  const params = new URL(c.req.url).searchParams;
  try {
    await finishConnect(dbOf(c), sub, c.env, params);
    return c.redirect(`${c.env.APP_ORIGIN}/settings?onedrive=connected`, 302);
  } catch (e) {
    const detail = encodeURIComponent((e instanceof Error ? e.message : "Connection failed").slice(0, 300));
    return c.redirect(`${c.env.APP_ORIGIN}/settings?onedrive=error&detail=${detail}`, 302);
  }
});

api.post("/api/onedrive/disconnect", async (c) => {
  try {
    await odDisconnect(dbOf(c), c.get("user").sub);
    return c.json({ ok: true });
  } catch (e) {
    return odErr(c, e);
  }
});

api.post("/api/onedrive/sync", async (c) => {
  try {
    return c.json(await runSync(c.env, dbOf(c), c.get("user").sub));
  } catch (e) {
    return odErr(c, e);
  }
});

/* ---------------- sessions ---------------- */

interface SessionPayload {
  template_id?: string | null;
  notes?: string | null;
  items: { exercise_id: string; sets: { warmup: boolean; reps: number | null; weight: number | null }[] }[];
}

api.put("/api/sessions/:date", async (c) => {
  const date = c.req.param("date");
  if (!dateOk(date)) return c.json({ error: "Bad date" }, 400);
  const sub = c.get("user").sub;
  const body = (await c.req.json().catch(() => null)) as SessionPayload | null;
  if (!body || !Array.isArray(body.items) || body.items.length > 100)
    return c.json({ error: "Bad payload" }, 400);

  const known = new Set(
    (
      await dbOf(c).prepare("SELECT id FROM exercises WHERE user_sub = ?").bind(sub).all<{ id: string }>()
    ).results.map((r) => r.id),
  );

  const stmts: ReturnType<D1Like["prepare"]>[] = [
    dbOf(c).prepare("DELETE FROM sets WHERE user_sub = ? AND date = ?").bind(sub, date),
    dbOf(c).prepare("DELETE FROM session_items WHERE user_sub = ? AND date = ?").bind(sub, date),
    dbOf(c).prepare("DELETE FROM sessions WHERE user_sub = ? AND date = ?").bind(sub, date),
  ];
  if (body.items.length > 0) {
    stmts.push(
      dbOf(c)
        .prepare("INSERT INTO sessions (user_sub, date, template_id, notes) VALUES (?,?,?,?)")
        .bind(sub, date, body.template_id ?? null, body.notes ?? null),
    );
    body.items.forEach((item, pos) => {
      if (!known.has(item.exercise_id) || !Array.isArray(item.sets)) return;
      stmts.push(
        dbOf(c)
          .prepare(
            "INSERT INTO session_items (user_sub, date, exercise_id, position) VALUES (?,?,?,?)",
          )
          .bind(sub, date, item.exercise_id, pos),
      );
      item.sets.forEach((s, idx) => {
        const reps = s?.reps == null ? null : Math.max(0, Math.min(999, Math.round(Number(s.reps))));
        const weight =
          s?.weight == null ? null : Math.max(0, Math.min(2000, Number(s.weight)));
        stmts.push(
          dbOf(c)
            .prepare(
              "INSERT INTO sets (user_sub, date, exercise_id, position, warmup, reps, weight) VALUES (?,?,?,?,?,?,?)",
            )
            .bind(sub, date, item.exercise_id, idx, s?.warmup ? 1 : 0, reps, weight),
        );
      });
    });
  }
  await dbOf(c).batch(stmts);
  return c.json({ ok: true });
});

api.delete("/api/sessions/:date", async (c) => {
  const date = c.req.param("date");
  if (!dateOk(date)) return c.json({ error: "Bad date" }, 400);
  const sub = c.get("user").sub;
  await dbOf(c).batch([
    dbOf(c).prepare("DELETE FROM sets WHERE user_sub = ? AND date = ?").bind(sub, date),
    dbOf(c).prepare("DELETE FROM session_items WHERE user_sub = ? AND date = ?").bind(sub, date),
    dbOf(c).prepare("DELETE FROM sessions WHERE user_sub = ? AND date = ?").bind(sub, date),
  ]);
  return c.json({ ok: true });
});

/* ---------------- exercises ---------------- */

const GROUPS = new Set(["PUSH", "PULL", "LEGS"]);
const FORMULAS = new Set(["brzycki", "epley", "mayhew075", "exponential055"]);

api.post("/api/exercises", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.name !== "string" || !body.name.trim())
    return c.json({ error: "Name required" }, 400);
  const group = GROUPS.has(body.muscle_group) ? body.muscle_group : "PUSH";
  const formula = FORMULAS.has(body.formula) ? body.formula : "brzycki";
  const sub = c.get("user").sub;
  const db = dbOf(c);

  const base =
    body.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "exercise";
  const existing = (
    await db.prepare("SELECT id FROM exercises WHERE user_sub = ?").bind(sub).all<{ id: string }>()
  ).results.map((r) => r.id);
  let id = base;
  for (let i = 2; existing.includes(id); i++) id = `${base}-${i}`;
  if (!slugOk(id)) return c.json({ error: "Bad id" }, 400);

  const maxOrder = await db
    .prepare("SELECT COALESCE(MAX(order_index), -1) AS m FROM exercises WHERE user_sub = ?")
    .bind(sub)
    .first<{ m: number }>();
  await db
    .prepare(
      "INSERT INTO exercises (user_sub, id, name, muscle_group, formula, warmup_slots, working_sets, order_index) VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(
      sub,
      id,
      body.name.trim().slice(0, 80),
      group,
      formula,
      clampInt(body.warmup_slots, 0, 6, 1),
      clampInt(body.working_sets, 1, 12, 4),
      (maxOrder?.m ?? -1) + 1,
    )
    .run();
  return c.json({ ok: true, id });
});

api.patch("/api/exercises/:id", async (c) => {
  const id = c.req.param("id");
  if (!slugOk(id)) return c.json({ error: "Bad id" }, 400);
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "Bad payload" }, 400);
  const sub = c.get("user").sub;
  const db = dbOf(c);
  const cur = await db
    .prepare("SELECT * FROM exercises WHERE user_sub = ? AND id = ?")
    .bind(sub, id)
    .first();
  if (!cur) return c.json({ error: "Not found" }, 404);
  await db
    .prepare(
      "UPDATE exercises SET name = ?, muscle_group = ?, formula = ?, warmup_slots = ?, working_sets = ? WHERE user_sub = ? AND id = ?",
    )
    .bind(
      typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : (cur as { name: string }).name,
      GROUPS.has(body.muscle_group) ? body.muscle_group : (cur as { muscle_group: string }).muscle_group,
      FORMULAS.has(body.formula) ? body.formula : (cur as { formula: string }).formula,
      clampInt(body.warmup_slots, 0, 6, (cur as { warmup_slots: number }).warmup_slots),
      clampInt(body.working_sets, 1, 12, (cur as { working_sets: number }).working_sets),
      sub,
      id,
    )
    .run();
  return c.json({ ok: true });
});

api.delete("/api/exercises/:id", async (c) => {
  const id = c.req.param("id");
  if (!slugOk(id)) return c.json({ error: "Bad id" }, 400);
  const sub = c.get("user").sub;
  const db = dbOf(c);
  const used = await db
    .prepare("SELECT 1 AS x FROM session_items WHERE user_sub = ? AND exercise_id = ? LIMIT 1")
    .bind(sub, id)
    .first();
  if (used) return c.json({ error: "Exercise has logged history; it cannot be deleted." }, 409);
  await db.batch([
    db.prepare("DELETE FROM template_items WHERE user_sub = ? AND exercise_id = ?").bind(sub, id),
    db.prepare("DELETE FROM exercises WHERE user_sub = ? AND id = ?").bind(sub, id),
  ]);
  return c.json({ ok: true });
});

/* ---------------- templates ---------------- */

api.post("/api/templates", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body.name !== "string" || !body.name.trim())
    return c.json({ error: "Name required" }, 400);
  const sub = c.get("user").sub;
  const db = dbOf(c);
  const base =
    body.name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "template";
  const existing = (
    await db.prepare("SELECT id FROM templates WHERE user_sub = ?").bind(sub).all<{ id: string }>()
  ).results.map((r) => r.id);
  let id = base;
  for (let i = 2; existing.includes(id); i++) id = `${base}-${i}`;

  const stmts: ReturnType<D1Like["prepare"]>[] = [
    db.prepare("INSERT INTO templates (user_sub, id, name) VALUES (?,?,?)").bind(sub, id, body.name.trim().slice(0, 60)),
  ];
  const items = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
  items.forEach((it: { exercise_id?: string; target_sets?: number }, pos: number) => {
    if (typeof it?.exercise_id !== "string") return;
    stmts.push(
      db
        .prepare(
          "INSERT INTO template_items (user_sub, template_id, exercise_id, position, target_sets) VALUES (?,?,?,?,?)",
        )
        .bind(sub, id, it.exercise_id, pos, clampInt(it.target_sets, 1, 12, 4)),
    );
  });
  await db.batch(stmts);
  return c.json({ ok: true, id });
});

api.patch("/api/templates/:id", async (c) => {
  const id = c.req.param("id");
  if (!slugOk(id)) return c.json({ error: "Bad id" }, 400);
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "Bad payload" }, 400);
  const sub = c.get("user").sub;
  const db = dbOf(c);
  const cur = await db
    .prepare("SELECT * FROM templates WHERE user_sub = ? AND id = ?")
    .bind(sub, id)
    .first<{ name: string } | null>();
  if (!cur) return c.json({ error: "Not found" }, 404);

  const stmts: ReturnType<D1Like["prepare"]>[] = [];
  if (typeof body.name === "string" && body.name.trim())
    stmts.push(
      db.prepare("UPDATE templates SET name = ? WHERE user_sub = ? AND id = ?").bind(body.name.trim().slice(0, 60), sub, id),
    );
  if (Array.isArray(body.items)) {
    stmts.push(db.prepare("DELETE FROM template_items WHERE user_sub = ? AND template_id = ?").bind(sub, id));
    body.items.slice(0, 50).forEach((it: { exercise_id?: string; target_sets?: number }, pos: number) => {
      if (typeof it?.exercise_id !== "string") return;
      stmts.push(
        db
          .prepare(
            "INSERT INTO template_items (user_sub, template_id, exercise_id, position, target_sets) VALUES (?,?,?,?,?)",
          )
          .bind(sub, id, it.exercise_id, pos, clampInt(it.target_sets, 1, 12, 4)),
      );
    });
  }
  if (stmts.length) await db.batch(stmts);
  return c.json({ ok: true });
});

api.delete("/api/templates/:id", async (c) => {
  const id = c.req.param("id");
  if (!slugOk(id)) return c.json({ error: "Bad id" }, 400);
  const sub = c.get("user").sub;
  const db = dbOf(c);
  await db.batch([
    db.prepare("DELETE FROM template_items WHERE user_sub = ? AND template_id = ?").bind(sub, id),
    db.prepare("DELETE FROM templates WHERE user_sub = ? AND id = ?").bind(sub, id),
  ]);
  return c.json({ ok: true });
});

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/* ---------------- top-level handler ---------------- */

let app: ((request: Request, env: Bindings) => Promise<Response>) | undefined;

function setup(env: Bindings) {
  // One auth instance per isolate (caches discovery + signing keys).
  // allowInsecureLocalhost is set only for loopback http development.
  const loopback = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(env.APP_ORIGIN);
  // Safe diagnostics: log only method, path and status of Freebuff calls —
  // never bodies, query strings, codes, cookies or tokens.
  const diagnosedFetch: typeof fetch = async (input, init) => {
    const path = new URL(input.toString()).pathname;
    try {
      const res = await fetch(input, init);
      console.warn(`freebuff ${init?.method ?? "GET"} ${path} -> ${res.status}`);
      return res;
    } catch (e) {
      console.warn(`freebuff ${init?.method ?? "GET"} ${path} threw: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
  };
  auth ??= createFreebuffAuth({
    clientId: env.FREEBUFF_CLIENT_ID,
    issuer: env.FREEBUFF_ISSUER,
    baseUrl: env.APP_ORIGIN,
    fetch: diagnosedFetch,
    ...(loopback ? { allowInsecureLocalhost: true } : {}),
  });
  app ??= auth.wrap(async (request: Request, env: Bindings) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return api.fetch(request, env);
    return env.ASSETS.fetch(request);
  });
  return app;
}

export default {
  fetch(request: Request, env: Bindings): Promise<Response> {
    return setup(env)(request, env);
  },
};
