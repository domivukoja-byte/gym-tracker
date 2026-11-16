/**
 * End-to-end test for the Netlify API.
 *
 * Runs the real handler: `netlify/functions/api.ts` is bundled with esbuild
 * exactly as Netlify's function builder does (bundle, platform node), then the
 * default export is called with real `Request` objects. Without Netlify Blobs
 * credentials the storage layer exercises its local file fallback, so this
 * covers routing, auth, CSRF and every mutation.
 *
 *   node tools/test-netlify-api.cjs
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".tmp", "netlify-api.mjs");
const SEED = path.join(ROOT, "data", "seed.json");

/** The file fallback keeps one document per account (see netlify/lib/store.ts). */
const dataFile = (user) => path.join(ROOT, ".data", `state_${user}.json`);

// Two accounts: the owner (first in APP_USERS, so it inherits the workbook
// history) and a second one, used to prove accounts cannot see each other.
const OWNER = "paketic";
const OWNER_PASSWORD = "correct horse battery staple";
const OTHER = "alex";
const OTHER_PASSWORD = "another-long-secret";
const SECRET = "test-session-secret";
const BASE = "http://localhost:8888";

let handler;
let cookie = "";
let passed = 0;

/** The seed is generated from the workbook by tools/extract_gym.py. */
const seedFile = JSON.parse(fs.readFileSync(SEED, "utf8"));
const seededSessions = seedFile.sessions.length;

/** seed.json spells the sort position `order`; the app calls it order_index. */
const wantExercise = (e) => ({
  id: e.id,
  name: e.name,
  group: e.group,
  formula: e.formula,
  warmup_slots: e.warmup_slots,
  working_sets: e.working_sets,
  order_index: e.order,
});
const wantSession = (s) => ({ date: s.date, template_id: null, notes: null, items: s.items });

function check(name) {
  passed += 1;
  console.log(`  ok  ${name}`);
}

function req(method, pathname, opts = {}) {
  const headers = {};
  if (opts.origin !== null) headers.Origin = opts.origin ?? BASE;
  if (cookie && opts.auth !== false) headers.Cookie = opts.cookie ?? cookie;
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  }
  return new Request(`${BASE}${pathname}`, { method, headers, body });
}

const call = (request, ip = "10.0.0.1") => handler(request, { ip, params: {} });

async function jsonAfter(res) {
  return { res, body: await res.json().catch(() => null) };
}

