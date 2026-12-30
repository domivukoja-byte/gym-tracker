/**
 * Tests for the phone ⇄ site sync.
 *
 *   node tools/test-sync.cjs
 *
 * 1. The merge rules (netlify/lib/syncMerge.ts), case by case.
 * 2. End to end: the real API handler plays the site (served over HTTP, its data in a temporary
 *    folder, with file-based accounts standing in for Netlify Database), a second temporary folder
 *    plays the phone, and the real `tools/sync.cjs` runs between them — first sync, repeat syncs,
 *    deletions, password changes, renames, conflicts and every way a sync can be refused.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(ROOT, ".tmp");
let passed = 0;

function check(name) {
  passed += 1;
  console.log(`  ok  ${name}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Both bundles fall back to local files and say so once each; that is expected here.
for (const level of ["log", "warn", "info"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    if (!String(args[0]).includes("netlify blobs unavailable")) original(...args);
  };
}

/* ======================= 1. The merge rules ======================= */

function mergeTests(m) {
  const H = (n) => `pbkdf2$100000$${String(n).padStart(32, "0")}$${"ab".repeat(16)}`;
  const T = (minute) => new Date(Date.UTC(2026, 11, 10, 12, minute)).toISOString();
  const row = (n, created = T(0), updated = created) => ({ passwordHash: H(n), createdAt: created, updatedAt: updated });
  const exercise = (id, extra = {}) => ({ id, name: id, group: "LEGS", formula: "brzycki", warmup_slots: 1, working_sets: 4, order_index: 0, ...extra });
  const workout = (date, weight = 100, exerciseId = "squat") => ({
    date,
    template_id: null,
    notes: null,
    items: [{ exercise_id: exerciseId, sets: [{ warmup: false, reps: 5, weight }] }],
  });
  const doc = (sessions = [], more = {}) => ({ seeded: true, exercises: [exercise("squat")], templates: [], sessions, ...more });
  const timed = (sessions, times) => doc(sessions, { changed: { sessions: times } });
  const side = (d = {}, envUsers = ["paketic"]) => ({ accounts: {}, renames: {}, states: {}, ...d, envUsers });
  const base = (d = {}) => ({ accounts: {}, renames: {}, states: {}, ...d });
  const ok = (r) => {
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    return r.data;
  };
  const dates = (d) => d.sessions.map((s) => s.date);
  const weight = (d, date) => d.sessions.find((s) => s.date === date)?.items[0].sets[0].weight;

  // First sync: no base, so everything from both places is combined.
  {
    const phone = side({ states: { paketic: doc([workout("2026-12-01")]) } });
    const site = side({ accounts: { friend: row(1) }, states: { paketic: doc([workout("2026-12-02")]), friend: doc([workout("2026-12-03")]) } });
    const before = structuredClone([phone, site]);
    const r = m.mergeSync(null, phone, site);
    const d = ok(r);
    assert.deepEqual(dates(d.states.paketic), ["2026-12-01", "2026-12-02"]);
    assert.deepEqual(d.accounts, { friend: row(1) });
    assert.deepEqual(dates(d.states.friend), ["2026-12-03"]);
    assert.deepEqual(r.conflicts, []);
    assert.match(r.notes[0], /^First sync/);
    assert.deepEqual(r.toPhone, ["friend: new account, 1 workout added", "paketic: 1 workout added"]);
    assert.deepEqual(r.toSite, ["paketic: 1 workout added"]);
    assert.deepEqual([phone, site], before, "the inputs are left untouched");

    const again = m.mergeSync(d, side(d), side(d));
    assert.ok(m.sameData(ok(again), d) && !again.toPhone.length && !again.toSite.length && !again.conflicts.length && !again.notes.length);
    check("first sync combines both places; syncing again changes nothing");
  }

  // The same workout differs in both places.
  {
    const r = m.mergeSync(null, side({ states: { paketic: doc([workout("2026-12-01", 100)]) } }), side({ states: { paketic: doc([workout("2026-12-01", 110)]) } }));
    assert.equal(weight(ok(r).states.paketic, "2026-12-01"), 100, "no change times: the phone wins");
    assert.equal(r.conflicts.length, 1);
    assert.equal(r.conflicts[0].kept, "phone");
    assert.equal(r.conflicts[0].key, "2026-12-01");
    assert.equal(r.conflicts[0].site.items[0].sets[0].weight, 110, "the losing version is returned");
    assert.match(r.conflicts[0].why, /neither edit has a time/);

    const newerSite = m.mergeSync(null, side({ states: { paketic: timed([workout("2026-12-01", 100)], { "2026-12-01": T(5) }) } }), side({ states: { paketic: timed([workout("2026-12-01", 110)], { "2026-12-01": T(9) }) } }));
    assert.equal(weight(ok(newerSite).states.paketic, "2026-12-01"), 110);
    assert.equal(newerSite.data.states.paketic.changed.sessions["2026-12-01"], T(9), "the winner's change time travels with it");
    assert.equal(newerSite.conflicts[0].kept, "site");
    assert.equal(newerSite.conflicts[0].phone.items[0].sets[0].weight, 100);

    const newerPhone = m.mergeSync(null, side({ states: { paketic: timed([workout("2026-12-01", 100)], { "2026-12-01": T(9) }) } }), side({ states: { paketic: timed([workout("2026-12-01", 110)], { "2026-12-01": T(5) }) } }));
    assert.equal(weight(ok(newerPhone).states.paketic, "2026-12-01"), 100);

    const onlySiteTimed = m.mergeSync(null, side({ states: { paketic: doc([workout("2026-12-01", 100)]) } }), side({ states: { paketic: timed([workout("2026-12-01", 110)], { "2026-12-01": T(1) }) } }));
    assert.equal(weight(ok(onlySiteTimed).states.paketic, "2026-12-01"), 110, "an edit with a time beats one without");

    const sameContent = m.mergeSync(null, side({ states: { paketic: timed([workout("2026-12-01")], { "2026-12-01": T(2) }) } }), side({ states: { paketic: timed([workout("2026-12-01")], { "2026-12-01": T(7) }) } }));
    assert.deepEqual(sameContent.conflicts, [], "equal content with different times is not a conflict");
    assert.equal(sameContent.data.states.paketic.changed.sessions["2026-12-01"], T(7));
    check("the same workout changed in both places: the newer edit wins (the phone without times); the other is kept aside");
  }

  // With a base: one-sided changes travel, including deletions.
  {
    const b = base({ states: { paketic: doc([workout("2026-12-01", 100), workout("2026-12-02", 100)]) } });
    const phone = side({ states: { paketic: doc([workout("2026-12-01", 100)]) } }); // deleted 12-02
    const site = side({ states: { paketic: doc([workout("2026-12-01", 120), workout("2026-12-02", 100)]) } }); // changed 12-01
    const r = m.mergeSync(b, phone, site);
    const d = ok(r).states.paketic;
    assert.deepEqual(dates(d), ["2026-12-01"]);
    assert.equal(weight(d, "2026-12-01"), 120);
    assert.deepEqual(r.conflicts, []);
    assert.deepEqual(r.toPhone, ["paketic: 1 workout changed"]);
    assert.deepEqual(r.toSite, ["paketic: 1 workout deleted"]);
    check("after a sync, a change or deletion made in one place is copied to the other");
  }

  // Deleted in one place, changed in the other: the changed one stays.
  {
    const b = base({ states: { paketic: doc([workout("2026-12-01", 100)]) } });
    const r = m.mergeSync(b, side({ states: { paketic: doc([]) } }), side({ states: { paketic: doc([workout("2026-12-01", 130)]) } }));
    assert.equal(weight(ok(r).states.paketic, "2026-12-01"), 130);
    assert.ok(r.notes.some((n) => /deleted on the phone but changed on the site/.test(n)));
    check("a workout deleted in one place but changed in the other is kept");
  }

  // Nutrition days and goals are merged like workouts: by date, with the same three-way rules.
  {
    const day = (date, kcal, extra = {}) => ({ date, kcal, protein: 100, ...extra });
    const goals = (age, extra = {}) => ({ id: "goals", sex: "male", age, height_cm: 178, activity: "sedentary", activity_custom_kcal: null, goal_mode: "tdee", adjustment_kcal: 0, fixed_kcal: null, add_exercise: true, protein_g: null, carbs_g: null, fat_g: null, ...extra });
    const food = (days, extra = {}) => doc([], { nutrition: days, ...extra });
    const kcal = (d, date) => d.nutrition.find((x) => x.date === date)?.kcal;

    // First sync: the days of both places are combined, in date order.
    const first = m.mergeSync(null, side({ states: { paketic: food([day("2026-12-02", 2100)]) } }), side({ states: { paketic: food([day("2026-12-01", 2000)]) } }));
    const merged = ok(first);
    assert.deepEqual(merged.nutrition ?? merged.states.paketic.nutrition.map((x) => x.date), ["2026-12-01", "2026-12-02"]);
    assert.ok(first.toPhone.some((l) => /1 nutrition day added/.test(l)));
    assert.ok(first.toSite.some((l) => /1 nutrition day added/.test(l)));
    assert.deepEqual(first.conflicts, []);

    // A change on one side only is copied, a deletion too; the base is what both looked like.
    const baseDoc = merged.states.paketic;
    const siteEdited = structuredClone(baseDoc);
    siteEdited.nutrition[0] = day("2026-12-01", 2200);
    siteEdited.changed = { nutrition: { "2026-12-01": T(7) } };
    const phoneDeleted = structuredClone(baseDoc);
    phoneDeleted.nutrition = phoneDeleted.nutrition.filter((x) => x.date !== "2026-12-02");
    const copied = m.mergeSync(base({ states: { paketic: baseDoc } }), side({ states: { paketic: phoneDeleted } }), side({ states: { paketic: siteEdited } }));
    assert.equal(kcal(ok(copied).states.paketic, "2026-12-01"), 2200);
    assert.equal(kcal(ok(copied).states.paketic, "2026-12-02"), undefined, "the deletion on the phone is carried over");
    assert.deepEqual(copied.conflicts, []);

    // The same day edited in both places: the newer edit wins and the other is kept aside.
    const both = m.mergeSync(
      base({ states: { paketic: baseDoc } }),
      side({ states: { paketic: food([day("2026-12-01", 2300), day("2026-12-02", 2100)], { changed: { nutrition: { "2026-12-01": T(9) } } }) } }),
      side({ states: { paketic: food([day("2026-12-01", 2200), day("2026-12-02", 2100)], { changed: { nutrition: { "2026-12-01": T(5) } } }) } }),
    );
    assert.equal(kcal(ok(both).states.paketic, "2026-12-01"), 2300);
    assert.equal(both.conflicts.length, 1);
    assert.equal(both.conflicts[0].what, "nutrition day");
    assert.equal(both.conflicts[0].key, "2026-12-01");
    assert.equal(both.conflicts[0].kept, "phone");

    // Deleted in one place, edited in the other: the edit is kept.
    const kept = m.mergeSync(
      base({ states: { paketic: baseDoc } }),
      side({ states: { paketic: food([day("2026-12-02", 2100)]) } }),
      side({ states: { paketic: food([day("2026-12-01", 2400), day("2026-12-02", 2100)], { changed: { nutrition: { "2026-12-01": T(4) } } }) } }),
    );
    assert.equal(kcal(ok(kept).states.paketic, "2026-12-01"), 2400);
    assert.ok(kept.notes.some((n) => /the nutrition of 2026-12-01 was deleted on the phone but changed on the site/.test(n)));
    check("nutrition days merge like workouts: union, one-sided changes and deletions copied, newer edit wins, an edit beats a deletion");

    // The goals are one item: changed on one side copied, on both the newer wins.
    const g0 = base({ states: { paketic: food([], { nutrition_settings: [goals(23)] }) } });
    const g1 = m.mergeSync(g0, side({ states: { paketic: food([], { nutrition_settings: [goals(24)] }) } }), side({ states: { paketic: food([], { nutrition_settings: [goals(23)] }) } }));
    assert.equal(ok(g1).states.paketic.nutrition_settings[0].age, 24);
    assert.ok(g1.toSite.some((l) => /nutrition goals update/.test(l)));
    const g2 = m.mergeSync(
      g0,
      side({ states: { paketic: food([], { nutrition_settings: [goals(24)], changed: { nutrition_settings: { goals: T(3) } } }) } }),
      side({ states: { paketic: food([], { nutrition_settings: [goals(25)], changed: { nutrition_settings: { goals: T(8) } } }) } }),
    );
    assert.equal(ok(g2).states.paketic.nutrition_settings[0].age, 25);
    assert.equal(g2.conflicts[0].what, "nutrition goals");
    check("the nutrition goals merge as one item");

    // Accounts that never used nutrition are untouched: no empty fields appear, and absent equals empty.
    const plain = ok(m.mergeSync(null, side({ states: { paketic: doc([workout("2026-12-01")]) } }), side({ states: { paketic: doc([workout("2026-12-02")]) } })));
    assert.ok(!("nutrition" in plain.states.paketic) && !("nutrition_settings" in plain.states.paketic));
    assert.equal(m.sameDoc(doc(), doc([], { nutrition: [], nutrition_settings: [] })), true);
    assert.equal(m.sameDoc(doc(), food([day("2026-12-01", 1)])), false);
    const old = m.mergeSync(base({ states: { paketic: doc() } }), side({ states: { paketic: doc() } }), side({ states: { paketic: food([day("2026-12-01", 1800)]) } }));
    assert.equal(kcal(ok(old).states.paketic, "2026-12-01"), 1800, "a site that has nutrition gives it to a phone whose document predates it");
    check("accounts without nutrition stay exactly as they were; a document from before nutrition existed merges fine");
  }

  // Whole accounts deleted in one place.
  {
    const b = base({ accounts: { buddy: row(2) }, states: { buddy: doc([workout("2026-12-01")]) } });
    const untouched = m.mergeSync(b, side(), side({ accounts: { buddy: row(2) }, states: { buddy: doc([workout("2026-12-01")]) } }));
    assert.deepEqual(ok(untouched).accounts, {});
    assert.deepEqual(untouched.data.states, {});
    assert.deepEqual(untouched.conflicts, []);
    assert.deepEqual(untouched.toSite, ["buddy: account deleted"]);

    const usedMeanwhile = m.mergeSync(b, side(), side({ accounts: { buddy: row(2) }, states: { buddy: doc([workout("2026-12-01"), workout("2026-12-02")]) } }));
    assert.deepEqual(ok(usedMeanwhile).states, {}, "deleting an account wins");
    assert.equal(usedMeanwhile.conflicts.length, 1);
    assert.equal(usedMeanwhile.conflicts[0].kept, "neither");
    assert.deepEqual(dates(usedMeanwhile.conflicts[0].site), ["2026-12-01", "2026-12-02"], "but its newer workouts are kept aside");
    check("an account deleted in one place is deleted in the other; workouts logged there meanwhile are kept aside");
  }

  // Accounts: clashes and passwords.
  {
    const clash = m.mergeSync(null, side({ accounts: { dup: row(3) } }), side({ accounts: { dup: row(4) } }));
    assert.equal(clash.ok, false);
    assert.match(clash.problems.join(" "), /different account called “dup”/);

    const env = m.mergeSync(null, side({ accounts: { paketic: row(5, T(0), T(1)) } }), side({ accounts: { paketic: row(6, T(0), T(3)) } }));
    assert.deepEqual(ok(env).accounts.paketic, row(6, T(0), T(3)), "an APP_USERS account is the same person: the newer password wins");
    assert.ok(env.notes.some((n) => /password was changed in both places/.test(n)));

    const both = m.mergeSync(base({ accounts: { friend: row(1) } }), side({ accounts: { friend: row(7, T(0), T(4)) } }), side({ accounts: { friend: row(8, T(0), T(2)) } }));
    assert.deepEqual(ok(both).accounts.friend, row(7, T(0), T(4)));

    const newHere = m.mergeSync(base({ accounts: { friend: row(1) } }), side({ accounts: { friend: row(1) } }), side({ accounts: { friend: row(9, T(0), T(5)) } }));
    assert.deepEqual(ok(newHere).accounts.friend, row(9, T(0), T(5)));
    assert.deepEqual(newHere.toPhone, ["friend: password updated"]);
    check("the same new username in both places stops the sync; password changes travel, the newer one winning");
  }

  // Renames are followed.
  {
    const viaMap = m.mergeSync(
      base({ states: { paketic: doc([workout("2026-12-01")]) } }),
      side({ renames: { paketic: "boss" }, accounts: { boss: row(9, T(5)) }, states: { boss: doc([workout("2026-12-01")]) } }),
      side({ states: { paketic: doc([workout("2026-12-01"), workout("2026-12-02")]) } }),
    );
    const d1 = ok(viaMap);
    assert.deepEqual(d1.renames, { paketic: "boss" });
    assert.deepEqual(Object.keys(d1.states), ["boss"]);
    assert.deepEqual(dates(d1.states.boss), ["2026-12-01", "2026-12-02"], "the site's workout follows the renamed account");
    assert.deepEqual(viaMap.toSite, ["paketic renamed to boss (on the phone)"]);
    assert.deepEqual(viaMap.toPhone, ["boss: 1 workout added"]);

    const viaRow = m.mergeSync(
      base({ accounts: { lf: row(10, T(1)) }, states: { lf: doc([workout("2026-12-01")]) } }),
      side({ accounts: { lf2: row(10, T(1), T(6)) }, states: { lf2: doc([workout("2026-12-01")]) } }),
      side({ accounts: { lf: row(10, T(1)) }, states: { lf: doc([workout("2026-12-01"), workout("2026-12-02")]) } }),
    );
    const d2 = ok(viaRow);
    assert.deepEqual(d2.accounts, { lf2: row(10, T(1), T(6)) });
    assert.deepEqual(Object.keys(d2.states), ["lf2"]);
    assert.deepEqual(dates(d2.states.lf2), ["2026-12-01", "2026-12-02"]);
    assert.deepEqual(viaRow.toSite, ["lf renamed to lf2 (on the phone)"]);

    const twice = m.mergeSync(
      base({ accounts: { lf: row(10, T(1)) } }),
      side({ accounts: { lfa: row(10, T(1), T(5)) } }),
      side({ accounts: { lfb: row(10, T(1), T(6)) } }),
    );
    assert.equal(twice.ok, false);
    assert.match(twice.problems.join(" "), /renamed to “lfa” on the phone but to “lfb” on the site/);
    check("an account renamed in one place keeps the other place's workouts; renaming it differently in both places stops the sync");
  }

  // Exercises and day plans.
  {
    const legPress = exercise("leg-press");
    const dangling = m.mergeSync(
      base({ states: { paketic: doc([], { exercises: [exercise("squat"), legPress] }) } }),
      side({ states: { paketic: doc([]) } }),
      side({ states: { paketic: doc([workout("2026-12-01", 100, "leg-press")], { exercises: [exercise("squat"), legPress] }) } }),
    );
    const d = ok(dangling).states.paketic;
    assert.deepEqual(d.exercises.map((e) => e.id).sort(), ["leg-press", "squat"], "an exercise a workout still uses is never removed");
    assert.ok(dangling.notes.some((n) => /kept exercise “leg-press”/.test(n)));

    const exConflict = m.mergeSync(null, side({ states: { paketic: doc([], { exercises: [exercise("squat", { working_sets: 5 })] }) } }), side({ states: { paketic: doc([], { exercises: [exercise("squat", { working_sets: 3 })] }) } }));
    assert.equal(ok(exConflict).states.paketic.exercises[0].working_sets, 5);
    assert.equal(exConflict.conflicts[0].what, "exercise");

    const plan = { id: "push-day", name: "Push day", items: [{ exercise_id: "squat", target_sets: 4 }] };
    const planChanged = { ...plan, name: "Push day!" };
    const plans = m.mergeSync(
      base({ states: { paketic: doc([], { templates: [plan] }) } }),
      side({ states: { paketic: doc([], { templates: [plan] }) } }),
      side({ states: { paketic: doc([], { templates: [planChanged] }) } }),
    );
    assert.deepEqual(ok(plans).states.paketic.templates, [planChanged]);
    assert.deepEqual(plans.toPhone, ["paketic: 1 day plan changed"]);

    const a = doc([workout("2026-12-01"), workout("2026-12-02")]);
    const b = doc([workout("2026-12-02"), workout("2026-12-01")]);
    assert.ok(m.sameData(base({ states: { paketic: a } }), base({ states: { paketic: b } })), "list order inside a document doesn't count as a change");
    check("exercises and day plans merge like workouts; an exercise still in use is kept");
  }

  // A place that lost part of its storage must not delete the other place's data.
  {
    const b = base({ accounts: { friend: row(1) }, states: { friend: doc([workout("2026-12-01")]), paketic: doc([workout("2026-12-02")]) } });
    const full = { accounts: { friend: row(1) }, states: { friend: doc([workout("2026-12-01")]), paketic: doc([workout("2026-12-02")]) } };
    const noDatabase = m.mergeSync(b, side(full), side({ states: full.states }));
    assert.equal(noDatabase.ok, false, "the site's accounts vanished but their workouts didn't: refuse");
    assert.match(noDatabase.problems.join(" "), /account “friend” is missing on the site/);
    assert.match(noDatabase.problems.join(" "), /storage problem/);
    const noWorkouts = m.mergeSync(b, side({ accounts: full.accounts, states: { friend: full.states.friend } }), side(full));
    assert.equal(noWorkouts.ok, false);
    assert.match(noWorkouts.problems.join(" "), /workouts of “paketic” are missing on the phone/);
    const deletedProperly = m.mergeSync(b, side({ states: { paketic: full.states.paketic } }), side(full));
    assert.deepEqual(Object.keys(ok(deletedProperly).states), ["paketic"], "a real account deletion (record and workouts) still goes through");
    check("a place missing accounts or workouts it can't have deleted in the app stops the sync instead of deleting them elsewhere");
  }
}

