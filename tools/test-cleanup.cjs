/**
 * Tests for tools/cleanup-exercises.cjs:   node tools/test-cleanup.cjs
 *
 * The real API handler plays the site (over HTTP, its data in a temporary folder) and the real
 * tool runs against it, on accounts that look like the real situation: a spelling that exists in
 * two forms in one account, a name that only exists in the old form, a workout that has both
 * spellings on the same day, exercises nobody ever logged, an account with almost nothing.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");
const { plan, verify } = require("./cleanup-exercises.cjs");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join(ROOT, ".tmp");
let passed = 0;
const check = (name) => {
  passed += 1;
  console.log(`  ok  ${name}`);
};

for (const level of ["log", "warn", "info"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    if (!String(args[0]).includes("netlify blobs unavailable")) original(...args);
  };
}

/* ---------------- fixtures ---------------- */

const ex = (id, name, group, i, extra = {}) => ({ id, name, group, formula: "brzycki", warmup_slots: 1, working_sets: 4, order_index: i, weight_step: 2.5, overload: false, ...extra });
const set = (reps, weight, warmup = false) => ({ warmup, reps, weight });
const sess = (date, template_id, items, notes = null) => ({ date, template_id, notes, items });
const item = (exercise_id, sets) => ({ exercise_id, sets });

function fixtures() {
  const paketic = {
    seeded: true,
    exercises: [
      ex("bench", "Bench", "PUSH", 0),
      ex("tricep-pushdowns", "Tricep pushdowns", "PUSH", 1),
      ex("lat-raises", "Lat raises", "PUSH", 2),
      ex("triceps-pulldowns-ropes", "Triceps pulldowns (ropes)", "PUSH", 3), // old spelling, never logged by paketic
      ex("pullups", "Pullups", "PULL", 4),
      ex("preacher-curls", "Preacher curls", "PULL", 5),
      ex("leg-curls-machine", "Leg curls (machine)", "LEGS", 6), // nobody ever logs it
      ex("abs", "Abs", "PUSH", 7), // nobody ever logs it
    ],
    templates: [
      { id: "push-day", name: "Push day", items: [{ exercise_id: "bench", target_sets: 4 }] },
      { id: "pull-day", name: "Pull day", items: [{ exercise_id: "pullups", target_sets: 4 }] },
      { id: "legs-day", name: "Legs day", items: [{ exercise_id: "leg-curls-machine", target_sets: 4 }] },
    ],
    sessions: [
      sess("2026-12-10", "push-day", [item("bench", [set(10, 60, true), set(7, 85), set(6, 85)]), item("tricep-pushdowns", [set(12, 30)])], "felt good"),
      sess("2026-12-12", "legs-day", [item("pullups", [set(6, 0)])]),
      sess("2026-12-19", "pull-day", [item("pullups", [set(5, 0, true), set(8, 0), set(7, 0), set(6, 0)]), item("preacher-curls", [set(10, 25), set(9, 25), set(8, 25)])]),
      sess("2026-12-20", "push-day", [item("bench", [set(10, 60, true), set(7, 87.5), set(7, 87.5), set(6, 85)]), item("tricep-pushdowns", [set(12, 32.5), set(11, 32.5)]), item("lat-raises", [set(12, 10), set(12, 10)])]),
    ],
  };
  // The old workbook spellings; one workout logged both spellings on the same day.
  const petar = {
    seeded: true,
    exercises: [
      ex("bench", "Bench", "PUSH", 0),
      ex("triceps-pulldowns-ropes", "Triceps pulldowns (ropes)", "PUSH", 1),
      ex("tricep-pushdowns", "Tricep pushdowns", "PUSH", 2),
      ex("lat-raises-dumbells", "Lat raises (dumbells)", "PUSH", 3),
      ex("dips", "Dips", "PUSH", 4),
      ex("squat", "Squat", "LEGS", 5), // nobody ever logs it
    ],
    templates: [{ id: "push-day", name: "Push day", items: [{ exercise_id: "triceps-pulldowns-ropes", target_sets: 4 }] }],
    sessions: [
      sess("2026-12-05", "push-day", [item("bench", [set(8, 70), set(8, 70)]), item("triceps-pulldowns-ropes", [set(12, 27.5), set(10, 27.5)]), item("lat-raises-dumbells", [set(12, 8), set(11, 8)])]),
      sess("2026-12-08", null, [item("triceps-pulldowns-ropes", [set(12, 30)]), item("dips", [set(8, 0)]), item("tricep-pushdowns", [set(11, 30)])]), // both spellings, same day
    ],
  };
  // Hardly anything: lacks most of what the new plans need.
  const ana = {
    seeded: true,
    exercises: [ex("bench", "bench ", "PUSH", 0), ex("squat", "Squat", "LEGS", 1)],
    templates: [{ id: "custom", name: "My own", items: [] }],
    sessions: [sess("2026-12-11", "custom", [item("bench", [set(5, 40)])])],
  };
  return { paketic, petar, ana };
}