async function main() {
  // 1. Bundle the way Netlify does: TypeScript, bundled, node platform.
  await esbuild.build({
    entryPoints: [path.join(ROOT, "netlify", "functions", "api.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: OUT,
    logLevel: "warning",
    // Netlify's function bundler injects `require` into ESM output the same
    // way, so CommonJS dependencies (the database driver) can load.
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  });
  fs.rmSync(dataFile(OWNER), { force: true });
  fs.rmSync(dataFile(OTHER), { force: true });

  process.env.APP_USERS = `${OWNER}:${OWNER_PASSWORD},${OTHER}:${OTHER_PASSWORD}`;
  process.env.SESSION_SECRET = SECRET;
  // Hermetic: no Netlify Database here, so accounts come from APP_USERS only
  // and sign-up / password changes report themselves unavailable.
  delete process.env.NETLIFY_DB_URL;

  const mod = await import(pathToFileURL(OUT).href);
  handler = mod.default;
  assert.equal(typeof handler, "function", "handler default export");
  assert.equal(mod.config.path, "/api/*", "function routed to /api/*");
  check("bundles and exports a handler with config.path = /api/*");

  // 2. Public: the SPA asks how to sign in.
  {
    const { res, body } = await jsonAfter(await call(req("GET", "/api/auth")));
    assert.equal(res.status, 200);
    assert.equal(body.mode, "accounts");
    assert.equal(body.configured, true);
    assert.equal(body.users, undefined, "the probe never lists the accounts");
    check("GET /api/auth reports username + password sign-in, with accounts configured");
  }

  // 3. Signed out: every data route is 401.
  for (const [method, p] of [
    ["GET", "/api/bootstrap"],
    ["PUT", "/api/sessions/2026-10-13"],
    ["DELETE", "/api/sessions/2026-10-13"],
    ["POST", "/api/exercises"],
    ["POST", "/api/import"],
    ["GET", "/api/onedrive/status"],
  ]) {
    const res = await call(req(method, p, { body: method === "PUT" ? { items: [] } : undefined }));
    assert.equal(res.status, 401, `${method} ${p} should be 401`);
  }
  check("signed-out data routes all return 401");

  // 4. CSRF: mutations must be same-origin, with an Origin header.
  {
    const foreign = await call(req("PUT", "/api/sessions/2026-10-13", { origin: "https://evil.example", body: { items: [] } }));
    assert.equal(foreign.status, 403);
    const none = await call(req("PUT", "/api/sessions/2026-10-13", { origin: null, body: { items: [] } }));
    assert.equal(none.status, 403);
    const nullOrigin = await call(req("PUT", "/api/sessions/2026-10-13", { origin: "null", body: { items: [] } }));
    assert.equal(nullOrigin.status, 403);
    const importRes = await call(req("POST", "/api/import", { origin: "https://evil.example", body: { sessions: [] } }));
    assert.equal(importRes.status, 403);
    check("cross-origin and origin-less mutations are rejected with 403");
  }

  // 5. Wrong credentials, unknown usernames, and the lockout after failures.
  {
    const { res, body } = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: OWNER, password: "nope" } }), "10.0.0.9"),
    );
    assert.equal(res.status, 401);
    assert.match(body.error, /Incorrect username or password/);
    assert.equal(res.headers.get("set-cookie"), null, "no cookie on failure");

    // The same answer for a name that does not exist, so sign-in cannot be used
    // to discover which accounts are configured.
    const ghost = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: "nobody", password: "nope" } }), "10.0.0.9"),
    );
    assert.equal(ghost.res.status, 401);
    assert.equal(ghost.body.error, body.error);

    // Half a credential is a bad request, not a failed guess.
    assert.equal((await call(req("POST", "/api/login", { body: { username: OWNER } }), "10.0.0.9")).status, 400);

    let locked = 0;
    for (let i = 0; i < 5; i++) {
      const r = await call(req("POST", "/api/login", { body: { username: OWNER, password: "nope" } }), "10.0.0.9");
      if (r.status === 429) locked += 1;
    }
    assert.ok(locked > 0, "repeated failures are throttled");
    const good = await call(req("POST", "/api/login", { body: { username: OWNER, password: OWNER_PASSWORD } }), "10.0.0.9");
    assert.equal(good.status, 429, "throttle holds even for the right password");

    // Throttling is per account, so guessing at one name cannot lock out the rest.
    const other = await call(req("POST", "/api/login", { body: { username: OTHER, password: OTHER_PASSWORD } }), "10.0.0.9");
    assert.equal(other.status, 200, "another account from the same IP still signs in");
    check("wrong passwords and unknown usernames are refused alike, then throttled per account");
  }

  // 6. Sign in for real.
  {
    const { res, body } = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: OWNER, password: OWNER_PASSWORD } }), "10.0.0.1"),
    );
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.user, { username: OWNER, owner: true }, "sign-in reports who you are");
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /^gt_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);
    assert.match(setCookie, /Max-Age=\d+/);
    assert.ok(!/Secure/.test(setCookie), "no Secure flag over loopback http");
    cookie = setCookie.split(";")[0];
    check("correct credentials return an HttpOnly session cookie");
  }

  // 7. Bootstrap seeds the Excel history.
  let seeded;
  {
    const { res, body } = await jsonAfter(await call(req("GET", "/api/bootstrap")));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    seeded = body;
    // Compare against the extractor's own output rather than a count, so this
    // keeps holding when the workbook grows.
    assert.deepEqual(body.exercises, seedFile.exercises.map(wantExercise), "exercises match the seed file");
    assert.deepEqual(body.templates, seedFile.templates, "day plans match the seed file");
    assert.deepEqual(body.sessions, seedFile.sessions.map(wantSession), "sessions match the seed file");
    assert.deepEqual(body.onedrive, { connected: false });
    assert.deepEqual(body.user, { username: OWNER, owner: true }, "bootstrap names the signed-in account");
    const bench = body.exercises.find((e) => e.id === "bench");
    assert.deepEqual(bench, {
      id: "bench",
      name: "Bench",
      group: "PUSH",
      formula: "exponential055",
      warmup_slots: 2,
      working_sets: 4,
      order_index: 0,
    });
    assert.deepEqual(
      body.templates.find((t) => t.id === "legs-day").items.map((i) => i.exercise_id),
      ["squat", "leg-extensions-machine", "leg-curls-machine", "leg-press-machine", "adductor-machine", "bulgarian-split-squats"],
    );
    check(
      `first bootstrap seeds the extractor's own data exactly (${seedFile.exercises.length} exercises, ${seedFile.templates.length} plans, ${seededSessions} sessions)`,
    );
  }

  // 7b. A second account is separate: same catalogue and plans, no history of
  // its own, and neither account can read or change the other's data.
  {
    const { res } = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: OTHER, password: OTHER_PASSWORD } }), "10.0.0.2"),
    );
    assert.equal(res.status, 200);
    const otherCookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    assert.ok(otherCookie.startsWith("gt_session="), "the second account gets a session");
    assert.notEqual(otherCookie, cookie, "and a different cookie from the owner's");

    const asOther = (await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: otherCookie })))).body;
    assert.deepEqual(asOther.user, { username: OTHER, owner: false });
    assert.equal(asOther.sessions.length, 0, "the workbook history is not handed to a new account");
    assert.deepEqual(asOther.exercises, seeded.exercises, "the exercise catalogue is shared");
    assert.deepEqual(asOther.templates, seeded.templates, "the day plans are shared");

    // What the second account logs stays there.
    const draft = {
      template_id: "push-day",
      notes: "private note",
      items: [{ exercise_id: "bench", sets: [{ warmup: false, reps: 8, weight: 60 }] }],
    };
    assert.equal((await call(req("PUT", "/api/sessions/2026-10-15", { body: draft, cookie: otherCookie }))).status, 200);
    const otherRead = (await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: otherCookie })))).body;
    assert.equal(otherRead.sessions.length, 1);
    assert.equal(otherRead.sessions[0].notes, "private note");

    const ownerRead = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body;
    assert.equal(ownerRead.sessions.find((s) => s.date === "2026-10-15"), undefined, "the owner never sees it");
    assert.equal(ownerRead.sessions.length, seededSessions, "and the owner's own history is untouched");
    assert.equal(
      JSON.stringify(ownerRead.sessions).includes("private note"),
      false,
      "nothing from the other account leaks into the owner's document",
    );

    // A new exercise belongs to the account that created it only.
    const created = await jsonAfter(
      await call(
        req("POST", "/api/exercises", { body: { name: "Alex Machine", muscle_group: "PUSH" }, cookie: otherCookie }),
      ),
    );
    assert.equal(created.res.status, 200);
    const ownerAgain = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body;
    assert.equal(ownerAgain.exercises.find((e) => e.id === "alex-machine"), undefined);
    check(`accounts are isolated: ${OTHER} shares the catalogue and day plans but not the history`);
  }

  // 8. OneDrive reports itself as not enabled (parked, as the UI expects).
  {
    const { res, body } = await jsonAfter(await call(req("GET", "/api/onedrive/status")));
    assert.equal(res.status, 200);
    assert.equal(body.configured, false);
    assert.equal(body.connected, false);
    const sync = await jsonAfter(await call(req("POST", "/api/onedrive/sync")));
    assert.equal(sync.res.status, 200);
    assert.equal(sync.body.connected, false);
    const connect = await call(req("POST", "/api/onedrive/connect", { body: { shareUrl: "https://x/y" } }));
    assert.equal(connect.status, 501);
    check("OneDrive endpoints report sync as not enabled");
  }

  // 9. Save a workout, read it back exactly, then delete it.
  {
    const draft = {
      template_id: "legs-day",
      notes: "ported",
      items: [
        {
          exercise_id: "squat",
          sets: [
            { warmup: true, reps: 10, weight: 60 },
            { warmup: false, reps: 5, weight: 100 },
          ],
        },
        { exercise_id: "abs", sets: [{ warmup: false, reps: 12, weight: 5.5 }] },
      ],
    };
    const put = await call(req("PUT", "/api/sessions/2026-10-13", { body: draft }));
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { ok: true });

    const after = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body;
    const saved = after.sessions.find((s) => s.date === "2026-10-13");
    assert.deepEqual(saved, {
      date: "2026-10-13",
      template_id: "legs-day",
      notes: "ported",
      items: draft.items,
    });
    assert.equal(after.sessions.length, seededSessions + 1);
    check("saving a workout persists it and reads back exactly");

    const del = await call(req("DELETE", "/api/sessions/2026-10-13"));
    assert.equal(del.status, 200);
    const cleared = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body;
    assert.equal(cleared.sessions.find((s) => s.date === "2026-10-13"), undefined);
    assert.equal(cleared.sessions.length, seededSessions);
    check("deleting a workout removes it");

    // Empty payload also clears the day (same rule as the Worker).
    await call(req("PUT", "/api/sessions/2026-10-16", { body: draft }));
    await call(req("PUT", "/api/sessions/2026-10-16", { body: { items: [] } }));
    const empty = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body;
    assert.equal(empty.sessions.find((s) => s.date === "2026-10-16"), undefined);
    check("an empty payload clears the day");
  }

  // 10. Validation mirrors the Worker.
  {
    assert.equal((await call(req("PUT", "/api/sessions/not-a-date", { body: { items: [] } }))).status, 400);
    assert.equal((await call(req("PUT", "/api/sessions/2026-10-13", { body: { items: "x" } }))).status, 400);
    assert.equal((await call(req("POST", "/api/exercises", { body: { name: "  " } }))).status, 400);
    assert.equal((await call(req("GET", "/api/nope"))).status, 404);
    check("bad dates, payloads and unknown routes are rejected");
  }

  // 11. Exercises: create, rename, delete, and the history conflict.
  let createdId;
  {
    const created = await jsonAfter(
      await call(req("POST", "/api/exercises", { body: { name: "Machine Fly", muscle_group: "PUSH", formula: "brzycki", warmup_slots: 1, working_sets: 2 } })),
    );
    assert.equal(created.res.status, 200);
    createdId = created.body.id;
    assert.equal(createdId, "machine-fly");
    check("creating an exercise returns a slug id");

    const dup = await jsonAfter(await call(req("POST", "/api/exercises", { body: { name: "Machine Fly" } })));
    assert.equal(dup.body.id, "machine-fly-2", "duplicate names get a suffix");
    await call(req("DELETE", `/api/exercises/${dup.body.id}`));

    const patched = await call(req("PATCH", `/api/exercises/${createdId}`, { body: { name: "Machine Fly (seated)", working_sets: 3 } }));
    assert.equal(patched.status, 200);
    const list = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.exercises;
    const updated = list.find((e) => e.id === createdId);
    assert.equal(updated.name, "Machine Fly (seated)");
    assert.equal(updated.working_sets, 3);
    assert.equal(updated.group, "PUSH", "unspecified fields are preserved");
    check("updating an exercise keeps unspecified fields");

    assert.equal((await call(req("PATCH", "/api/exercises/ghost", { body: { name: "x" } }))).status, 404);
    assert.equal((await call(req("DELETE", "/api/exercises/bench"))).status, 409, "used in history");
    assert.equal((await call(req("DELETE", `/api/exercises/${createdId}`))).status, 200);
    check("deleting a logged exercise is refused with 409");
  }

  // 12. Templates: create, replace items, delete.
  {
    const created = await jsonAfter(
      await call(req("POST", "/api/templates", { body: { name: "Push B", items: [{ exercise_id: "bench", target_sets: 5 }] } })),
    );
    assert.equal(created.body.id, "push-b");
    const id = created.body.id;

    await call(req("PATCH", `/api/templates/${id}`, { body: { name: "Push C", items: [{ exercise_id: "dips", target_sets: 2 }, { exercise_id: "bench", target_sets: 99 }] } }));
    const t = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.templates.find((x) => x.id === id);
    assert.equal(t.name, "Push C");
    assert.deepEqual(t.items, [
      { exercise_id: "dips", target_sets: 2 },
      { exercise_id: "bench", target_sets: 12 },
    ], "items replaced and target_sets clamped");
    assert.equal((await call(req("PATCH", "/api/templates/ghost", { body: { name: "x" } }))).status, 404);
    assert.equal((await call(req("DELETE", `/api/templates/${id}`))).status, 200);
    const gone = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.templates;
    assert.equal(gone.find((x) => x.id === id), undefined);
    assert.equal(gone.length, 3);
    check("templates create, replace items with clamping, and delete");
  }

  // 13. Workbook import: a dry run reports but never writes; applying merges.
  let afterImport;
  let finalCounts;
  {
    const addedDate = "2026-10-20";
    const sharedDate = "2026-10-05"; // already in the seed
    const editedDate = "2026-10-18"; // logged in the app, with notes

    // A day the user logged themselves, so the import has something to lose.
    await call(
      req("PUT", `/api/sessions/${editedDate}`, {
        body: {
          template_id: "legs-day",
          notes: "felt strong",
          items: [{ exercise_id: "squat", sets: [{ warmup: false, reps: 5, weight: 90 }] }],
        },
      }),
    );

    const payload = {
      exercises: [
        // Same id and same name as the seeded exercise, but different settings:
        // the stored version must win.
        { id: "bench", name: "Bench", group: "PUSH", formula: "brzycki", warmup_slots: 0, working_sets: 1, order_index: 0 },
        { id: "horse-stance-squat", name: "Horse stance squat", group: "LEGS", formula: "brzycki", warmup_slots: 1, working_sets: 3, order_index: 1 },
      ],
      templates: [
        { id: "legs-day", name: "Legs", items: [{ exercise_id: "squat", target_sets: 9 }] },
        { id: "full-body", name: "Full body", items: [{ exercise_id: "horse-stance-squat", target_sets: 4 }, { exercise_id: "ghost", target_sets: 4 }] },
      ],
      sessions: [
        { date: addedDate, items: [{ exercise_id: "horse-stance-squat", sets: [{ warmup: true, reps: 10, weight: 20 }, { warmup: false, reps: 8, weight: 60 }] }] },
        { date: sharedDate, items: [{ exercise_id: "bench", sets: [{ warmup: false, reps: 3, weight: 110 }] }] },
        { date: editedDate, items: [{ exercise_id: "squat", sets: [{ warmup: false, reps: 4, weight: 95 }] }] },
        { date: "2026-10-21", items: [{ exercise_id: "ghost", sets: [{ warmup: false, reps: 5, weight: 50 }] }] },
      ],
    };

    const dry = await jsonAfter(await call(req("POST", "/api/import", { body: { dryRun: true, ...payload } })));
    assert.equal(dry.res.status, 200);
    assert.equal(dry.body.applied, false);
    assert.deepEqual(dry.body.sessionsAdded, [addedDate]);
    assert.deepEqual(dry.body.sessionsUpdated, [sharedDate, editedDate]);
    assert.deepEqual(dry.body.exercisesAdded, ["Horse stance squat"]);
    assert.deepEqual(dry.body.exercisesMatched, ["Bench"]);
    assert.deepEqual(dry.body.templatesAdded, ["Full body"]);
    assert.deepEqual(dry.body.templatesSkipped, ["Legs"]);
    assert.equal(dry.body.sessionsIgnored, 1, "the date holding only an unknown exercise is skipped");

    const untouched = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body;
    assert.equal(untouched.sessions.length, seededSessions + 1, "a dry run writes nothing");
    assert.equal(untouched.exercises.find((e) => e.id === "horse-stance-squat"), undefined);
    check("a dry run reports what would change and writes nothing");

    const applied = await jsonAfter(await call(req("POST", "/api/import", { body: payload })));
    assert.equal(applied.res.status, 200);
    assert.equal(applied.body.applied, true);

    afterImport = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body;
    assert.equal(afterImport.sessions.length, seededSessions + 2, "one date added, one kept from before");

    const added = afterImport.sessions.find((s) => s.date === addedDate);
    assert.deepEqual(added.items, payload.sessions[0].items, "the file's sets land verbatim");
    assert.equal(added.template_id, null);
    assert.equal(
      afterImport.sessions.find((s) => s.date === "2026-10-21"),
      undefined,
      "a date whose only exercise is unknown is not created",
    );

    const replaced = afterImport.sessions.find((s) => s.date === sharedDate);
    assert.deepEqual(replaced.items, payload.sessions[1].items, "a shared date is replaced by the file");

    const mnote = afterImport.sessions.find((s) => s.date === editedDate);
    assert.deepEqual(mnote.items, payload.sessions[2].items);
    assert.equal(mnote.notes, "felt strong", "notes survive an import");
    assert.equal(mnote.template_id, "legs-day", "the chosen day plan survives an import");

    const newExercise = afterImport.exercises.find((e) => e.id === "horse-stance-squat");
    assert.deepEqual(newExercise, {
      id: "horse-stance-squat",
      name: "Horse stance squat",
      group: "LEGS",
      formula: "brzycki",
      warmup_slots: 1,
      working_sets: 3,
      order_index: seedFile.exercises.length,
    });
    const bench = afterImport.exercises.find((e) => e.id === "bench");
    assert.equal(bench.working_sets, 4, "a matched exercise keeps its stored settings");
    assert.equal(bench.formula, "exponential055");
    assert.equal(afterImport.exercises.length, seedFile.exercises.length + 1);

    assert.deepEqual(
      afterImport.templates.find((t) => t.id === "legs-day"),
      seedFile.templates.find((t) => t.id === "legs-day"),
      "an existing day plan beats the file's version",
    );
    assert.deepEqual(afterImport.templates.find((t) => t.id === "full-body"), {
      id: "full-body",
      name: "Full body",
      items: [{ exercise_id: "horse-stance-squat", target_sets: 4 }],
    }, "a new day plan is added with unknown exercises dropped");
    check("applying adds new dates, replaces shared ones and preserves notes, plans and your own exercise settings");
  }

  // 14. Import validation and hostile payloads.
  {
    assert.equal((await call(req("POST", "/api/import", { body: { sessions: "nope" } }))).status, 400);
    assert.equal((await call(req("POST", "/api/import", { body: {} }))).status, 400);
    assert.equal((await call(req("POST", "/api/import", { body: "nope" }))).status, 400);

    const empty = await jsonAfter(await call(req("POST", "/api/import", { body: { sessions: [] } })));
    assert.equal(empty.res.status, 200);
    assert.equal(empty.body.sessionsAdded.length, 0);

    // Anything the reader could not make sense of is dropped, not stored.
    const junk = await jsonAfter(
      await call(
        req("POST", "/api/import", {
          body: {
            exercises: [
              { id: "../evil", name: "Traversal" },
              { id: "ok-id", name: "   " },
              { id: "fine", name: "Fine", group: "NOPE", formula: "nope", warmup_slots: 99, working_sets: -4 },
            ],
            sessions: [
              { date: "2026-13-45", items: [{ exercise_id: "fine", sets: [{ reps: 5 }] }] },
              { date: "not-a-date", items: [] },
              { date: "2026-10-22", items: [{ exercise_id: "fine", sets: [] }] },
              { date: "2026-10-23", items: [{ exercise_id: "fine", sets: [{ warmup: false, reps: 1e9, weight: 1e9 }] }] },
            ],
          },
        }),
      ),
    );
    assert.deepEqual(junk.body.exercisesAdded, ["Fine"], "bad slugs and blank names are refused");
    assert.deepEqual(junk.body.sessionsAdded, ["2026-10-23"], "only the well-formed date with a real set survives");

    const clamped = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body;
    const fine = clamped.exercises.find((e) => e.id === "fine");
    assert.deepEqual(
      { group: fine.group, formula: fine.formula, warmup_slots: fine.warmup_slots, working_sets: fine.working_sets },
      { group: "PUSH", formula: "brzycki", warmup_slots: 6, working_sets: 1 },
      "out-of-range exercise settings fall back to the defaults",
    );
    assert.deepEqual(
      clamped.sessions.find((s) => s.date === "2026-10-23").items[0].sets,
      [{ warmup: false, reps: 999, weight: 2000 }],
      "absurd reps and weights are clamped like every other write",
    );
    check("malformed imports are rejected and impossible values are clamped");
    finalCounts = clamped;
  }

  // 15. Session cookie integrity: `expiry.fingerprint.user.signature`.
  {
    const value = cookie.split("=")[1];
    const [exp, fingerprint, owner, sig] = value.split(".");
    assert.equal(value.split(".").length, 4, "expiry.fingerprint.user.signature");
    assert.equal(decodeURIComponent(owner), OWNER);
    assert.match(fingerprint, /^[0-9a-f]{16}$/);

    const forged = `gt_session=${exp}.${fingerprint}.${owner}.${"0".repeat(sig.length)}`;
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: forged }))).status, 401, "bad signature");

    const extended = `gt_session=${Number(exp) + 10 ** 12}.${fingerprint}.${owner}.${sig}`;
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: extended }))).status, 401, "expiry is signed");

    const expired = `gt_session=${Date.now() - 1000}.${fingerprint}.${owner}.${sig}`;
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: expired }))).status, 401, "expired");

    // Renaming yourself to another account needs a new signature, so it fails.
    const swapped = `gt_session=${exp}.${fingerprint}.${OTHER}.${sig}`;
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: swapped }))).status, 401, "identity is signed");

    // A fingerprint that does not match the configured password is refused.
    const wrongPassword = `gt_session=${exp}.${"f".repeat(16)}.${owner}.${sig}`;
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: wrongPassword }))).status, 401);

    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: "gt_session=garbage" }))).status, 401);
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: "gt_session=a.b.c" }))).status, 401);
    check("forged, extended, expired, renamed and malformed cookies are all rejected");
  }

  // 16. Missing configuration fails loudly but still exposes the sign-in UI.
  {
    delete process.env.APP_USERS;
    delete process.env.SESSION_SECRET;
    const auth = await jsonAfter(await call(req("GET", "/api/auth")));
    assert.equal(auth.res.status, 200);
    assert.equal(auth.body.configured, false, "the probe reports the gap");
    const loginRes = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: OWNER, password: OWNER_PASSWORD } })),
    );
    assert.equal(loginRes.res.status, 503);
    assert.match(loginRes.body.error, /APP_USERS/);
    assert.equal((await call(req("GET", "/api/bootstrap"))).status, 401, "no session can be valid");
    process.env.APP_USERS = `${OWNER}:${OWNER_PASSWORD},${OTHER}:${OTHER_PASSWORD}`;
    process.env.SESSION_SECRET = SECRET;
    check("missing configuration gives a clear 503 on sign-in");
  }

  // 17. Sign out clears the cookie; data survives.
  {
    const out = await call(req("POST", "/api/logout"));
    assert.equal(out.status, 200);
    assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
    cookie = "";
    assert.equal((await call(req("GET", "/api/bootstrap"))).status, 401);
    assert.ok(fs.existsSync(dataFile(OWNER)), "state file persisted");
    const persisted = JSON.parse(fs.readFileSync(dataFile(OWNER), "utf8"));
    assert.equal(persisted.exercises.length, finalCounts.exercises.length);
    assert.equal(persisted.sessions.length, finalCounts.sessions.length);
    assert.equal(persisted.seeded, true);
    assert.ok(fs.existsSync(dataFile(OTHER)), "the other account persisted too");
    check("sign-out clears the session and each account's data persists in its own document");
  }

  // 18. Changing a password in the environment retires that account's sessions.
  {
    const { res } = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: OWNER, password: OWNER_PASSWORD } })),
    );
    assert.equal(res.status, 200);
    const live = (res.headers.get("set-cookie") ?? "").split(";")[0];
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: live }))).status, 200);

    // A session for the *other* account, to prove the change is not global.
    const bystanderRes = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: OTHER, password: OTHER_PASSWORD } })),
    );
    const bystander = (bystanderRes.res.headers.get("set-cookie") ?? "").split(";")[0];
    assert.equal(bystanderRes.res.status, 200);

    process.env.APP_USERS = `${OWNER}:${OWNER_PASSWORD}-rotated,${OTHER}:${OTHER_PASSWORD}`;
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: live }))).status, 401, "old cookie is dead");
    assert.equal(
      (await call(req("GET", "/api/bootstrap", { cookie: bystander }))).status,
      200,
      "the other account is unaffected",
    );
    const stale = await call(req("POST", "/api/login", { body: { username: OWNER, password: OWNER_PASSWORD } }));
    assert.equal(stale.status, 401, "the old password no longer signs in");
    const rotated = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: OWNER, password: `${OWNER_PASSWORD}-rotated` } })),
    );
    assert.equal(rotated.res.status, 200, "the new password signs in");
    assert.equal(rotated.body.user.username, OWNER);

    process.env.APP_USERS = `${OWNER}:${OWNER_PASSWORD},${OTHER}:${OTHER_PASSWORD}`;
    check("changing a password in the environment retires that account's sessions, and only its own");
  }

  // 19. Without a database: sign-up is off, account settings say so clearly.
  {
    const auth = await jsonAfter(await call(req("GET", "/api/auth")));
    assert.equal(auth.body.registration, false, "no sign-up without a database");
    const reg = await call(req("POST", "/api/register", { body: { username: "newbie", password: "long-enough-pw" } }));
    assert.equal(reg.status, 403);
    assert.equal(reg.headers.get("set-cookie"), null);

    const { res } = await jsonAfter(
      await call(req("POST", "/api/login", { body: { username: OTHER, password: OTHER_PASSWORD } })),
    );
    const session = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const acct = await jsonAfter(await call(req("GET", "/api/account", { cookie: session })));
    assert.equal(acct.res.status, 200);
    assert.deepEqual(acct.body, { username: OTHER, owner: false, canChangePassword: false, canDelete: false });

    const wrong = await call(
      req("POST", "/api/account/password", {
        cookie: session,
        body: { currentPassword: "nope", newPassword: "a-brand-new-password" },
      }),
    );
    assert.equal(wrong.status, 403, "the current password is checked first");
    const noDb = await call(
      req("POST", "/api/account/password", {
        cookie: session,
        body: { currentPassword: OTHER_PASSWORD, newPassword: "a-brand-new-password" },
      }),
    );
    assert.equal(noDb.status, 503);
    const del = await call(req("DELETE", "/api/account", { cookie: session, body: { password: OTHER_PASSWORD } }));
    assert.equal(del.status, 503);
    assert.ok(fs.existsSync(dataFile(OTHER)), "nothing deleted");
    assert.equal((await call(req("POST", "/api/account/password", { cookie: "", body: {} }))).status, 401);
    check("without a database, sign-up is off and password change / deletion answer 503 after checking the password");
  }

  // 20. Password hashing used for database accounts.
  {
    const cryptoOut = path.join(ROOT, ".tmp", "crypto.mjs");
    await esbuild.build({
      entryPoints: [path.join(ROOT, "netlify", "lib", "crypto.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      outfile: cryptoOut,
      logLevel: "warning",
    });
    const { hashPassword, verifyPassword } = await import(pathToFileURL(cryptoOut).href);
    const a = await hashPassword("s3cret-password");
    const b = await hashPassword("s3cret-password");
    assert.match(a, /^pbkdf2\$\d+\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    assert.notEqual(a, b, "salted");
    assert.equal(await verifyPassword("s3cret-password", a), true);
    assert.equal(await verifyPassword("s3cret-passwor", a), false);
    assert.equal(await verifyPassword("anything", "garbage"), false);
    check("database passwords are salted PBKDF2 hashes that verify only the right password");
  }

  console.log(`\n${passed} checks passed.`);
}

main().catch((e) => {
  console.error("\nFAILED:", e instanceof Error ? e.message : e);
  if (e && e.expected !== undefined) {
    console.error("expected:", e.expected, "\nactual:  ", e.actual);
  }
  process.exitCode = 1;
});
