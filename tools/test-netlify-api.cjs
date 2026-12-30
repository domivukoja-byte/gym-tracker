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

/**
 * seed.json spells the sort position `order`; the app calls it order_index. The weight step and
 * the wave plan are not in the seed at all: the server fills them in per exercise (2 kg for
 * dumbbells, and the wave plan for the ones that are planned that way), which is asserted here.
 */
const DUMBBELL_STEP_IDS = new Set([
  "incline-dumbells",
  "overhead-press-db",
  "lat-raises-dumbells",
  "rotating-biceps-curls-dumbells",
  "incline-dumbell-curls",
]);
const OVERLOAD_IDS = new Set([
  "bench",
  "squat",
  "rotating-biceps-curls-dumbells",
  "preacher-curls",
  "triceps-pulldowns-ropes",
  "incline-dumbells",
  "overhead-press-db",
]);
const wantExercise = (e) => ({
  id: e.id,
  name: e.name,
  group: e.group,
  formula: e.formula,
  warmup_slots: e.warmup_slots,
  working_sets: e.working_sets,
  order_index: e.order,
  weight_step: DUMBBELL_STEP_IDS.has(e.id) ? 2 : 2.5,
  overload: OVERLOAD_IDS.has(e.id),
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
  for (const f of ["accounts.json", "account-renames.json", "state_newbie.json", "state_newer.json", "state_dominik.json", "state_dom.json"])
    fs.rmSync(path.join(ROOT, ".data", f), { force: true });
  delete process.env.LOCAL_ACCOUNTS;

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
    ["POST", "/api/fetch-workbook"],
    ["POST", "/api/rest-timer"],
    ["DELETE", "/api/rest-timer"],
    ["GET", "/api/admin/backups"],
    ["GET", `/api/admin/backups/${OWNER}`],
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
    assert.equal(body.onedrive, undefined, "the OneDrive sync is gone from bootstrap");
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
      weight_step: 2.5,
      overload: true,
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

  // 8. Importing from a pasted share link: the endpoint vets the link before it fetches anything.
  {
    for (const bad of ["", "not a url", "http://1drv.ms/abc", "https://evil.example.com/x.xlsx", "https://127.0.0.1/x.xlsx", "https://user:pw@1drv.ms/x", "https://onedrive.live.com:8443/x"]) {
      const { res, body } = await jsonAfter(await call(req("POST", "/api/fetch-workbook", { body: { url: bad } })));
      assert.equal(res.status, 400, `${JSON.stringify(bad)} is refused`);
      assert.ok(typeof body.error === "string" && body.error.length > 0);
    }
    assert.equal((await call(req("POST", "/api/fetch-workbook", { body: "{" }))).status, 400);
    assert.equal((await call(req("GET", "/api/onedrive/status"))).status, 404, "the sync endpoints are gone");
    check("fetch-workbook refuses empty, non-https, credentialed, odd-port and non-Microsoft links");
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

    // Which workout of its wave an exercise was: kept when it is a whole number 1-6, dropped otherwise.
    const waved = {
      template_id: null,
      notes: null,
      items: [
        { exercise_id: "squat", wave_position: 6, sets: [{ warmup: false, reps: 10, weight: 70 }] },
        { exercise_id: "abs", wave_position: 7, sets: [{ warmup: false, reps: 12, weight: 5 }] },
        { exercise_id: "bench", wave_position: 2.5, sets: [{ warmup: false, reps: 7, weight: 80 }] },
        { exercise_id: "pullups", wave_position: "3", sets: [{ warmup: false, reps: 8, weight: 0 }] },
      ],
    };
    assert.equal((await call(req("PUT", "/api/sessions/2026-10-17", { body: waved }))).status, 200);
    const wavedBack = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.sessions.find((x) => x.date === "2026-10-17");
    assert.deepEqual(
      wavedBack.items.map((i) => [i.exercise_id, i.wave_position]),
      [["squat", 6], ["abs", undefined], ["bench", undefined], ["pullups", undefined]],
    );
    assert.ok(!("wave_position" in wavedBack.items[1]), "an invalid number is not stored at all");
    // Saving the same day again with the numbers changed stores the new ones.
    waved.items[0].wave_position = 1;
    await call(req("PUT", "/api/sessions/2026-10-17", { body: waved }));
    const again = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.sessions.find((x) => x.date === "2026-10-17");
    assert.equal(again.items[0].wave_position, 1);
    await call(req("DELETE", "/api/sessions/2026-10-17"));
    check("a workout keeps its wave number when it is 1-6, and drops anything else");

    // Marking one workout numbers the exercise's others around it, in both directions (a fresh account).
    {
      const otherLogin = await call(req("POST", "/api/login", { body: { username: OTHER, password: OTHER_PASSWORD } }), "10.0.0.3");
      assert.equal(otherLogin.status, 200);
      const otherCookie = (otherLogin.headers.get("set-cookie") ?? "").split(";")[0];
      const as = (method, pathname, body) => call(req(method, pathname, { cookie: otherCookie, ...(body ? { body } : {}) }));
      const work = (id, reps, extra = {}) => ({
        exercise_id: id,
        ...extra,
        sets: [{ warmup: true, reps: 10, weight: 40 }, { warmup: false, reps, weight: 80 }],
      });
      const day = (date, items) => as("PUT", `/api/sessions/${date}`, { template_id: null, notes: null, items });
      const read = async () => (await jsonAfter(await as("GET", "/api/bootstrap"))).body.sessions;
      const positions = async (id) => Object.fromEntries((await read()).filter((x) => x.items.some((i) => i.exercise_id === id)).map((x) => [x.date, x.items.find((i) => i.exercise_id === id).wave_position]));

      const days = ["2026-10-20", "2026-10-22", "2026-10-24", "2026-10-26", "2026-10-28", "2026-10-30"];
      for (const [n, d] of days.entries()) assert.equal((await day(d, [work("dips", 6 + (n % 2))])).status, 200);
      assert.equal((await day("2026-10-25", [work("pullups", 5)])).status, 200);
      // A day with only a warm-up logged is not a workout.
      assert.equal((await day("2026-10-27", [{ exercise_id: "dips", sets: [{ warmup: true, reps: 10, weight: 40 }] }])).status, 200);
      assert.deepEqual(await positions("dips"), Object.fromEntries([...days, "2026-10-27"].sort().map((d) => [d, undefined])));

      // Mark the 4th workout as 4: the ones before count down, the ones after count up.
      let res = await jsonAfter(await day("2026-10-26", [work("dips", 7, { wave_position: 4 })]));
      assert.equal(res.res.status, 200);
      assert.deepEqual(
        res.body.waves.map((w) => [w.date, w.exercise_id, w.wave_position]).sort(),
        [["2026-10-20", "dips", 1], ["2026-10-22", "dips", 2], ["2026-10-24", "dips", 3], ["2026-10-28", "dips", 5], ["2026-10-30", "dips", 6]],
      );
      assert.deepEqual(await positions("dips"), {
        "2026-10-20": 1, "2026-10-22": 2, "2026-10-24": 3, "2026-10-26": 4, "2026-10-27": undefined, "2026-10-28": 5, "2026-10-30": 6,
      });
      assert.equal((await positions("pullups"))["2026-10-25"], undefined, "another exercise is not touched");
      check("marking a workout numbers the exercise's other workouts before and after it");

      // Saving the same number again, or only editing the sets, leaves the history alone.
      res = await jsonAfter(await day("2026-10-26", [work("dips", 7, { wave_position: 4 })]));
      assert.equal(res.body.waves, undefined);
      res = await jsonAfter(await day("2026-10-24", [work("dips", 9, { wave_position: 3 })]));
      assert.equal(res.body.waves, undefined, "editing a day's sets without changing its number renumbers nothing");
      res = await jsonAfter(await day("2026-10-22", [work("dips", 7)]));
      assert.equal(res.body.waves, undefined, "dropping a number renumbers nothing");
      await day("2026-10-22", [work("dips", 7, { wave_position: 2 })]);
      check("the same number again, an edit of the sets, or clearing a number leaves the others alone");

      // Changing a number re-bases everything: the 5th workout becomes the deload, the ones around it follow.
      res = await jsonAfter(await day("2026-10-28", [work("dips", 6, { wave_position: 6 })]));
      assert.deepEqual(await positions("dips"), {
        "2026-10-20": 2, "2026-10-22": 3, "2026-10-24": 4, "2026-10-26": 5, "2026-10-27": undefined, "2026-10-28": 6, "2026-10-30": 1,
      });
      assert.equal(res.body.waves.length, 5);
      check("changing a number by hand renumbers the rest of the history to match");

      // The count goes round: before a 1 comes the deload of the wave before it.
      await day("2026-10-22", [work("dips", 7, { wave_position: 1 })]);
      assert.deepEqual(await positions("dips"), {
        "2026-10-20": 6, "2026-10-22": 1, "2026-10-24": 2, "2026-10-26": 3, "2026-10-27": undefined, "2026-10-28": 4, "2026-10-30": 5,
      });
      check("the numbering goes round the six (1 is preceded by the previous wave's 6)");

      // Another exercise is numbered on its own, and the days' other data is untouched.
      await day("2026-10-25", [work("pullups", 5, { wave_position: 2 })]);
      assert.deepEqual(await positions("pullups"), { "2026-10-25": 2 });
      assert.equal((await positions("dips"))["2026-10-26"], 3);
      const kept = (await read()).find((x) => x.date === "2026-10-24");
      assert.deepEqual(kept.items[0].sets, [{ warmup: true, reps: 10, weight: 40 }, { warmup: false, reps: 9, weight: 80 }]);
      assert.equal(kept.template_id, null);
      check("each exercise is numbered separately, and renumbering never touches the sets");

      for (const d of [...days, "2026-10-25", "2026-10-27"]) await as("DELETE", `/api/sessions/${d}`);

      /* ---- nutrition: a calorie / macro / weight diary per account ---- */
      const boot = async (c = otherCookie) => (await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: c })))).body;
      const put = (date, body) => as("PUT", `/api/nutrition/${date}`, body);
      const empty = await boot();
      assert.deepEqual(empty.nutrition, []);
      assert.equal(empty.nutrition_settings, null);

      // Typing a day in.
      let r = await jsonAfter(await put("2026-12-01", { kcal: 2500.4, protein: 150.04, carbs: 300, fat: "80,5", weight: 74.456, junk: 1 }));
      assert.equal(r.res.status, 200);
      assert.deepEqual(r.body.day, { date: "2026-12-01", kcal: 2500, protein: 150, carbs: 300, fat: 80.5, weight: 74.46 });
      assert.deepEqual((await boot()).nutrition, [r.body.day]);
      assert.deepEqual((await boot(cookie)).nutrition, [], "another account never sees it");
      for (const bad of [{ kcal: 99999 }, { kcal: "abc" }, { protein: -1 }, { weight: 5 }, { weight: 900 }, { fat: {} }])
        assert.equal((await put("2026-12-02", bad)).status, 400, JSON.stringify(bad));
      assert.equal((await put("2026-13-45", { kcal: 1 })).status, 400);
      assert.equal((await as("PUT", "/api/nutrition/2026-12-02", "nope")).status, 400);
      assert.equal((await as("GET", "/api/nutrition/2026-12-01")).status, 405);
      assert.equal((await boot()).nutrition.length, 1, "nothing was stored by the refused ones");
      // A day with some fields only, then cleared.
      r = await jsonAfter(await put("2026-12-02", { weight: 74 }));
      assert.deepEqual(r.body.day, { date: "2026-12-02", weight: 74 });
      r = await jsonAfter(await put("2026-12-02", { kcal: "", weight: null }));
      assert.equal(r.body.day, null);
      assert.deepEqual((await boot()).nutrition.map((d) => d.date), ["2026-12-01"], "an empty day is removed");
      check("nutrition days can be typed in, are validated, rounded and private; an empty day disappears");

      // Importing what the app read from Cronometer.
      const payload = {
        days: [
          { date: "2026-12-01", kcal: 2600, protein: 160, carbs: 310, fat: 85 },
          { date: "2026-12-03", kcal: 2400, protein: 140, carbs: 280, fat: 70 },
          { date: "nope", kcal: 1 },
        ],
        weights: [{ date: "2026-12-03", kg: 73.5 }, { date: "2026-12-05", kg: 73.1 }],
        burned: [{ date: "2026-12-03", kcal: 394 }, { date: "2026-12-06", kcal: 0 }],
      };
      r = await jsonAfter(await as("POST", "/api/nutrition/import", payload));
      assert.equal(r.res.status, 200);
      assert.deepEqual(
        { ...r.body, ok: undefined },
        { ok: undefined, days: 2, weights: 2, burned: 2, created: 2, updated: 1, unchanged: 0, skipped: 1, from: "2026-12-01", to: "2026-12-06" },
      );
      const after = (await boot()).nutrition;
      assert.deepEqual(after.find((d) => d.date === "2026-12-01"), { date: "2026-12-01", kcal: 2600, protein: 160, carbs: 310, fat: 85, weight: 74.46 }, "the file replaces calories and macros, a typed weight stays");
      assert.deepEqual(after.find((d) => d.date === "2026-12-03"), { date: "2026-12-03", kcal: 2400, protein: 140, carbs: 280, fat: 70, weight: 73.5, burned: 394 });
      assert.deepEqual(after.find((d) => d.date === "2026-12-05"), { date: "2026-12-05", weight: 73.1 }, "a weigh-in alone makes a day");
      assert.equal(after.find((d) => d.date === "2026-12-06"), undefined, "no calories burned is not a day");
      assert.deepEqual(after.map((d) => d.date), [...after.map((d) => d.date)].sort());
      r = await jsonAfter(await as("POST", "/api/nutrition/import", payload));
      assert.equal(r.body.created + r.body.updated, 0, "importing the same files again changes nothing");
      assert.equal(r.body.unchanged, 3);
      for (const bad of [{ days: "x" }, { weights: {} }, null, "x"]) assert.equal((await as("POST", "/api/nutrition/import", bad)).status, 400);
      assert.equal((await as("POST", "/api/nutrition/import", { days: new Array(20001).fill({ date: "2026-01-01", kcal: 1 }) })).status, 400);
      check("a Cronometer import replaces calories, macros, weight and exercise per date, keeps the rest, and is repeatable");

      // Typing a day in keeps the imported exercise calories, which are never shown or edited.
      r = await jsonAfter(await put("2026-12-03", { kcal: 2450, protein: 141, carbs: 281, fat: 71, weight: 73.5 }));
      assert.equal(r.body.day.burned, 394);
      r = await jsonAfter(await put("2026-12-03", {}));
      assert.deepEqual(r.body.day, { date: "2026-12-03", burned: 394 }, "clearing a day leaves only the exercise calories");
      await put("2026-12-03", { kcal: 2400, protein: 140, carbs: 280, fat: 70, weight: 73.5 });
      check("typing over an imported day keeps its exercise calories");

      // The goals.
      const goals = { sex: "male", age: 23, height_cm: 178, activity: "light", activity_custom_kcal: null, goal_mode: "tdee", adjustment_kcal: -300, fixed_kcal: null, add_exercise: true, protein_g: 160, carbs_g: 300, fat_g: 80 };
      r = await jsonAfter(await as("PUT", "/api/nutrition-settings", goals));
      assert.equal(r.res.status, 200);
      assert.deepEqual(r.body.settings, { id: "goals", ...goals });
      assert.deepEqual((await boot()).nutrition_settings, { id: "goals", ...goals });
      r = await jsonAfter(await as("PUT", "/api/nutrition-settings", {}));
      assert.deepEqual(r.body.settings, { id: "goals", sex: "male", age: null, height_cm: null, activity: "sedentary", activity_custom_kcal: null, goal_mode: "tdee", adjustment_kcal: 0, fixed_kcal: null, add_exercise: true, protein_g: null, carbs_g: null, fat_g: null }, "missing choices take their defaults");
      for (const bad of [{ sex: "x" }, { age: 5 }, { age: "old" }, { height_cm: 50 }, { activity: "extreme" }, { goal_mode: "yolo" }, { fixed_kcal: 100 }, { adjustment_kcal: 9999 }, { protein_g: -5 }, { add_exercise: "yes" }, "no"])
        assert.equal((await as("PUT", "/api/nutrition-settings", bad)).status, 400, JSON.stringify(bad));
      await as("PUT", "/api/nutrition-settings", goals);
      assert.deepEqual((await boot()).nutrition_settings, { id: "goals", ...goals }, "refused goals change nothing");
      assert.equal((await boot(cookie)).nutrition_settings, null, "goals are per account");
      check("goals are validated, default what is missing, and are private to the account");

      // Backup and restore carry it.
      const owner = await jsonAfter(await call(req("GET", "/api/admin/backups/" + OTHER, { cookie })));
      assert.equal(owner.res.status, 200);
      assert.equal(owner.body.nutrition.length, 3);
      assert.deepEqual(owner.body.nutrition_settings, { id: "goals", ...goals });
      const backup = JSON.parse(JSON.stringify(owner.body));
      backup.nutrition = backup.nutrition.filter((d) => d.date !== "2026-12-01");
      backup.nutrition.push({ date: "2026-12-09", kcal: 2222, protein: 111 }, { date: "bad", kcal: 5 });
      backup.nutrition_settings = { ...backup.nutrition_settings, age: 30 };
      await put("2026-12-05", {}); // the weigh-in of the 5th is gone now; the backup brings it back
      const restored = await jsonAfter(await as("POST", "/api/import", backup));
      assert.equal(restored.res.status, 200, JSON.stringify(restored.body));
      assert.equal(restored.body.nutrition.goals, true);
      const back = await boot();
      assert.ok(back.nutrition.find((d) => d.date === "2026-12-05"), "a restored day is back");
      assert.deepEqual(back.nutrition.find((d) => d.date === "2026-12-09"), { date: "2026-12-09", kcal: 2222, protein: 111 });
      assert.ok(back.nutrition.find((d) => d.date === "2026-12-01"), "a day missing from the backup is left alone");
      assert.equal(back.nutrition_settings.age, 30);
      const dry = await jsonAfter(await as("POST", "/api/import", { ...backup, nutrition_settings: { ...backup.nutrition_settings, age: 44 }, dryRun: true }));
      assert.equal(dry.res.status, 200);
      assert.equal((await boot()).nutrition_settings.age, 30, "a preview restores nothing");
      assert.equal((await as("POST", "/api/import", { sessions: [], nutrition: "x" })).status, 400);
      check("the JSON backup includes nutrition, and restoring it brings days and goals back");
    }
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

    /* The weight step and the wave plan: inferred on creation, editable, and always usable. */
    {
      const list0 = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.exercises;
      const byId = (id) => list0.find((e) => e.id === id);
      assert.equal(byId("bench").weight_step, 2.5, "a barbell lift steps by 2.5 kg");
      assert.equal(byId("incline-dumbells").weight_step, 2, "dumbbells step by 2 kg");
      assert.equal(byId("lat-raises-dumbells").weight_step, 2);
      assert.equal(byId("overhead-press-db").weight_step, 2, "“(db)” counts as dumbbells too");
      assert.equal(byId("squat").weight_step, 2.5);
      assert.equal(byId(createdId).weight_step, 2.5, "a new machine exercise defaults to 2.5 kg");
      assert.equal(byId("bench").overload, true, "the wave plan is on for the planned exercises");
      assert.equal(byId("squat").overload, true);
      assert.equal(byId("preacher-curls").overload, true);
      assert.equal(byId("triceps-pulldowns-ropes").overload, true);
      assert.equal(byId("rotating-biceps-curls-dumbells").overload, true);
      assert.equal(byId("incline-dumbells").overload, true);
      assert.equal(byId("overhead-press-db").overload, true);
      assert.equal(byId("dips").overload, false, "and off for the rest");
      assert.equal(byId(createdId).overload, false);

      const dumbbell = await jsonAfter(
        await call(req("POST", "/api/exercises", { body: { name: "Hammer curls (dumbells)", muscle_group: "PULL" } })),
      );
      assert.equal(dumbbell.res.status, 200);
      const explicit = await jsonAfter(
        await call(
          req("POST", "/api/exercises", {
            body: { name: "Cable crossover", muscle_group: "PUSH", weight_step: 1.25, overload: true },
          }),
        ),
      );
      assert.equal(explicit.res.status, 200);
      const list1 = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.exercises;
      assert.equal(list1.find((e) => e.id === dumbbell.body.id).weight_step, 2, "a new dumbbell exercise gets 2 kg");
      assert.equal(list1.find((e) => e.id === explicit.body.id).weight_step, 1.25, "an explicit step is kept");
      assert.equal(list1.find((e) => e.id === explicit.body.id).overload, true, "so is an explicit wave plan");

      assert.equal((await call(req("PATCH", `/api/exercises/${createdId}`, { body: { weight_step: 5, overload: true } }))).status, 200);
      const edited = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.exercises.find((e) => e.id === createdId);
      assert.equal(edited.weight_step, 5);
      assert.equal(edited.overload, true);
      for (const bad of [0, -2, 100, "heavy", null, NaN]) {
        assert.equal((await call(req("PATCH", `/api/exercises/${createdId}`, { body: { weight_step: bad } }))).status, 200);
        const after = (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.exercises.find((e) => e.id === createdId);
        assert.equal(after.weight_step, 5, `an impossible step (${JSON.stringify(bad)}) is ignored`);
      }
      assert.equal((await call(req("PATCH", `/api/exercises/${createdId}`, { body: { weight_step: 2.5, overload: false } }))).status, 200);
      for (const id of [dumbbell.body.id, explicit.body.id]) await call(req("DELETE", `/api/exercises/${id}`));
      check("weight steps and wave plans: 2 kg for dumbbells, editable per exercise, impossible values ignored");
    }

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
      weight_step: 2.5,
      overload: false,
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
    // Wave numbers survive a restore from a backup, and a spreadsheet import (which has none) keeps the day's own.
    {
      const day = (extra) => ({
        sessions: [{ date: "2026-10-18", items: [{ exercise_id: "squat", ...extra, sets: [{ warmup: false, reps: 6, weight: 100 }] }] }],
      });
      assert.equal((await call(req("POST", "/api/import", { body: day({ wave_position: 4 }) }))).status, 200);
      const read = async () =>
        (await jsonAfter(await call(req("GET", "/api/bootstrap")))).body.sessions.find((x) => x.date === "2026-10-18").items[0].wave_position;
      assert.equal(await read(), 4);
      assert.equal((await call(req("POST", "/api/import", { body: day({}) }))).status, 200);
      assert.equal(await read(), 4, "an import without wave numbers leaves the day's number alone");
      assert.equal((await call(req("POST", "/api/import", { body: day({ wave_position: 99 }) }))).status, 200);
      assert.equal(await read(), 4, "an impossible number is ignored");
      await call(req("DELETE", "/api/sessions/2026-10-18"));
      check("wave numbers are restored from a backup and kept through a spreadsheet import");
    }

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
    assert.deepEqual(acct.body, { username: OTHER, owner: false, canChangePassword: false, canChangeUsername: false, canDelete: false });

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
    const noRename = await call(
      req("POST", "/api/account/username", { cookie: session, body: { newUsername: "renamed", password: OTHER_PASSWORD } }),
    );
    assert.equal(noRename.status, 503, "renaming needs somewhere to store the account");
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

  // 21. Remote workbook download (a fake SharePoint — no network in tests).
  {
    const remoteOut = path.join(ROOT, ".tmp", "remote.mjs");
    await esbuild.build({
      entryPoints: [path.join(ROOT, "netlify", "lib", "remoteWorkbook.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      outfile: remoteOut,
      logLevel: "warning",
    });
    const remote = await import(pathToFileURL(remoteOut).href);
    const HOST = "ferhr-my.sharepoint.com";
    const TOKEN = "IQB4EuO0zYMBTJT8lOjJpsFfATdb6UYPMR58foD6Wt1ajn0";
    const SHARE = `https://${HOST}/:x:/g/personal/dv54717_fer_hr/${TOKEN}`; // an "Anyone" link, no ?e=
    const xlsx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]);
    const zip = (name) => new Response(xlsx, { status: 200, headers: name ? { "content-disposition": `attachment; filename="${name}"` } : {} });
    const html = (cookies = []) => {
      const h = new Headers({ "content-type": "text/html" });
      for (const c of cookies) h.append("set-cookie", c);
      return new Response("<html>viewer</html>", { status: 200, headers: h });
    };
    const redirect = (location, cookies = []) => {
      const h = new Headers({ location });
      for (const c of cookies) h.append("set-cookie", c);
      return new Response(null, { status: 302, headers: h });
    };
    const forbidden = () => new Response("<html>denied</html>", { status: 403, headers: { "content-type": "text/html" } });
    const DL = `https://${HOST}/personal/dv54717_fer_hr/_layouts/15/download.aspx`;
    // Wraps a handler so tests can see every request, including the cookies sent with it.
    const spy = (handler) => {
      const calls = [];
      const fetchImpl = async (input, init) => {
        const url = new URL(String(input));
        calls.push({ url, cookie: init?.headers?.Cookie, ua: init?.headers?.["User-Agent"] });
        return handler(url, init?.headers?.Cookie ?? "");
      };
      return { fetchImpl, calls };
    };
    const hasCookie = (cookie) => /FedAuth=abc/.test(cookie) && /rtFa=xyz/.test(cookie);

    // --- vetting and addresses
    assert.equal(remote.hostAllowed("1drv.ms"), true);
    assert.equal(remote.hostAllowed(HOST), true);
    assert.equal(remote.hostAllowed("onedrive.live.com"), true);
    assert.equal(remote.hostAllowed("evilsharepoint.com"), false, "suffix match needs the dot");
    assert.equal(remote.hostAllowed("sharepoint.com.evil.io"), false);
    assert.equal(remote.parseShareLink("http://1drv.ms/x"), null);
    assert.equal(remote.withDownload(remote.parseShareLink(SHARE)).searchParams.get("download"), "1");
    assert.equal(remote.withDownload(remote.parseShareLink(SHARE + "?e=dgr5Ul")).searchParams.get("e"), "dgr5Ul", "existing parameters are kept");
    assert.match(remote.sharesApi(remote.parseShareLink(SHARE), "driveitem"), /^https:\/\/ferhr-my\.sharepoint\.com\/_api\/v2\.0\/shares\/u![A-Za-z0-9_-]+\/driveitem$/);
    assert.match(remote.sharesApi(remote.parseShareLink("https://1drv.ms/x/s!abc"), "driveitem/content"), /^https:\/\/api\.onedrive\.com\/v1\.0\/shares\/u![A-Za-z0-9_-]+\/root\/content$/);

    // --- 1. the usual SharePoint flow: the link redirects, setting cookies; the download address only works WITH them
    let t = spy((url, cookie) => {
      if (url.pathname.startsWith("/:x:/g/") && url.searchParams.get("download") === "1")
        return redirect(`${DL}?UniqueId=GUID&Translate=false&tempauth=SECRETTOKEN`, ["FedAuth=abc; path=/; secure; HttpOnly", "rtFa=xyz; path=/"]);
      if (url.pathname.endsWith("/download.aspx")) return hasCookie(cookie) ? zip("Gym.xlsx") : forbidden();
      return new Response("nope", { status: 404 });
    });
    let got = await remote.downloadWorkbook(SHARE, t.fetchImpl);
    assert.equal(got.ok, true, "cookies from the first answer are sent with the next request");
    assert.equal(got.filename, "Gym.xlsx");
    assert.deepEqual([...got.bytes], [...xlsx]);
    assert.equal(t.calls.length, 2);
    assert.ok(hasCookie(t.calls[1].cookie), "the download request carried both cookies");
    assert.ok(/Chrome/.test(t.calls[0].ua), "asks like a browser");
    check("a SharePoint share link downloads when the redirect hands out cookies the file address needs");

    // --- 2. the link only ever leads to a viewer page; the file address is rebuilt from the page's document id
    t = spy((url, cookie) => {
      if (url.pathname.startsWith("/:x:/g/") && url.searchParams.get("download") === "1") return html(); // no redirect to a file
      if (url.pathname.startsWith("/:x:/g/"))
        return redirect(`https://${HOST}/personal/dv54717_fer_hr/_layouts/15/Doc.aspx?sourcedoc=%7BABC-123%7D&file=Gym.xlsx&action=default`, ["FedAuth=abc; path=/", "rtFa=xyz; path=/"]);
      if (url.pathname.endsWith("/Doc.aspx")) return html(["rtFa=xyz; path=/"]);
      if (url.pathname.endsWith("/download.aspx") && url.searchParams.get("UniqueId") === "ABC-123") return hasCookie(cookie) ? zip("Gym.xlsx") : forbidden();
      return new Response("nope", { status: 404 });
    });
    got = await remote.downloadWorkbook(SHARE, t.fetchImpl);
    assert.equal(got.ok, true, "falls back to the viewer page and its document id");
    assert.ok(t.calls.some((c) => c.url.pathname.endsWith("/download.aspx") && c.url.searchParams.get("UniqueId") === "ABC-123"));
    check("when the link only opens a viewer page, the direct download address is rebuilt from it");

    // --- 3. the sharing API hands back a ready-made download address
    t = spy((url) => {
      if (url.pathname.includes("/_api/v2.0/shares/") && url.pathname.endsWith("/driveitem"))
        return new Response(JSON.stringify({ name: "Gym.xlsx", "@content.downloadUrl": `${DL}?UniqueId=G2&tempauth=T2` }), { status: 200, headers: { "content-type": "application/json" } });
      if (url.pathname.endsWith("/download.aspx")) return zip("Gym.xlsx");
      return html();
    });
    got = await remote.downloadWorkbook(SHARE, t.fetchImpl);
    assert.equal(got.ok, true);
    check("the sharing API's download address works too");

    // --- 4. redirects are followed, but only between allowed hosts
    let evilHit = false;
    got = await remote.downloadWorkbook(SHARE, async (url) => {
      if (String(url).startsWith("https://evil.example.com")) evilHit = true;
      return redirect("https://evil.example.com/steal");
    });
    assert.equal(evilHit, false, "a redirect off Microsoft's hosts is never followed");
    assert.equal(got.ok, false);

    // --- 5. a private link (sign-in required) is explained, with the trail
    t = spy(() => redirect("https://login.microsoftonline.com/common/oauth2/authorize?client_id=SECRET"));
    got = await remote.downloadWorkbook(SHARE, t.fetchImpl);
    assert.equal(got.ok, false);
    assert.equal(got.status, 422);
    assert.match(got.error, /sign-in/);
    assert.match(got.error, /private window/, "tells how to check the link");
    assert.ok(got.detail.some((line) => line.includes("login.microsoftonline.com")), "the trail shows where it was sent");
    t = spy(() => forbidden());
    got = await remote.downloadWorkbook(SHARE, t.fetchImpl);
    assert.match(got.error, /sign-in/, "a 403 is treated the same way");
    check("a link that needs a Microsoft sign-in is explained and the failed steps are listed");

    // --- 6. the trail never contains secrets
    t = spy((url) => (url.searchParams.get("download") ? redirect(`${DL}?UniqueId=G&tempauth=SECRETTOKEN`) : html()));
    got = await remote.downloadWorkbook(SHARE + "?e=PRIVATE", t.fetchImpl);
    const trail = JSON.stringify(got.detail);
    assert.ok(!trail.includes("SECRETTOKEN") && !trail.includes("PRIVATE") && !trail.includes(TOKEN), "no query strings or full link tokens in the trail");
    assert.ok(got.detail.some((line) => line.startsWith(`GET ${HOST}/:x:/g/personal/dv54717_fer_hr/IQB4…`)), "but it does say which address was asked");
    check("the troubleshooting trail leaves out tokens and query strings");

    // --- 7. other ways it can go wrong
    got = await remote.downloadWorkbook(SHARE, async () => html());
    assert.equal(got.ok, false);
    assert.equal(got.status, 422);
    got = await remote.downloadWorkbook(SHARE, async () => new Response(xlsx, { status: 200, headers: { "content-length": String(30 * 1024 * 1024) } }));
    assert.equal(got.ok, false);
    assert.equal(got.status, 413);
    got = await remote.downloadWorkbook(SHARE, async () => {
      throw new Error("offline");
    });
    assert.equal(got.ok, false, "network errors become a clean failure");
    assert.ok(got.detail.length > 0);
    got = await remote.downloadWorkbook(SHARE, async () => zip());
    assert.equal(got.filename, "workbook.xlsx", "a safe default name when the server gives none");
    got = await remote.downloadWorkbook("https://example.com/a.xlsx", async () => zip());
    assert.equal(got.status, 400);
    check("pages that aren't workbooks, oversize files, network errors and foreign links all end cleanly");
  }

  // 22. Local accounts: sign up, rename, change password, delete — no database needed.
  {
    process.env.LOCAL_ACCOUNTS = "1";
    const cookieOf = (res) => (res.headers.get("set-cookie") ?? "").split(";")[0];
    const login = (username, password, ip) =>
      call(req("POST", "/api/login", { body: { username, password }, auth: false }), ip);
    const sessionAfter = async (path_, init, ip) => {
      const { res, body } = await jsonAfter(await call(req(init.method ?? "GET", path_, init), ip));
      return { res, body };
    };

    const auth = await jsonAfter(await call(req("GET", "/api/auth", { auth: false })));
    assert.equal(auth.body.registration, true, "sign-up is on for a local run");

    // Sign up and use the account.
    const reg = await jsonAfter(
      await call(req("POST", "/api/register", { auth: false, body: { username: "Newbie", password: "long-enough-pw" } }), "10.1.0.1"),
    );
    assert.equal(reg.res.status, 201);
    assert.deepEqual(reg.body.user, { username: "newbie", owner: false });
    let newbie = cookieOf(reg.res);
    assert.ok(fs.existsSync(path.join(ROOT, ".data", "accounts.json")), "accounts are written to .data/accounts.json");
    assert.ok(!fs.readFileSync(path.join(ROOT, ".data", "accounts.json"), "utf8").includes("long-enough-pw"), "only a hash is stored");
    const put = await call(
      req("PUT", "/api/sessions/2026-10-14", {
        cookie: newbie,
        body: { items: [{ exercise_id: "squat", sets: [{ warmup: false, reps: 5, weight: 100 }] }] },
      }),
    );
    assert.equal(put.status, 200);
    let info = await jsonAfter(await call(req("GET", "/api/account", { cookie: newbie })));
    assert.deepEqual(info.body, { username: "newbie", owner: false, canChangePassword: true, canChangeUsername: true, canDelete: true });
    check("local sign-up creates a working account; only a hash is stored");

    // Change username: validation first.
    const rename = async (cookie_, newUsername, password, ip = "10.1.0.2") =>
      jsonAfter(await call(req("POST", "/api/account/username", { cookie: cookie_, body: { newUsername, password } }), ip));
    assert.equal((await rename(newbie, "newer", "wrong-password")).res.status, 403, "password is checked first");
    assert.equal((await rename(newbie, "Bad Name!", "long-enough-pw")).res.status, 400);
    assert.equal((await rename(newbie, "newbie", "long-enough-pw")).res.status, 400, "same name");
    assert.equal((await rename(newbie, OTHER, "long-enough-pw")).res.status, 409, "an APP_USERS name is taken");
    assert.equal((await rename(newbie, "", "long-enough-pw")).res.status, 400);
    assert.equal((await call(req("POST", "/api/account/username", { cookie: "", body: {} }))).status, 401);

    // ...then the move: data, cookie, old name.
    const moved = await rename(newbie, "NEWER", "long-enough-pw");
    assert.equal(moved.res.status, 200);
    assert.deepEqual(moved.body.user, { username: "newer", owner: false });
    const oldCookie = newbie;
    newbie = cookieOf(moved.res);
    assert.notEqual(newbie, oldCookie);
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: oldCookie }))).status, 401, "the old session is signed out");
    const boot = await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: newbie })));
    assert.equal(boot.body.user.username, "newer");
    assert.ok(boot.body.sessions.some((x) => x.date === "2026-10-14"), "the workouts moved with the account");
    assert.ok(fs.existsSync(dataFile("newer")) && !fs.existsSync(dataFile("newbie")), "state moved to the new name");
    assert.equal((await login("newbie", "long-enough-pw", "10.1.0.3")).status, 401, "old name no longer signs in");
    assert.equal((await login("newer", "long-enough-pw", "10.1.0.3")).status, 200);
    check("changing username moves the account and its workouts, signs out other devices, frees nothing it shouldn't");

    // Change password on the renamed account.
    const pw = await call(
      req("POST", "/api/account/password", { cookie: newbie, body: { currentPassword: "long-enough-pw", newPassword: "a-fresh-password" } }),
    );
    assert.equal(pw.status, 200);
    newbie = cookieOf(pw); // a password change re-issues this device's cookie
    assert.equal((await login("newer", "long-enough-pw", "10.1.0.4")).status, 401);
    assert.equal((await login("newer", "a-fresh-password", "10.1.0.4")).status, 200);
    check("local password change takes effect immediately");

    // The APP_USERS owner can be renamed too; the old env name stops working and the history stays.
    const ownerLogin = await login(OWNER, OWNER_PASSWORD, "10.1.0.5");
    assert.equal(ownerLogin.status, 200);
    let ownerCookie = cookieOf(ownerLogin);
    const ownerBefore = await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: ownerCookie })));
    const history = ownerBefore.body.sessions.length;
    assert.ok(history >= seededSessions, "the owner has the seeded history");
    assert.equal((await rename(ownerCookie, "newer", OWNER_PASSWORD, "10.1.0.6")).res.status, 409, "can't take another account's name");
    const ownerMoved = await rename(ownerCookie, "dominik", OWNER_PASSWORD, "10.1.0.6");
    assert.equal(ownerMoved.res.status, 200);
    assert.deepEqual(ownerMoved.body.user, { username: "dominik", owner: true }, "owner status follows the rename");
    ownerCookie = cookieOf(ownerMoved.res);
    const ownerAfter = await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: ownerCookie })));
    assert.equal(ownerAfter.body.sessions.length, history, "no history lost");
    assert.equal((await login(OWNER, OWNER_PASSWORD, "10.1.0.7")).status, 401, "the old APP_USERS name is retired");
    assert.equal((await login("dominik", OWNER_PASSWORD, "10.1.0.7")).status, 200, "same password, new name");
    info = await jsonAfter(await call(req("GET", "/api/account", { cookie: ownerCookie })));
    assert.equal(info.body.canDelete, false, "an APP_USERS account stays undeletable, even renamed");
    const noDelete = await call(req("DELETE", "/api/account", { cookie: ownerCookie, body: { password: OWNER_PASSWORD } }));
    assert.equal(noDelete.status, 409);
    // Rename again: the chain keeps working and the owner flag follows.
    const again = await rename(ownerCookie, "dom", OWNER_PASSWORD, "10.1.0.8");
    assert.equal(again.res.status, 200);
    assert.deepEqual(again.body.user, { username: "dom", owner: true });
    assert.equal((await login("dominik", OWNER_PASSWORD, "10.1.0.9")).status, 401);
    assert.equal((await login("dom", OWNER_PASSWORD, "10.1.0.9")).status, 200);
    check("renaming an APP_USERS account retires the old name, keeps the history and the owner flag, and chains");

    // Anyone may take the retired name afterwards, and starts empty.
    const reuse = await jsonAfter(
      await call(req("POST", "/api/register", { auth: false, body: { username: OWNER, password: "reused-name-pw" } }), "10.1.0.10"),
    );
    assert.equal(reuse.res.status, 201);
    assert.deepEqual(reuse.body.user, { username: OWNER, owner: false }, "a retired name is a new, empty, non-owner account");
    const reuseBoot = await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: cookieOf(reuse.res) })));
    assert.equal(reuseBoot.body.sessions.length, 0);

    // Delete an app-created account.
    const del = await call(req("DELETE", "/api/account", { cookie: newbie, body: { password: "a-fresh-password" } }));
    assert.equal(del.status, 200);
    assert.ok(!fs.existsSync(dataFile("newer")), "the workouts are deleted too");
    assert.equal((await login("newer", "a-fresh-password", "10.1.0.11")).status, 401);
    check("deleting a local account removes it and its data");

    // Sign-up can be switched off.
    process.env.ALLOW_REGISTRATION = "false";
    assert.equal((await jsonAfter(await call(req("GET", "/api/auth", { auth: false })))).body.registration, false);
    assert.equal(
      (await call(req("POST", "/api/register", { auth: false, body: { username: "late", password: "long-enough-pw" } }), "10.1.0.12")).status,
      403,
    );
    delete process.env.ALLOW_REGISTRATION;
    check("ALLOW_REGISTRATION=false still switches sign-up off");

    // Leave nothing behind for the next run.
    delete process.env.LOCAL_ACCOUNTS;
    for (const f of ["accounts.json", "account-renames.json"]) fs.rmSync(path.join(ROOT, ".data", f), { force: true });
    for (const u of ["newbie", "newer", "dominik", "dom", OWNER]) fs.rmSync(dataFile(u), { force: true });
  }

  // 23. Rest-timer alerts: notifications posted by the local server (fake termux-notification).
  {
    const bin = fs.mkdtempSync(path.join(ROOT, ".tmp", "fake-bin-"));
    const log = path.join(bin, "calls.log");
    for (const name of ["termux-notification", "termux-notification-remove"])
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n`, { mode: 0o755 });
    const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const ownerLogin = await call(req("POST", "/api/login", { auth: false, body: { username: OWNER, password: OWNER_PASSWORD } }), "10.2.0.1");
    const cookie_ = (ownerLogin.headers.get("set-cookie") ?? "").split(";")[0];
    const post = async (seconds) => jsonAfter(await call(req("POST", "/api/rest-timer", { cookie: cookie_, body: { seconds } })));
    const del = async () => jsonAfter(await call(req("DELETE", "/api/rest-timer", { cookie: cookie_ })));

    // Off by default (Netlify, plain node): the endpoint answers "no" and does nothing.
    delete process.env.REST_ALERTS;
    assert.deepEqual((await post(30)).body, { alerts: false });
    assert.deepEqual((await del()).body, { alerts: false });
    for (const bad of [0, -5, 1.5, 3601, "30", null])
      assert.equal((await post(bad)).res.status, 400, `${JSON.stringify(bad)} is refused`);
    await sleep(50);
    assert.deepEqual(calls(), []);

    // On (Termux): a warning at 10 s left and a "rest done" at 0, then the notification is tidied away.
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    process.env.REST_ALERTS = "termux";
    process.env.REST_ALERTS_MS_PER_SECOND = "40";
    assert.deepEqual((await post(12)).body, { alerts: true });
    await sleep(12 * 40 + 100);
    let seen = calls();
    assert.equal(seen.length, 2, `warning + done, got ${JSON.stringify(seen)}`);
    assert.match(seen[0], /--content 10 seconds left .*--sound/);
    assert.match(seen[1], /--content Rest done — go! .*--sound .*--vibrate 300,150,300/);
    await sleep(25 * 40 + 150);
    seen = calls();
    assert.equal(seen.length, 3);
    assert.match(seen[2], /^termux-notification-remove gym-rest$/);
    fs.writeFileSync(log, "");

    // A rest of 10 s or less has no warning, only the end.
    assert.deepEqual((await post(6)).body, { alerts: true });
    await sleep(6 * 40 + 100);
    seen = calls();
    assert.equal(seen.length, 1);
    assert.match(seen[0], /Rest done/);
    fs.writeFileSync(log, "");

    // Skipping or pausing cancels everything; restarting replaces the old schedule.
    await post(60);
    await sleep(60);
    assert.deepEqual((await del()).body, { alerts: true });
    await sleep(60 * 40 + 200);
    assert.deepEqual(calls(), ["termux-notification-remove gym-rest"], "only the tidy-up, no late alerts");
    fs.writeFileSync(log, "");
    await post(20);
    await post(8); // replaces the 20 s schedule
    await sleep(20 * 40 + 100);
    seen = calls();
    assert.equal(seen.filter((c) => /Rest done/.test(c)).length, 1, "one end alert, from the latest schedule");
    assert.equal(seen.filter((c) => /10 seconds left/.test(c)).length, 0, "the replaced schedule never fires");
    check("rest alerts: off without Termux, otherwise a 10 s warning and an end alert as notifications; cancel and replace work");

    // Timing: both alerts are sent 3 s early — 13 s and 3 s before the end of a 20 s rest.
    process.env.REST_ALERTS_MS_PER_SECOND = "100";
    fs.writeFileSync(log, "");
    assert.deepEqual((await post(20)).body, { alerts: true });
    const t0 = Date.now();
    const countAt = async (ms) => {
      await sleep(Math.max(0, t0 + ms - Date.now()));
      return calls().length;
    };
    assert.equal(await countAt(550), 0, "nothing before 7 s into the rest");
    assert.equal(await countAt(900), 1, "the warning goes at 7 s (13 s before the end)");
    assert.equal(await countAt(1550), 1, "nothing more until 17 s");
    assert.equal(await countAt(1950), 2, "the end alert goes at 17 s (3 s before the end)");
    assert.match(calls()[0], /10 seconds left/);
    assert.match(calls()[1], /Rest done/);
    await del();
    check("rest alerts are sent 3 s early: at 13 s and 3 s before the end");

    delete process.env.REST_ALERTS;
    delete process.env.REST_ALERTS_MS_PER_SECOND;
    process.env.PATH = process.env.PATH.split(path.delimiter).slice(1).join(path.delimiter);
    // The last cancel starts termux-notification-remove without waiting for it; let it finish
    // writing its log line before the folder goes, or the removal races it (ENOTEMPTY).
    await sleep(200);
    fs.rmSync(bin, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // 24. Data safety: a refresh in the middle of a workout must never cost anyone their history.
  {
    const quiet = console.error; // the server logs the (deliberate) read errors below
    console.error = () => undefined;
    process.once("exit", () => (console.error = quiet));
    const dataDir = path.join(ROOT, ".data");
    const stateFile = dataFile(OWNER);
    const login = await call(req("POST", "/api/login", { auth: false, body: { username: OWNER, password: OWNER_PASSWORD } }), "10.3.0.1");
    const cookie_ = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const boot = async () => jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: cookie_ })));
    const putDay = (date, weight) =>
      call(req("PUT", `/api/sessions/${date}`, { cookie: cookie_, body: { items: [{ exercise_id: "squat", sets: [{ warmup: false, reps: 5, weight }] }] } }));
    const day = (i) => new Date(Date.UTC(2026, 9, 16 + i)).toISOString().slice(0, 10);

    // History logged in the app after the built-in history ends (2026-10-14).
    fs.rmSync(path.join(dataDir, "backups"), { recursive: true, force: true });
    fs.rmSync(stateFile, { force: true });
    await boot(); // seeds the owner
    for (let i = 0; i < 40; i++) assert.equal((await putDay(day(i), 60 + i)).status, 200);
    const real = (await boot()).body.sessions.length;
    assert.ok(real >= 52, `owner has seeded + logged history (${real})`);

    // 1. A file that exists but can't be read is an error, never "empty": nothing is overwritten.
    const good = fs.readFileSync(stateFile, "utf8");
    const torn = good.slice(0, Math.floor(good.length / 2));
    fs.writeFileSync(stateFile, torn);
    const bad = await call(req("GET", "/api/bootstrap", { cookie: cookie_ }));
    assert.equal(bad.status, 500, "an unreadable document fails the request");
    assert.equal(fs.readFileSync(stateFile, "utf8"), torn, "...and is left exactly as it was, not replaced by the built-in history");
    const badSave = await putDay(day(50), 99);
    assert.equal(badSave.status, 500);
    assert.equal(fs.readFileSync(stateFile, "utf8"), torn, "a save doesn't overwrite it either");
    fs.writeFileSync(stateFile, "");
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: cookie_ }))).status, 500, "an empty file is an error too");
    // ...but a read caught mid-write recovers by itself.
    fs.writeFileSync(stateFile, torn);
    setTimeout(() => fs.writeFileSync(stateFile, good), 40);
    assert.equal((await boot()).body.sessions.length, real, "a momentary torn read is retried and succeeds");
    // A document that is valid JSON but not a workout document is refused too.
    fs.writeFileSync(stateFile, JSON.stringify({ hello: "world" }));
    assert.equal((await call(req("GET", "/api/bootstrap", { cookie: cookie_ }))).status, 500);
    fs.writeFileSync(stateFile, good);
    check("an unreadable or invalid saved document is an error — never silently replaced by the built-in history");

    // 2. Writes are atomic and requests queue per account: saves and page loads at the same time lose nothing.
    const st = JSON.parse(good);
    const filler = st.sessions[0];
    for (let i = 0; i < 6000; i++)
      st.sessions.push({ ...filler, date: `2028-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`, notes: `x${i}`.padEnd(60, "x") });
    st.sessions = st.sessions.filter((x, i, arr) => arr.findIndex((y) => y.date === x.date) === i);
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 1));
    const big = (await boot()).body.sessions.length;
    for (let round = 0; round < 150; round++) {
      const results = await Promise.all([putDay("2026-12-03", 100 + (round % 50)), boot(), boot(), putDay("2026-12-03", 101 + (round % 50)), boot()]);
      for (const r of results) assert.equal(r.res ? r.res.status : r.status, 200, `request failed in round ${round}`);
      for (const r of results.filter((x) => x.res)) assert.ok(r.body.sessions.length >= big, `history dropped to ${r.body.sessions.length} in round ${round}`);
    }
    assert.ok((await boot()).body.sessions.length >= big, "all history still there after 150 overlapping save + load rounds");
    check("saves and page loads at the same moment never lose history (150 rounds on a large document)");

    // Many saves at once, to different days: none overwrites another.
    fs.writeFileSync(stateFile, good);
    const before = (await boot()).body.sessions.length;
    const days = Array.from({ length: 25 }, (_, i) => day(100 + i));
    await Promise.all(days.map((d, i) => putDay(d, 70 + i)));
    const after = (await boot()).body.sessions;
    assert.equal(after.length, before + 25, "25 simultaneous saves all land");
    for (const d of days) assert.ok(after.some((x) => x.date === d), `${d} saved`);
    check("simultaneous saves to different days all land (no lost updates)");

    // 3. Daily backup of the previous version, newest 14 kept.
    const backups = path.join(dataDir, "backups");
    const todayName = `state_${OWNER}.${new Date().toISOString().slice(0, 10)}.json`;
    assert.ok(fs.existsSync(path.join(backups, todayName)), "a backup exists after the first write of the day");
    const snap = fs.readFileSync(path.join(backups, todayName), "utf8");
    await putDay(day(200), 80);
    assert.equal(fs.readFileSync(path.join(backups, todayName), "utf8"), snap, "one backup per day: later saves don't replace it");
    JSON.parse(snap); // and it is a complete, valid document
    for (let i = 1; i <= 20; i++) fs.writeFileSync(path.join(backups, `state_${OWNER}.2026-01-${String(i).padStart(2, "0")}.json`), "{}");
    fs.rmSync(path.join(backups, todayName));
    await putDay(day(201), 81); // new "day": takes a backup and prunes the old ones
    const kept = fs.readdirSync(backups).filter((f) => f.startsWith(`state_${OWNER}.`));
    assert.equal(kept.length, 14, `only the newest 14 backups are kept (${kept.length})`);
    assert.ok(kept.includes(todayName), "...including today's");
    check("the first save each day keeps a backup of the previous version; only the newest 14 are kept");

    // A temporary file is never left behind.
    assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.endsWith(".tmp")), []);

    fs.rmSync(backups, { recursive: true, force: true });
    fs.rmSync(stateFile, { force: true });
    console.error = quiet;
  }

  // 25. Day plans are named consistently: an older "Legs" plan becomes "Legs day".
  {
    const names = (b) => b.templates.map((t) => t.name);
    const login = await call(req("POST", "/api/login", { auth: false, body: { username: OWNER, password: OWNER_PASSWORD } }), "10.4.0.1");
    const cookie_ = (login.headers.get("set-cookie") ?? "").split(";")[0];
    const boot = async () => (await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: cookie_ })))).body;
    assert.deepEqual(names(await boot()), ["Push day", "Pull day", "Legs day"], "new data uses the consistent names");

    // An account saved before the rename still has "Legs".
    const file = dataFile(OWNER);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    doc.templates.find((t) => t.id === "legs-day").name = "Legs";
    fs.writeFileSync(file, JSON.stringify(doc));
    assert.deepEqual(names(await boot()), ["Push day", "Pull day", "Legs day"], "the old name is updated when the account is opened");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).templates.find((t) => t.id === "legs-day").name, "Legs day", "...and saved");

    // A plan the user renamed on purpose, or created themselves, is left alone.
    doc.templates.find((t) => t.id === "legs-day").name = "Quads & glutes";
    doc.templates.push({ id: "mine", name: "Legs", items: [] });
    fs.writeFileSync(file, JSON.stringify(doc));
    assert.deepEqual(names(await boot()), ["Push day", "Pull day", "Quads & glutes", "Legs"]);
    fs.rmSync(file, { force: true });
    check("day plans are named alike (Push day, Pull day, Legs day); an old \"Legs\" plan is renamed, custom names are kept");
  }

  // 26. Carrying accounts to another deployment (e.g. Netlify): hashed APP_USERS + the export command.
  {
    const { execFileSync } = require("node:child_process");
    const tmpData = fs.mkdtempSync(path.join(ROOT, ".tmp", "data-"));
    const exportsDir = path.join(ROOT, "exports");
    fs.rmSync(exportsDir, { recursive: true, force: true });
    const savedEnv = { ...process.env };
    const restore = () => {
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
      Object.assign(process.env, savedEnv);
    };
    const login = (username, password, ip) => call(req("POST", "/api/login", { auth: false, body: { username, password } }), ip);
    const cookieOf = (res) => (res.headers.get("set-cookie") ?? "").split(";")[0];

    // --- the "local phone": an APP_USERS owner, plus a friend who signed up in the app, plus an owner password change
    process.env.DATA_DIR = tmpData;
    process.env.LOCAL_ACCOUNTS = "1";
    process.env.APP_USERS = `${OWNER}:${OWNER_PASSWORD},${OTHER}:${OTHER_PASSWORD}`;
    const friendPw = "friend-long-password";
    const reg = await call(req("POST", "/api/register", { auth: false, body: { username: "friend", password: friendPw } }), "10.5.0.1");
    assert.equal(reg.status, 201);
    const friendCookie = cookieOf(reg);
    const put = await call(req("PUT", "/api/sessions/2026-11-20", { cookie: friendCookie, body: { items: [{ exercise_id: "squat", sets: [{ warmup: false, reps: 5, weight: 90 }] }] } }));
    assert.equal(put.status, 200);
    const ownerNewPw = "owner-changed-password";
    const ownerLogin = await login(OWNER, OWNER_PASSWORD, "10.5.0.2");
    const pw = await call(req("POST", "/api/account/password", { cookie: cookieOf(ownerLogin), body: { currentPassword: OWNER_PASSWORD, newPassword: ownerNewPw } }));
    assert.equal(pw.status, 200);

    // --- run the real command
    const out = execFileSync(process.execPath, [path.join(ROOT, "tools", "export-accounts.cjs"), "--data"], {
      cwd: ROOT,
      env: { ...process.env },
      encoding: "utf8",
    });
    const line = out.split("\n").find((l) => l.includes("pbkdf2$") && !l.startsWith(" "));
    assert.ok(line, "the command prints the APP_USERS value");
    assert.ok(!out.includes(OWNER_PASSWORD) && !out.includes(ownerNewPw) && !out.includes(friendPw) && !out.includes(OTHER_PASSWORD), "no plain password is ever printed");
    assert.match(out, new RegExp(`Accounts: ${OWNER} \\(owner\\), ${OTHER}, friend`), "the owner is first, every account is listed");
    const entries = line.split(",");
    assert.equal(entries.length, 3);
    assert.ok(entries[0].startsWith(`${OWNER}:pbkdf2$`), "the owner comes first");
    assert.ok(fs.existsSync(path.join(exportsDir, "friend-backup.json")), "the friend's workouts were exported");
    const backup = JSON.parse(fs.readFileSync(path.join(exportsDir, "friend-backup.json"), "utf8"));
    assert.deepEqual(Object.keys(backup).sort(), ["exercises", "nutrition", "nutrition_settings", "sessions", "templates"], "same shape as Settings → JSON backup");
    assert.ok(backup.sessions.some((s) => s.date === "2026-11-20"));
    assert.match(out, /no workouts saved yet/, "an account that never logged anything is skipped, not an error");

    // --- the "Netlify site": no local accounts, no data, only the pasted environment variable
    const fresh = fs.mkdtempSync(path.join(ROOT, ".tmp", "data-"));
    process.env.DATA_DIR = fresh;
    delete process.env.LOCAL_ACCOUNTS;
    process.env.APP_USERS = line;
    assert.equal((await login(OWNER, ownerNewPw, "10.5.0.3")).status, 200, "the owner signs in with the changed password");
    assert.equal((await login(OWNER, OWNER_PASSWORD, "10.5.0.3")).status, 401, "...and not the old one");
    assert.equal((await login(OTHER, OTHER_PASSWORD, "10.5.0.4")).status, 200);
    const friendIn = await login("friend", friendPw, "10.5.0.5");
    assert.equal(friendIn.status, 200, "the account made in the app signs in on the new deployment");
    assert.equal((await login("friend", "wrong-password-here", "10.5.0.5")).status, 401);
    assert.equal((await login("friend", friendPw.toUpperCase(), "10.5.0.5")).status, 401);
    const fb = await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: cookieOf(friendIn) })));
    assert.equal(fb.body.user.username, "friend");
    assert.equal(fb.body.user.owner, false);
    assert.equal(fb.body.sessions.length, 0, "his workouts don't travel with the account…");
    const ob = await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: cookieOf(await login(OWNER, ownerNewPw, "10.5.0.6")) })));
    assert.equal(ob.body.user.owner, true, "the first account is still the owner");
    assert.ok(ob.body.sessions.length >= 12, "…except the owner's built-in history");

    // --- …so the backup restores them, through the ordinary import
    const dry = await jsonAfter(await call(req("POST", "/api/import?dryRun=1", { cookie: cookieOf(friendIn), body: backup })));
    assert.equal(dry.res.status, 200);
    assert.deepEqual(dry.body.sessionsAdded, ["2026-11-20"]);
    const done = await call(req("POST", "/api/import", { cookie: cookieOf(friendIn), body: backup }));
    assert.equal(done.status, 200);
    const after = await jsonAfter(await call(req("GET", "/api/bootstrap", { cookie: cookieOf(friendIn) })));
    assert.deepEqual(after.body.sessions.map((s) => s.date), ["2026-11-20"]);
    assert.equal(after.body.sessions[0].items[0].sets[0].weight, 90);

    // hashed env accounts behave like any other where accounts can be stored: password change and rename work
    process.env.LOCAL_ACCOUNTS = "1";
    const hashedLogin = await login("friend", friendPw, "10.5.0.7");
    const hashedCookie = cookieOf(hashedLogin);
    const chg = await call(req("POST", "/api/account/password", { cookie: hashedCookie, body: { currentPassword: friendPw, newPassword: "a-new-friend-password" } }));
    assert.equal(chg.status, 200, "the password of an account from a hashed APP_USERS entry can be changed");
    assert.equal((await login("friend", friendPw, "10.5.0.8")).status, 401, "the old password stops working");
    const nowIn = await login("friend", "a-new-friend-password", "10.5.0.8");
    assert.equal(nowIn.status, 200, "the new one works");
    const ren = await call(req("POST", "/api/account/username", { cookie: cookieOf(nowIn), body: { newUsername: "buddy", password: "a-new-friend-password" } }));
    assert.equal(ren.status, 200, "and it can be renamed");
    assert.equal((await login("friend", "a-new-friend-password", "10.5.0.9")).status, 401, "the old username is retired");
    assert.equal((await login("buddy", "a-new-friend-password", "10.5.0.9")).status, 200);

    restore();
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(fresh, { recursive: true, force: true });
    fs.rmSync(exportsDir, { recursive: true, force: true });
    check("accounts can be carried to another deployment: hashed APP_USERS, owner first, no plain passwords, workouts restorable from the backup");
  }

  // 27. The owner can download a read-only backup of every account; nobody else can, and nothing can be changed.
  {
    const tmpData = fs.mkdtempSync(path.join(ROOT, ".tmp", "data-"));
    const savedEnv = { ...process.env };
    const quiet = console.error; // an unreadable document below is logged on purpose
    console.error = () => undefined;
    const restore = () => {
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
      Object.assign(process.env, savedEnv);
      console.error = quiet;
    };
    const login = (username, password, ip) => call(req("POST", "/api/login", { auth: false, body: { username, password } }), ip);
    const register = (username, password, ip) => call(req("POST", "/api/register", { auth: false, body: { username, password } }), ip);
    const cookieOf = (res) => (res.headers.get("set-cookie") ?? "").split(";")[0];
    const get = async (p, cookie_) => jsonAfter(await call(req("GET", p, { cookie: cookie_ })));
    const fileOf = (u) => path.join(tmpData, `state_${u}.json`);
    const squat = (weight) => ({ items: [{ exercise_id: "squat", sets: [{ warmup: false, reps: 5, weight }] }] });

    try {
      process.env.DATA_DIR = tmpData;
      process.env.LOCAL_ACCOUNTS = "1";
      process.env.APP_USERS = `${OWNER}:${OWNER_PASSWORD},${OTHER}:${OTHER_PASSWORD}`;

      // A friend who signed up and logged a workout, one whose saved data is damaged, and OTHER, who never opened the app.
      const friendPw = "friend-long-password";
      const friendReg = await register("friend", friendPw, "10.6.0.1");
      assert.equal(friendReg.status, 201);
      const friend = cookieOf(friendReg);
      assert.equal((await call(req("PUT", "/api/sessions/2026-11-20", { cookie: friend, body: squat(90) }))).status, 200);
      const brokenReg = await register("broken", "broken-long-password", "10.6.0.2");
      assert.equal(brokenReg.status, 201);
      assert.equal((await call(req("PUT", "/api/sessions/2026-11-21", { cookie: cookieOf(brokenReg), body: squat(50) }))).status, 200);
      fs.writeFileSync(fileOf("broken"), "{ this is not json");
      const ownerIn = await login(OWNER, OWNER_PASSWORD, "10.6.0.3");
      assert.equal(ownerIn.status, 200);
      let owner = cookieOf(ownerIn);
      assert.equal((await get("/api/bootstrap", owner)).res.status, 200); // seeds the owner's history
      const otherIn = await login(OTHER, OTHER_PASSWORD, "10.6.0.4");
      assert.equal(otherIn.status, 200);
      const other = cookieOf(otherIn);

      // Nobody but the owner gets in — not even to the list — and the answer is the same for every method.
      for (const c of [friend, other]) {
        assert.equal((await get("/api/admin/backups", c)).res.status, 403);
        assert.equal((await get(`/api/admin/backups/${OWNER}`, c)).res.status, 403);
        assert.equal((await get("/api/admin/backups/friend", c)).res.status, 403, "not even your own, by this route");
        assert.equal((await call(req("DELETE", `/api/admin/backups/${OWNER}`, { cookie: c }))).status, 403);
      }
      assert.ok(!fs.existsSync(fileOf(OTHER)), "a refused request doesn't open anyone's account either");

      // The owner sees every account, the owner first, then A–Z — and how much each has saved.
      const list = await get("/api/admin/backups", owner);
      assert.equal(list.res.status, 200);
      assert.deepEqual(list.body.accounts.map((a) => a.username), [OWNER, OTHER, "broken", "friend"]);
      const row = (u) => list.body.accounts.find((a) => a.username === u);
      assert.equal(row(OWNER).owner, true);
      assert.equal(row(OWNER).status, "saved");
      assert.equal(row(OWNER).sessions, seededSessions);
      assert.equal(row(OWNER).lastSession, seedFile.sessions.map((s) => s.date).sort().at(-1));
      assert.deepEqual(row("friend"), { username: "friend", owner: false, status: "saved", sessions: 1, lastSession: "2026-11-20" });
      assert.deepEqual(row(OTHER), { username: OTHER, owner: false, status: "empty", sessions: 0, lastSession: null });
      assert.equal(row("broken").status, "unreadable", "a damaged document is reported, and doesn't break the list");
      assert.ok(!fs.existsSync(fileOf(OTHER)), "listing creates nothing for an account that never opened the app");
      const listed = JSON.stringify(list.body);
      for (const secret of [OWNER_PASSWORD, OTHER_PASSWORD, friendPw, "pbkdf2"]) assert.ok(!listed.includes(secret), "no passwords or hashes");

      // Downloading is a pure read: the same shape as Settings → JSON backup, the document untouched.
      const before = fs.readFileSync(fileOf("friend"), "utf8");
      const backup = await get("/api/admin/backups/friend", owner);
      assert.equal(backup.res.status, 200);
      assert.equal(backup.res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(Object.keys(backup.body).sort(), ["exercises", "nutrition", "nutrition_settings", "sessions", "templates"]);
      const stored = JSON.parse(before);
      assert.deepEqual(backup.body, { exercises: stored.exercises, templates: stored.templates, sessions: stored.sessions, nutrition: [], nutrition_settings: null });
      assert.equal((await get("/api/admin/backups/FRIEND", owner)).res.status, 200, "usernames are case-insensitive, as at sign-in");
      assert.equal(fs.readFileSync(fileOf("friend"), "utf8"), before);

      // Nothing can be written through these routes, by any method.
      for (const method of ["PUT", "POST", "PATCH", "DELETE"])
        for (const p of ["/api/admin/backups", "/api/admin/backups/friend"]) {
          const res = await call(req(method, p, { cookie: owner, body: { exercises: [], templates: [], sessions: [] } }));
          assert.equal(res.status, 405, `${method} ${p}`);
        }
      assert.equal(fs.readFileSync(fileOf("friend"), "utf8"), before, "the friend's workouts are exactly as they were");

      // Names are checked, and only workout documents can be addressed.
      assert.equal((await get(`/api/admin/backups/${OTHER}`, owner)).res.status, 404, "nothing saved yet");
      assert.ok(!fs.existsSync(fileOf(OTHER)), "...and asking doesn't create it");
      assert.equal((await get("/api/admin/backups/nobody", owner)).res.status, 404);
      assert.equal((await get("/api/admin/backups/broken", owner)).res.status, 500, "a damaged document is an error, not an empty backup");
      for (const bad of ["Bad%20Name!", "..%2Faccounts", "%E0%A4%A", "a%3Ab", "x".repeat(40)])
        assert.equal((await get(`/api/admin/backups/${bad}`, owner)).res.status, 400, bad);
      assert.equal((await get("/api/admin/backups/friend/extra", owner)).res.status, 404);
      assert.equal((await get("/api/admin", owner)).res.status, 404);

      // The point of it all: the friend lost his account, signs up again and imports the file.
      const againReg = await register("friend2", "friend2-long-password", "10.6.0.5");
      assert.equal(againReg.status, 201);
      const again = cookieOf(againReg);
      assert.equal((await call(req("POST", "/api/import", { cookie: again, body: backup.body }))).status, 200);
      const restored = await get("/api/bootstrap", again);
      assert.deepEqual(restored.body.sessions.map((s) => s.date), ["2026-11-20"]);
      assert.equal(restored.body.sessions[0].items[0].sets[0].weight, 90);

      // A renamed owner is still the owner; the old name is gone from the list.
      const ren = await call(req("POST", "/api/account/username", { cookie: owner, body: { newUsername: "boss", password: OWNER_PASSWORD } }), "10.6.0.6");
      assert.equal(ren.status, 200);
      owner = cookieOf(ren);
      const after = await get("/api/admin/backups", owner);
      assert.equal(after.res.status, 200, "the renamed owner keeps access");
      assert.deepEqual(after.body.accounts.map((a) => a.username), ["boss", OTHER, "broken", "friend", "friend2"]);
      assert.equal(after.body.accounts[0].owner, true);
      assert.equal(after.body.accounts[0].sessions, seededSessions, "the owner's history came along");
      assert.equal((await get("/api/admin/backups", other)).res.status, 403, "still nobody else");
    } finally {
      restore();
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
    check("the owner can download a read-only backup of every account (restorable by import); others get 403 and nothing can be written");
  }

  console.log(`\n${passed} checks passed.`);
}

main().catch((e) => {
  process.stderr.write(`\nFAILED: ${e instanceof Error ? e.message : e}\n`);
  if (e && e.expected !== undefined) {
    process.stderr.write(`expected: ${e.expected}\nactual:   ${e.actual}\n`);
  }
  process.exitCode = 1;
});