/* ======================= 2. End to end ======================= */

async function e2e() {
  const OUT = path.join(TMP, "test-sync-api.mjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "netlify", "functions", "api.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: OUT,
    logLevel: "warning",
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
  });
  const { default: handler } = await import(pathToFileURL(OUT).href);
  const LIB = path.join(TMP, "test-sync-lib.cjs");
  await esbuild.build({
    stdin: {
      contents: 'export * from "./netlify/lib/sync.ts"; export { mergeSync, sameData } from "./netlify/lib/syncMerge.ts";',
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: LIB,
    logLevel: "silent",
  });
  const lib = require(LIB);

  const work = fs.mkdtempSync(path.join(TMP, "sync-e2e-"));
  const phoneDir = path.join(work, "phone");
  const siteDir = path.join(work, "site");
  const OWNER_PW = "owner-long-password";
  const SECRET = require("node:crypto").randomBytes(32).toString("hex");
  const BASE = "http://localhost:8888";
  const savedEnv = { ...process.env };
  const PHONE = { DATA_DIR: phoneDir, LOCAL_ACCOUNTS: "1", APP_USERS: `paketic:${OWNER_PW}`, SESSION_SECRET: "phone-session-secret", SYNC_SECRET: undefined };
  const site = { DATA_DIR: siteDir, LOCAL_ACCOUNTS: "1", APP_USERS: `paketic:${OWNER_PW}`, SESSION_SECRET: "site-session-secret", SYNC_SECRET: SECRET };
  const use = (env) => {
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  delete process.env.NETLIFY_DB_URL;

  let ipCount = 0;
  async function call(env, method, p, { body, cookie, auth, ip } = {}) {
    use(env);
    const headers = { Origin: BASE };
    if (cookie) headers.Cookie = cookie;
    if (auth) headers.Authorization = auth;
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = typeof body === "string" ? body : JSON.stringify(body);
    }
    ipCount += 1;
    const res = await handler(new Request(`${BASE}${p}`, { method, headers, body: payload }), {
      ip: ip ?? `10.8.${Math.floor(ipCount / 250)}.${ipCount % 250}`,
      params: {},
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: json, text, headers: res.headers };
  }
  const cookieOf = (r) => (r.headers.get("set-cookie") ?? "").split(";")[0];
  const login = async (env, username, password) => {
    const r = await call(env, "POST", "/api/login", { body: { username, password } });
    return r.status === 200 ? cookieOf(r) : null;
  };
  const register = async (env, username, password) => {
    const r = await call(env, "POST", "/api/register", { body: { username, password } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return cookieOf(r);
  };
  const boot = async (env, cookie) => {
    const r = await call(env, "GET", "/api/bootstrap", { cookie });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const save = async (env, cookie, date, weight) => {
    const r = await call(env, "PUT", `/api/sessions/${date}`, {
      cookie,
      body: { items: [{ exercise_id: "squat", sets: [{ warmup: false, reps: 5, weight }] }] },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const weightOn = (b, date) => b.sessions.find((s) => s.date === date)?.items[0].sets[0].weight;
  const exportOf = async (env) => {
    use(env);
    return lib.exportSnapshot();
  };
  const filesOf = (dir) => {
    const out = {};
    if (!fs.existsSync(dir)) return out;
    for (const n of fs.readdirSync(dir).sort()) if (n.endsWith(".json")) out[n] = fs.readFileSync(path.join(dir, n), "utf8");
    return out;
  };
  const unchanged = () => ({ phone: filesOf(phoneDir), site: filesOf(siteDir) });

  // The site, over HTTP, for the sync script.
  const server = http.createServer(async (req, res) => {
    use(site);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const response = await handler(
      new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
      }),
      { ip: "127.0.0.1", params: {} },
    );
    res.statusCode = response.status;
    for (const [k, v] of response.headers) res.setHeader(k, v);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sitePort = server.address().port;
  const freePort = async () =>
    new Promise((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
  const appPort = await freePort(); // where the phone's app would listen; nothing does

  function runSync(extra = {}) {
    const env = { ...savedEnv };
    for (const k of ["DATA_DIR", "LOCAL_ACCOUNTS", "APP_USERS", "SESSION_SECRET", "SYNC_SECRET", "SYNC_URL", "PORT", "HOST"]) delete env[k];
    Object.assign(env, {
      DATA_DIR: phoneDir,
      LOCAL_ACCOUNTS: "1",
      APP_USERS: PHONE.APP_USERS,
      SYNC_URL: `http://127.0.0.1:${sitePort}`,
      SYNC_SECRET: SECRET,
      PORT: String(appPort),
      ...extra,
    });
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(ROOT, "tools", "sync.cjs")], { cwd: ROOT, env });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code, out }));
    });
  }

  try {
    /* --- Both places get their own history, accounts and one clashing edit. --- */
    const sOwner = await login(site, "paketic", OWNER_PW);
    await boot(site, sOwner); // seeds the owner's history
    await save(site, sOwner, "2026-12-01", 101);
    await save(site, sOwner, "2026-12-03", 103); // edited on the site first…
    let sFriend = await register(site, "friend", "friend-password-1");
    await boot(site, sFriend);
    await save(site, sFriend, "2026-12-02", 52);
    await sleep(20);
    const pOwner = await login(PHONE, "paketic", OWNER_PW);
    await boot(PHONE, pOwner);
    await save(PHONE, pOwner, "2026-12-04", 104);
    await save(PHONE, pOwner, "2026-12-03", 203); // …and later on the phone
    const pBuddy = await register(PHONE, "buddy", "buddy-password-1");
    await boot(PHONE, pBuddy);
    await save(PHONE, pBuddy, "2026-12-05", 55);
    const stored = JSON.parse(fs.readFileSync(path.join(siteDir, "state_paketic.json"), "utf8"));
    assert.ok(stored.changed.sessions["2026-12-03"], "saving a workout records when it changed");
    assert.equal((await boot(site, sOwner)).changed, undefined, "…but change times never reach the app");

    /* --- Refused before anything is written. --- */
    let before = unchanged();
    let r = await runSync({ SYNC_SECRET: undefined });
    assert.equal(r.code, 1);
    assert.match(r.out, /not set up yet/);
    site.SYNC_SECRET = undefined;
    r = await runSync();
    assert.match(r.out, /isn't set up on this site/);
    site.SYNC_SECRET = "short";
    r = await runSync();
    assert.match(r.out, /too short/);
    site.SYNC_SECRET = SECRET;
    r = await runSync({ SYNC_SECRET: "b".repeat(64) });
    assert.equal(r.code, 1);
    assert.match(r.out, /refused the key/);
    r = await runSync({ SYNC_URL: "http://example.com" });
    assert.match(r.out, /must start with https:\/\//);
    r = await runSync({ SYNC_URL: `http://127.0.0.1:${await freePort()}` });
    assert.match(r.out, /couldn't reach the site/);
    const old = http.createServer((q, s) => {
      s.statusCode = 404;
      s.end(JSON.stringify({ error: "Not found" }));
    });
    await new Promise((resolve) => old.listen(0, "127.0.0.1", resolve));
    r = await runSync({ SYNC_URL: `http://127.0.0.1:${old.address().port}` });
    old.close();
    assert.match(r.out, /doesn't have sync yet/);
    // The site as it was before this update answers any unknown route with "Sign in required".
    const oldSite = http.createServer((q, s) => {
      s.statusCode = 401;
      s.setHeader("Content-Type", "application/json");
      s.end(JSON.stringify({ error: "Sign in required" }));
    });
    await new Promise((resolve) => oldSite.listen(0, "127.0.0.1", resolve));
    r = await runSync({ SYNC_URL: `http://127.0.0.1:${oldSite.address().port}` });
    oldSite.close();
    assert.match(r.out, /doesn't have sync yet/, "an older site is not mistaken for a wrong key");
    assert.deepEqual(unchanged(), before, "nothing was written anywhere");
    assert.ok(!fs.existsSync(path.join(phoneDir, "sync", "last-sync.json")));
    check("a sync that isn't set up, has the wrong key, or can't reach a site with sync changes nothing and says why");

    /* --- The app must not be running on the same data. --- */
    const dummy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "netlify-dev.cjs"], { stdio: "ignore" });
    await sleep(200);
    fs.mkdirSync(phoneDir, { recursive: true });
    fs.writeFileSync(path.join(phoneDir, ".server.pid"), String(dummy.pid));
    r = await runSync();
    assert.equal(r.code, 1);
    assert.match(r.out, /still running/);
    dummy.kill();
    const listener = net.createServer().listen(appPort, "127.0.0.1");
    await sleep(100);
    r = await runSync();
    listener.close();
    assert.match(r.out, /still running/, "something answering on the app's port counts too");
    assert.deepEqual(unchanged(), before);
    await sleep(200);
    check("the sync refuses to run while the app is running on the same data");

    /* --- First sync: everything combined. --- */
    r = await runSync(); // the stale pid file of the dummy is ignored
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /site → phone: friend: new account, 1 workout added/);
    assert.match(r.out, /site → phone: paketic: 1 workout added/);
    assert.match(r.out, /phone → site: buddy: new account, 1 workout added/);
    assert.match(r.out, /phone → site: paketic: 1 workout added, 1 workout changed/);
    assert.match(r.out, /conflict: paketic, workout 2026-12-03: changed in both places; the phone's edit was newer/);
    assert.match(r.out, /First sync/);
    for (const env of [site, PHONE]) {
      const owner = await boot(env, await login(env, "paketic", OWNER_PW));
      assert.equal(weightOn(owner, "2026-12-01"), 101);
      assert.equal(weightOn(owner, "2026-12-03"), 203);
      assert.equal(weightOn(owner, "2026-12-04"), 104);
      assert.equal(weightOn(await boot(env, await login(env, "friend", "friend-password-1")), "2026-12-02"), 52);
      assert.equal(weightOn(await boot(env, await login(env, "buddy", "buddy-password-1")), "2026-12-05"), 55);
    }
    assert.ok(lib.sameData(await exportOf(site), await exportOf(PHONE)), "both places hold exactly the same data");
    const conflictFiles = fs.readdirSync(path.join(phoneDir, "sync", "conflicts"));
    assert.equal(conflictFiles.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(phoneDir, "sync", "conflicts", conflictFiles[0]), "utf8"));
    assert.equal(saved.conflicts[0].site.items[0].sets[0].weight, 103, "the site's older version is kept aside");
    assert.equal(fs.readdirSync(path.join(phoneDir, "sync", "backups")).length, 2, "copies of both places were saved first");
    assert.ok(!r.out.includes(OWNER_PW) && !fs.readFileSync(path.join(phoneDir, "sync", "last-sync.json"), "utf8").includes("buddy-password-1"));
    check("first sync: both places end up identical — new accounts sign in on either side, the newer edit of a clashing workout wins");

    /* --- Nothing new: nothing is written. --- */
    before = unchanged();
    r = await runSync();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /already in sync/);
    assert.deepEqual(unchanged(), before);
    check("syncing again with nothing new writes nothing");

    /* --- Deletions and password changes travel. --- */
    assert.equal((await call(PHONE, "DELETE", "/api/sessions/2026-12-04", { cookie: pOwner })).status, 200);
    const pw = await call(site, "POST", "/api/account/password", { cookie: sFriend, body: { currentPassword: "friend-password-1", newPassword: "friend-password-2" } });
    assert.equal(pw.status, 200);
    sFriend = cookieOf(pw); // a password change signs out other sessions and re-issues this one
    r = await runSync();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /phone → site: paketic: 1 workout deleted/);
    assert.match(r.out, /site → phone: friend: password updated/);
    assert.equal(weightOn(await boot(site, sOwner), "2026-12-04"), undefined);
    assert.ok(await login(PHONE, "friend", "friend-password-2"), "the new password works on the phone");
    assert.equal(await login(PHONE, "friend", "friend-password-1"), null, "the old one doesn't");
    check("a deleted workout and a changed password are copied to the other place");

    /* --- An account deleted on the site is deleted on the phone. --- */
    const sBuddy = await login(site, "buddy", "buddy-password-1");
    assert.equal((await call(site, "DELETE", "/api/account", { cookie: sBuddy, body: { password: "buddy-password-1" } })).status, 200);
    r = await runSync();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /site → phone: buddy: account deleted/);
    assert.equal(await login(PHONE, "buddy", "buddy-password-1"), null);
    assert.ok(!fs.existsSync(path.join(phoneDir, "state_buddy.json")));
    check("an account deleted in one place is deleted in the other, with its workouts");

    /* --- Deleted on the phone but changed on the site: kept. --- */
    assert.equal((await call(PHONE, "DELETE", "/api/sessions/2026-12-01", { cookie: pOwner })).status, 200);
    await save(site, sOwner, "2026-12-01", 111);
    r = await runSync();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /was deleted on the phone but changed on the site, so it was kept/);
    assert.equal(weightOn(await boot(PHONE, pOwner), "2026-12-01"), 111);
    assert.equal(weightOn(await boot(site, sOwner), "2026-12-01"), 111);
    check("a workout deleted in one place but changed in the other is kept in both");

    /* --- A rename on the phone keeps what the site logged under the old name. --- */
    const pFriend = await login(PHONE, "friend", "friend-password-2");
    const ren = await call(PHONE, "POST", "/api/account/username", { cookie: pFriend, body: { newUsername: "friend2", password: "friend-password-2" } });
    assert.equal(ren.status, 200, JSON.stringify(ren.body));
    await save(site, sFriend, "2026-12-06", 66);
    r = await runSync();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /phone → site: friend renamed to friend2 \(on the phone\)/);
    const renamedOnSite = await login(site, "friend2", "friend-password-2");
    assert.ok(renamedOnSite, "the new name signs in on the site");
    assert.equal(await login(site, "friend", "friend-password-2"), null, "the old name doesn't");
    const friendData = await boot(site, renamedOnSite);
    assert.equal(weightOn(friendData, "2026-12-02"), 52);
    assert.equal(weightOn(friendData, "2026-12-06"), 66, "the workout logged on the site under the old name came along");
    assert.equal(weightOn(await boot(PHONE, await login(PHONE, "friend2", "friend-password-2")), "2026-12-06"), 66);
    check("an account renamed on the phone is renamed on the site, keeping the workouts the site logged meanwhile");

    /* --- The same new username in both places: stop, change nothing. --- */
    const pDup = await register(PHONE, "dup", "dup-password-phone");
    await register(site, "dup", "dup-password-site");
    before = unchanged();
    r = await runSync();
    assert.equal(r.code, 1);
    assert.match(r.out, /different account called “dup”/);
    assert.match(r.out, /Nothing was changed on the phone or the site/);
    assert.deepEqual(unchanged(), before);
    assert.equal((await call(PHONE, "DELETE", "/api/account", { cookie: pDup, body: { password: "dup-password-phone" } })).status, 200);
    r = await runSync();
    assert.equal(r.code, 0, r.out);
    assert.ok(await login(PHONE, "dup", "dup-password-site"), "once resolved, the site's account comes over");
    check("the same new username created in both places stops the sync without changing anything");

    /* --- The site's sync route itself. --- */
    const key = `Bearer ${SECRET}`;
    assert.equal((await call(site, "GET", "/api/sync")).status, 401, "no key");
    assert.equal((await call(site, "GET", "/api/sync", { cookie: sOwner })).status, 401, "the owner's sign-in is not a key");
    for (let i = 0; i < 5; i++) assert.equal((await call(site, "GET", "/api/sync", { auth: "Bearer wrong", ip: "10.99.0.1" })).status, 401);
    assert.equal((await call(site, "GET", "/api/sync", { auth: key, ip: "10.99.0.1" })).status, 429, "too many wrong keys");
    const got = await call(site, "GET", "/api/sync", { auth: key });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("cache-control"), "private, no-store");
    assert.ok(!got.text.includes(OWNER_PW) && !got.text.includes("friend-password-2"), "no plain passwords");
    for (const row of Object.values(got.body.accounts)) assert.match(row.passwordHash, /^pbkdf2\$/);
    for (const method of ["POST", "DELETE", "PATCH"]) assert.equal((await call(site, method, "/api/sync", { auth: key })).status, 405, method);
    const data = { accounts: got.body.accounts, renames: got.body.renames, states: got.body.states };
    const putSync = (body) => call(site, "PUT", "/api/sync", { auth: key, body });
    assert.equal((await putSync({ version: 1, basedOn: got.body.fingerprint, data })).status, 400, "format missing");
    assert.equal((await putSync({ format: "gym-tracker-sync", version: 99, basedOn: got.body.fingerprint, data })).status, 409, "other version");
    const badHash = structuredClone(data);
    badHash.accounts.friend2.passwordHash = "plain-text";
    assert.equal((await putSync({ format: "gym-tracker-sync", version: 1, basedOn: got.body.fingerprint, data: badHash })).status, 400);
    const twoOnOneDay = structuredClone(data);
    twoOnOneDay.states.paketic.sessions.push(twoOnOneDay.states.paketic.sessions[0]);
    assert.equal((await putSync({ format: "gym-tracker-sync", version: 1, basedOn: got.body.fingerprint, data: twoOnOneDay })).status, 400);
    for (const bad of [{ nutrition: "x" }, { nutrition: [{ date: "nope" }] }, { nutrition: [{ date: "2026-12-01" }, { date: "2026-12-01" }] }, { nutrition_settings: [{ id: "other" }] }, { nutrition_settings: [{ id: "goals" }, { id: "goals" }] }]) {
      const badNutrition = structuredClone(data);
      Object.assign(badNutrition.states.paketic, bad);
      assert.equal((await putSync({ format: "gym-tracker-sync", version: 1, basedOn: got.body.fingerprint, data: badNutrition })).status, 400, JSON.stringify(bad));
    }
    await save(site, sOwner, "2026-12-07", 77); // someone saves on the site meanwhile
    const stale = await putSync({ format: "gym-tracker-sync", version: 1, basedOn: got.body.fingerprint, data });
    assert.equal(stale.status, 409, "an upload based on old data is refused");
    assert.equal(weightOn(await boot(site, sOwner), "2026-12-07"), 77, "…and the new workout is still there");
    assert.equal((await call(site, "PUT", "/api/sync", { auth: key, body: "{not json" })).status, 400);
    check("the sync route needs the key (never a cookie), throttles wrong keys, and refuses bad, stale or mismatched uploads");

    /* --- The local app tells the sync it is running, and stops cleanly. --- */
    if (fs.existsSync(path.join(ROOT, "dist", "index.html"))) {
      const appDir = path.join(work, "app");
      const port = await freePort();
      const app = spawn(process.execPath, [path.join(ROOT, "tools", "netlify-dev.cjs")], {
        cwd: ROOT,
        env: { ...savedEnv, DATA_DIR: appDir, PORT: String(port), HOST: "127.0.0.1", SESSION_SECRET: "x".repeat(32), APP_USERS: "", REST_ALERTS: "off" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      app.stdout.on("data", (d) => (log += d));
      app.stderr.on("data", (d) => (log += d));
      for (let i = 0; i < 100 && !log.includes("listening on"); i++) await sleep(100);
      assert.ok(log.includes("listening on"), log);
      assert.equal(fs.readFileSync(path.join(appDir, ".server.pid"), "utf8").trim(), String(app.pid));
      const exited = new Promise((resolve) => app.on("exit", resolve));
      app.kill("SIGTERM");
      await exited;
      assert.ok(!fs.existsSync(path.join(appDir, ".server.pid")), "stopping the app removes its pid file");
      check("the local app writes a pid file while it runs and removes it when stopped");
    } else {
      console.log("  --  (dist/ isn't built: the local app's pid file check was skipped)");
    }
  } finally {
    server.close();
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const mergeOut = path.join(TMP, "test-sync-merge.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "netlify", "lib", "syncMerge.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: mergeOut,
    logLevel: "warning",
  });
  mergeTests(require(mergeOut));
  await e2e();
  console.log(`\n${passed} checks passed.`);
}

main().catch((e) => {
  process.stderr.write(`\nFAILED: ${e instanceof Error ? e.stack || e.message : e}\n`);
  if (e && e.expected !== undefined) process.stderr.write(`expected: ${JSON.stringify(e.expected)}\nactual:   ${JSON.stringify(e.actual)}\n`);
  process.exitCode = 1;
});