const setsPerKey = (doc, keyOf) => {
  const names = new Map(doc.exercises.map((e) => [e.id, keyOf(e.name)]));
  const out = {};
  for (const s of doc.sessions) for (const i of s.items) out[names.get(i.exercise_id)] = (out[names.get(i.exercise_id)] ?? 0) + i.sets.length;
  return out;
};

/* ---------------- 1. the plan, as a pure function ---------------- */

function unitTests() {
  const before = fixtures();
  const { states, report } = plan(before, { now: "2026-12-21T10:00:00.000Z" });
  const P = states.paketic;
  const Q = states.petar;
  const A = states.ana;
  const names = (d) => d.exercises.map((e) => e.name).sort();

  assert.deepEqual(names(Q), ["Bench", "Dips", "Lat raises", "Pullups", "Preacher curls", "Tricep pushdowns"].sort(), "petar: both old spellings gone; plans' exercises added");
  check("petar's old spellings are merged, unused ones removed, plan exercises added");
  assert.deepEqual(names(P), ["Bench", "Dips", "Lat raises", "Preacher curls", "Pullups", "Tricep pushdowns"].filter((n) => n !== "Dips").sort(), "paketic: unused removed, old spelling removed");
  check("paketic keeps exactly what is logged by someone and needed by the plans");
  assert.ok(!names(P).includes("Leg curls (machine)") && !names(Q).includes("Squat") && !names(P).includes("Abs"), "nobody-ever-logged exercises are gone everywhere");
  assert.ok(report.deletedEverywhere.includes("Abs") && report.deletedEverywhere.includes("Squat") && report.deletedEverywhere.includes("Leg curls (machine)"));
  check("exercises nobody ever logged are removed from every account");
  assert.ok(names(A).includes("Squat") === false, "ana's squat is unused by everyone");
  check("a name used only by nobody is removed even from the account that has few exercises");

  // Nothing logged is lost: every set is where it was (counted by exercise name).
  const key = (n) => ({ "triceps pulldowns (ropes)": "tricep pushdowns", "lat raises (dumbells)": "lat raises" }[n.trim().toLowerCase()] ?? n.trim().toLowerCase());
  for (const u of Object.keys(before)) assert.deepEqual(setsPerKey(states[u], key), setsPerKey(before[u], key), `${u}: sets per exercise`);
  check("every set of every account is still on the same exercise");
  assert.equal(before.petar.sessions[0].items[1].sets.length, 2);
  const d5 = Q.sessions.find((s) => s.date === "2026-12-05");
  const names5 = d5.items.map((i) => Q.exercises.find((e) => e.id === i.exercise_id).name);
  assert.deepEqual(names5, ["Bench", "Tricep pushdowns", "Lat raises"]);
  assert.deepEqual(d5.items[1].sets, [set(12, 27.5), set(10, 27.5)]);
  check("petar's history shows the new names with the same reps and weights");
  const d8 = Q.sessions.find((s) => s.date === "2026-12-08");
  const tri = d8.items.find((i) => Q.exercises.find((e) => e.id === i.exercise_id).name === "Tricep pushdowns");
  assert.equal(tri.sets.length, 2);
  assert.equal(d8.items.length, 2);
  assert.equal(report.users.petar.sameDayMerges.length, 1);
  check("a day with both spellings keeps all its sets in one block, and is flagged");
  assert.equal(Q.sessions[0].notes, null);
  assert.equal(P.sessions[0].notes, "felt good");
  check("notes and dates are untouched");

  for (const doc of Object.values(states)) {
    assert.deepEqual(doc.templates.map((t) => t.name), ["Push", "Pull"]);
    const nm = (t) => t.items.map((i) => doc.exercises.find((e) => e.id === i.exercise_id).name);
    assert.deepEqual(nm(doc.templates[0]), ["Bench", "Tricep pushdowns", "Lat raises"]);
    assert.deepEqual(nm(doc.templates[1]), ["Pullups", "Preacher curls"]);
    assert.deepEqual(doc.templates[0].items.map((i) => i.target_sets), [3, 2, 2]);
    assert.deepEqual(doc.templates[1].items.map((i) => i.target_sets), [3, 3]);
  }
  check("every account has exactly Push (from 20.12) and Pull (from 19.12), in the session's order");
  assert.equal(P.sessions.find((s) => s.date === "2026-12-10").template_id, "push");
  assert.equal(P.sessions.find((s) => s.date === "2026-12-12").template_id, null);
  assert.equal(A.sessions[0].template_id, null);
  check("old workouts point at the new plans, or at none");

  assert.equal(A.exercises.find((e) => e.name === "Bench").id, "bench");
  assert.ok(A.exercises.some((e) => e.name === "Bench" && e.id === "bench") && A.sessions[0].items[0].exercise_id === "bench");
  check("a name that differs only in case/spacing is the same exercise (ana's 'bench ' is renamed to 'Bench')");

  // The sync merge keys: changed items get the time, deleted ones lose theirs.
  assert.equal(Q.changed.templates.push, "2026-12-21T10:00:00.000Z");
  assert.ok(!("push-day" in (Q.changed.templates ?? {})));
  assert.ok(!("squat" in (Q.changed?.exercises ?? {})));
  check("change times are updated for the sync");

  // Idempotent: a second run changes no data.
  const again = plan(states, { now: "2026-12-21T11:00:00.000Z" }).states;
  for (const u of Object.keys(states)) {
    for (const f of ["exercises", "templates", "sessions"]) assert.deepEqual(again[u][f], states[u][f], `${u}.${f} after a second run`);
  }
  check("running it twice changes nothing");

  // The safety net really refuses.
  const broken = JSON.parse(JSON.stringify(states));
  broken.petar.sessions[0].items[1].sets.pop();
  assert.throws(() => verify(before, broken, (n) => n.toLowerCase(), Object.keys(before)), /Safety check failed/);
  const moved = JSON.parse(JSON.stringify(states));
  moved.paketic.sessions[3].items[2].exercise_id = "bench";
  assert.throws(() => verify(before, moved, key, Object.keys(before)), /Safety check failed/);
  check("the safety check refuses a lost set and a set moved to another exercise");

  assert.throws(() => plan(before, { pushDate: "2026-01-01" }), /no workout on 2026-01-01/);
  assert.throws(() => plan(before, { owner: "nobody" }), /no account called/);
  check("it stops with a clear message if the source workout or account doesn't exist");

  const odd = fixtures();
  odd.ana.exercises.push(ex("pull-ups", "Pull ups", "PULL", 5));
  odd.ana.sessions.push(sess("2026-12-12", null, [item("pull-ups", [set(6, 0)])]));
  assert.ok(plan(odd).report.warnings.some((w) => w.includes("Pull ups") && w.includes("Pullups")));
  check("look-alike names are only warned about, never merged on a guess");
  const extra = plan(odd, { aliases: [["Pull ups", "Pullups"]] });
  assert.equal(extra.states.ana.exercises.filter((e) => e.name === "Pullups").length, 1);
  assert.equal(setsPerKey(extra.states.ana, (n) => (n === "Pull ups" ? "pullups" : n.toLowerCase())).pullups, 1);
  check("an extra --alias merges them");
}

/* ---------------- 2. end to end, through the real API ---------------- */

async function e2e() {
  const OUT = path.join(TMP, "test-cleanup-api.mjs");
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
  fs.mkdirSync(TMP, { recursive: true });
  const work = fs.mkdtempSync(path.join(TMP, "cleanup-e2e-"));
  const siteDir = path.join(work, "site");
  fs.mkdirSync(siteDir, { recursive: true });
  const SECRET = require("node:crypto").randomBytes(32).toString("hex");
  const site = { DATA_DIR: siteDir, LOCAL_ACCOUNTS: "1", APP_USERS: "paketic:owner-long-password", SESSION_SECRET: "site-session-secret", SYNC_SECRET: SECRET };
  for (const [k, v] of Object.entries(site)) process.env[k] = v;

  const f = fixtures();
  for (const [user, doc] of Object.entries(f)) fs.writeFileSync(path.join(siteDir, `state_${user}.json`), JSON.stringify(doc, null, 1));
  const files = () => Object.fromEntries(fs.readdirSync(siteDir).filter((n) => n.endsWith(".json")).map((n) => [n, fs.readFileSync(path.join(siteDir, n), "utf8")]));

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const response = await handler(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks) }), { ip: "127.0.0.1", params: {} });
    res.statusCode = response.status;
    for (const [k, v] of response.headers) res.setHeader(k, v);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  const run = (args, env = {}) =>
    new Promise((resolve) => {
      const e = { ...process.env, SYNC_URL: url, SYNC_SECRET: SECRET, CLEANUP_BACKUP_DIR: path.join(work, "backups"), ...env };
      const child = spawn(process.execPath, [path.join(ROOT, "tools", "cleanup-exercises.cjs"), ...args], { cwd: ROOT, env: e });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolve({ code, out }));
    });

  try {
    const start = files();
    let r = await run([]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Dry run — nothing was written/);
    assert.match(r.out, /"Triceps pulldowns \(ropes\)" → "Tricep pushdowns"/);
    assert.match(r.out, /"Lat raises \(dumbells\)" → "Lat raises"/);
    assert.deepEqual(files(), start, "a dry run must not change a single byte");
    check("e2e: the dry run reports the merges and writes nothing");

    r = await run(["--apply"], { SYNC_SECRET: "b".repeat(64) });
    assert.notEqual(r.code, 0);
    assert.deepEqual(files(), start);
    check("e2e: a wrong key changes nothing");

    r = await run(["--apply"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /matches/);
    const backups = fs.readdirSync(path.join(work, "backups"));
    assert.equal(backups.length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(work, "backups", backups[0]), "utf8"));
    assert.deepEqual(saved.states.petar.sessions, f.petar.sessions, "the backup is the old data");
    check("e2e: apply writes a backup of the old data, then the new data, and reads it back");

    const after = Object.fromEntries(Object.keys(f).map((u) => [u, JSON.parse(fs.readFileSync(path.join(siteDir, `state_${u}.json`), "utf8"))]));
    for (const u of Object.keys(after)) {
      assert.deepEqual(after[u].templates.map((t) => t.name), ["Push", "Pull"]);
      assert.equal(after[u].sessions.length, f[u].sessions.length);
    }
    assert.ok(!after.petar.exercises.some((e) => /pulldowns|dumbells/i.test(e.name)));
    check("e2e: the site's stored documents are clean, with all workouts still there");

    // The app itself still reads the result: log in as the owner and bootstrap.
    const login = await fetch(`${url}/api/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: url }, body: JSON.stringify({ username: "paketic", password: "owner-long-password" }) });
    assert.equal(login.status, 200, await login.clone().text());
    const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    const boot = await fetch(`${url}/api/bootstrap`, { headers: { cookie } });
    const data = await boot.json();
    assert.equal(boot.status, 200);
    assert.deepEqual(data.templates.map((t) => t.name), ["Push", "Pull"]);
    assert.equal(data.sessions.length, f.paketic.sessions.length);
    check("e2e: the app still loads the cleaned account (bootstrap)");

    const stateNow = files();
    r = await run(["--apply"]);
    assert.equal(r.code, 0, r.out);
    const second = Object.fromEntries(Object.keys(f).map((u) => [u, JSON.parse(stateNow[`state_${u}.json`])]));
    for (const u of Object.keys(second)) for (const k of ["exercises", "templates", "sessions"]) assert.deepEqual(JSON.parse(fs.readFileSync(path.join(siteDir, `state_${u}.json`), "utf8"))[k], second[u][k]);
    check("e2e: running it again changes no data");
  } finally {
    server.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

(async () => {
  console.log("cleanup tool — the plan");
  unitTests();
  console.log("cleanup tool — end to end");
  await e2e();
  console.log(`\n${passed} checks passed`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
