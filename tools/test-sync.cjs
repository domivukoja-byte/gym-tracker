/**
 * End-to-end two-way sync test against the REAL Gym.xlsx fixture.
 *
 *   D1                        -> node:sqlite :memory: (real SQL from worker/db.ts)
 *   graph.microsoft.com       -> stub fetch that mutates an in-memory grid
 *   login.microsoftonline.com -> stub token endpoint (PKCE flow still runs for real)
 *
 * Scenarios: connect (PKCE) -> first-sync baseline (no writes) -> app push ->
 * sheet pull -> conflict (app wins) -> new rows (append + mid-insert) ->
 * new app exercise (column extension) -> new sheet exercise (auto-create) ->
 * delete in app -> delete in sheet -> idempotency.
 *
 * Run:
 *   python tools/dump_sheet_fixture.py
 *   npx esbuild tools/sync-test-entry.ts --bundle --format=cjs --platform=node --outfile=.tmp/sync-test.cjs
 *   node tools/test-sync.cjs
 */
const assert = require("assert");
const fs = require("fs");
const { DatabaseSync } = require("node:sqlite");

const S = require("../.tmp/sync-test.cjs");

const SUB = "test-user";
const SHARE = "https://ferhr-my.sharepoint.com/:x:/g/personal/test/IQB4EuO0zYMBTJT8lOjJpsFfATsoFKxLkeyl1nnUlnTfXzI?e=1";
const env = {
  ONEDRIVE_CLIENT_ID: "00000000-0000-0000-0000-000000000000",
  ONEDRIVE_TENANT: "ferhr.onmicrosoft.com",
  APP_ORIGIN: "https://app.example",
};

const fixture = JSON.parse(fs.readFileSync(".tmp/sheet-fixture.json", "utf8"));
const seed = JSON.parse(fs.readFileSync("data/seed.json", "utf8"));

/* ---------------- fake D1 over node:sqlite ---------------- */

class Stmt {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }
  bind(...v) {
    this.params = v;
    return this;
  }
  async first() {
    return this.db.prepare(this.sql).get(...this.params) ?? null;
  }
  async all() {
    return { results: this.db.prepare(this.sql).all(...this.params) };
  }
  async run() {
    this.db.prepare(this.sql).run(...this.params);
    return { success: true };
  }
}

class FakeD1 {
  constructor(db) {
    this.db = db;
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  async batch(stmts) {
    const results = [];
    for (const s of stmts) results.push(await s.run());
    return { results };
  }
  async exec(sql) {
    this.db.exec(sql);
  }
}

/* ---------------- in-memory sheet grid + Graph stub ---------------- */

const state = {
  grid: structuredClone(fixture.values),
  patches: [],
  inserts: [],
};

function colToIdx(s) {
  let n = 0;
  for (const ch of s) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
function parseAddr(a) {
  const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(a);
  if (!m) throw new Error(`bad address: ${a}`);
  const c0 = colToIdx(m[1]);
  const r0 = Number(m[2]) - 1;
  return { c0, r0, c1: m[3] ? colToIdx(m[3]) : c0, r1: m[4] ? Number(m[4]) - 1 : r0 };
}
function ensureCell(grid, r, c) {
  while (grid.length <= r) grid.push([]);
  const row = grid[r];
  while (row.length <= c) row.push(null);
}
function addrOf(url) {
  const m = /range\(address='([^']+)'\)/.exec(url);
  if (!m) throw new Error(`no range in: ${url}`);
  return m[1];
}

global.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : String(input);
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

  if (url.includes("login.microsoftonline.com"))
    return json({ access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 });
  if (url.includes("/shares/")) return json({ id: "ITEM1", webUrl: "https://ferhr-my.sharepoint.com/item" });
  if (url.includes("/workbook/worksheets?"))
    return json({ value: [{ name: "1RM calc" }, { name: "Workouts" }] });
  if (url.includes("/usedRange(")) return json({ address: "Workouts!A1", values: structuredClone(state.grid) });
  if (url.includes("/insert")) {
    const { r0 } = parseAddr(addrOf(url));
    assert.strictEqual(JSON.parse(init.body).shift, "Down");
    state.grid.splice(r0, 0, []);
    state.inserts.push(addrOf(url));
    return json({});
  }
  if (init?.method === "PATCH" && url.includes("/range(")) {
    const addr = addrOf(url);
    const { c0, r0 } = parseAddr(addr);
    JSON.parse(init.body).values.forEach((rowVals, i) =>
      rowVals.forEach((v, j) => {
        ensureCell(state.grid, r0 + i, c0 + j);
        state.grid[r0 + i][c0 + j] = v;
      }),
    );
    state.patches.push(addr);
    return json({});
  }
  throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
};

/* ---------------- helpers ---------------- */

async function appHashes() {
  const rows = (
    await d1
      .prepare(
        `SELECT si.date AS date, e.name AS name, st.position AS pos, st.warmup AS warmup, st.reps AS reps, st.weight AS weight
         FROM session_items si
         JOIN exercises e ON e.user_sub = si.user_sub AND e.id = si.exercise_id
         JOIN sets st ON st.user_sub = si.user_sub AND st.date = si.date AND st.exercise_id = si.exercise_id
         WHERE si.user_sub = ?
         ORDER BY si.date, si.position, st.position`,
      )
      .bind(SUB)
      .all()
  ).results;
  const map = new Map();
  for (const r of rows) {
    const items = map.get(r.date) ?? [];
    let it = items.find((x) => x.name === r.name);
    if (!it) {
      it = { name: r.name, sets: [] };
      items.push(it);
      map.set(r.date, items);
    }
    it.sets.push({ warmup: !!r.warmup, reps: r.reps, weight: r.weight });
  }
  return map;
}

function sheetHashes() {
  const parsed = S.parseSheet(state.grid);
  return new Map([...parsed.sessionsByDate].map(([d, items]) => [d, S.hashSession(items)]));
}

async function assertConverged(label) {
  const a = await appHashes();
  const s = new Map([...sheetHashes()].map(([d, h]) => [d, h]));
  const dates = new Set([...a.keys(), ...s.keys(), ...Object.keys(await hashesRow())]);
  for (const d of dates) {
    const ah = S.hashSession(a.get(d) ?? []);
    const sh = s.get(d) ?? "";
    assert.strictEqual(sh, ah, `${label}: sheet/app diverge on ${d}\n  sheet: ${sh}\n  app:   ${ah}`);
  }
}

async function hashesRow() {
  const r = await d1.prepare("SELECT hashes FROM onedrive WHERE user_sub = ?").bind(SUB).first();
  return r ? JSON.parse(r.hashes) : {};
}

async function insertAppSession(date, exerciseId, sets) {
  await d1
    .prepare("INSERT OR REPLACE INTO sessions (user_sub, date, template_id, notes) VALUES (?,?,NULL,NULL)")
    .bind(SUB, date)
    .run();
  await d1
    .prepare("INSERT OR REPLACE INTO session_items (user_sub, date, exercise_id, position) VALUES (?,?,?,0)")
    .bind(SUB, date, exerciseId)
    .run();
  for (let i = 0; i < sets.length; i++) {
    const s = sets[i];
    await d1
      .prepare(
        "INSERT INTO sets (user_sub, date, exercise_id, position, warmup, reps, weight) VALUES (?,?,?,?,?,?,?)",
      )
      .bind(SUB, date, exerciseId, i, s.warmup ? 1 : 0, s.reps, s.weight)
      .run();
  }
}

async function setReps(date, exerciseId, delta) {
  await d1
    .prepare("UPDATE sets SET reps = reps + ? WHERE user_sub = ? AND date = ? AND exercise_id = ? AND position = 0")
    .bind(delta, SUB, date, exerciseId)
    .run();
  const r = await d1
    .prepare("SELECT reps FROM sets WHERE user_sub = ? AND date = ? AND exercise_id = ? AND position = 0")
    .bind(SUB, date, exerciseId)
    .first();
  return r.reps;
}

function blockOf(name) {
  const parsed = S.parseSheet(state.grid);
  const ex = parsed.exercises.find((e) => e.name === name);
  assert.ok(ex, `no block for ${name}`);
  return { parsed, ex };
}
const gridNum = (r, c) => {
  const v = state.grid[r]?.[c];
  return typeof v === "number" ? v : Number(v);
};

/* ---------------- scenarios ---------------- */

const d1 = new FakeD1(new DatabaseSync(":memory:"));

(async () => {
  await S.migrate(d1);
  await S.seedIfEmpty(d1, SUB);

  // --- S0: connect (real PKCE plumbing, stubbed Microsoft) ---
  const { url } = await S.startConnect(d1, SUB, env, SHARE);
  const u = new URL(url);
  assert.strictEqual(u.searchParams.get("code_challenge_method"), "S256");
  assert.ok(u.searchParams.get("code_challenge"));
  assert.strictEqual(u.searchParams.get("redirect_uri"), `${env.APP_ORIGIN}/api/onedrive/callback`);
  assert.match(u.searchParams.get("scope"), /Files\.ReadWrite/);
  assert.match(u.searchParams.get("scope"), /offline_access/);
  const pending = JSON.parse(
    (await d1.prepare("SELECT pending FROM onedrive WHERE user_sub = ?").bind(SUB).first()).pending,
  );
  await S.finishConnect(d1, SUB, env, new URLSearchParams({ code: "authcode", state: pending.state }));
  const st = await S.getStatus(d1, SUB, env);
  assert.deepStrictEqual(
    { configured: st.configured, connected: st.connected, shareUrl: st.shareUrl },
    { configured: true, connected: true, shareUrl: SHARE },
  );
  assert.strictEqual(
    (await d1.prepare("SELECT drive_item_id FROM onedrive WHERE user_sub = ?").bind(SUB).first()).drive_item_id,
    "ITEM1",
  );

  // --- S1: first sync = pure baseline, zero sheet writes ---
  state.patches.length = 0;
  state.inserts.length = 0;
  const r1 = await S.runSync(env, d1, SUB);
  assert.strictEqual(r1.connected, true);
  assert.deepStrictEqual({ pulled: r1.pulled, pushed: r1.pushed, conflicts: r1.conflicts, created: r1.created, extended: r1.extended },
    { pulled: [], pushed: [], conflicts: [], created: [], extended: [] });
  const expectedDates = S.parseSheet(state.grid).sessionsByDate.size;
  assert.strictEqual(r1.unchanged, expectedDates, "every seeded date should be a no-op");
  assert.strictEqual(state.patches.length, 0, "first sync must not write");
  assert.strictEqual(state.inserts.length, 0, "first sync must not insert rows");
  assert.ok((await S.getStatus(d1, SUB, env)).lastSyncAt > 0);
  await assertConverged("S1");

  const s0 = seed.sessions[0];
  const ex0 = s0.items[0].exercise_id;

  // --- S2: app → sheet (edit in app appears in the spreadsheet) ---
  const d2 = s0.date;
  const appReps2 = await setReps(d2, ex0, 5);
  state.patches.length = 0;
  const r2 = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual(r2.pushed, [d2]);
  assert.deepStrictEqual(r2.pulled, []);
  assert.deepStrictEqual(r2.conflicts, []);
  assert.ok(state.patches.length > 0, "push writes cells");
  {
    const { parsed, ex } = blockOf((await d1.prepare("SELECT name FROM exercises WHERE user_sub=? AND id=?").bind(SUB, ex0).first()).name);
    assert.strictEqual(gridNum(parsed.rowByDate.get(d2), ex.slots[0].repsCol), appReps2, "sheet cell carries the new value");
  }
  await assertConverged("S2");

  // --- S3: sheet → app (edit in the spreadsheet appears in the app) ---
  const d3 = seed.sessions[1].date;
  const ex3 = seed.sessions[1].items[0].exercise_id;
  const name3 = (await d1.prepare("SELECT name FROM exercises WHERE user_sub=? AND id=?").bind(SUB, ex3).first()).name;
  const { parsed: p3, ex: b3 } = blockOf(name3);
  const row3 = p3.rowByDate.get(d3);
  assert.ok(row3 !== undefined);
  const sheetReps3 = gridNum(row3, b3.slots[0].repsCol) + 3;
  state.grid[row3][b3.slots[0].repsCol] = sheetReps3;
  const r3 = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual(r3.pulled, [d3]);
  assert.deepStrictEqual(r3.pushed, []);
  assert.strictEqual(
    (await d1.prepare("SELECT reps FROM sets WHERE user_sub=? AND date=? AND exercise_id=? AND position=0").bind(SUB, d3, ex3).first()).reps,
    sheetReps3,
    "D1 carries the sheet's value",
  );
  await assertConverged("S3");

  // --- S4: conflict — both changed → app wins, reported ---
  const d4 = seed.sessions[2].date;
  const ex4 = seed.sessions[2].items[0].exercise_id;
  const name4 = (await d1.prepare("SELECT name FROM exercises WHERE user_sub=? AND id=?").bind(SUB, ex4).first()).name;
  const { parsed: p4, ex: b4 } = blockOf(name4);
  state.grid[p4.rowByDate.get(d4)][b4.slots[0].repsCol] = gridNum(p4.rowByDate.get(d4), b4.slots[0].repsCol) + 1;
  const appReps4 = await setReps(d4, ex4, 7);
  const r4 = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual(r4.conflicts, [d4]);
  assert.deepStrictEqual(r4.pushed, [d4]);
  assert.deepStrictEqual(r4.pulled, []);
  assert.strictEqual(gridNum(p4.rowByDate.get(d4), b4.slots[0].repsCol), appReps4, "app value wins the conflict");
  await assertConverged("S4");

  // --- S5: two brand-new dates → mid-insert (old date) + append (future date) ---
  const firstDate = [...S.parseSheet(state.grid).rowByDate.keys()].sort()[0];
  const firstRow = S.parseSheet(state.grid).rowByDate.get(firstDate);
  const d5a = "2020-01-06"; // older than every row → insert & shift down
  const d5b = "2027-12-01"; // newer than every row → append
  await insertAppSession(d5a, ex0, [{ warmup: false, reps: 6, weight: 92 }]);
  await insertAppSession(d5b, ex0, [{ warmup: false, reps: 5, weight: 105 }]);
  const r5 = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual([...r5.pushed].sort(), [d5a, d5b]);
  const p5 = S.parseSheet(state.grid);
  assert.strictEqual(p5.rowByDate.get(d5a), firstRow, "inserted above the old first row");
  assert.strictEqual(p5.rowByDate.get(firstDate), firstRow + 1, "old rows shifted down by one");
  assert.ok(p5.rowByDate.has(d5b), "appended row exists");
  assert.strictEqual(state.grid[p5.rowByDate.get(d5a)][0], d5a);
  assert.strictEqual(state.grid[p5.rowByDate.get(d5b)][0], d5b);
  await assertConverged("S5");

  // --- S6: new app exercise → column block appended to the sheet ---
  await d1
    .prepare(
      "INSERT INTO exercises (user_sub, id, name, muscle_group, formula, warmup_slots, working_sets, order_index) VALUES (?,?,?,?,?,?,?,?)",
    )
    .bind(SUB, "machine-fly", "Machine Fly", "PUSH", "brzycki", 1, 2, 999)
    .run();
  await insertAppSession(d3, "machine-fly", [
    { warmup: true, reps: 12, weight: 20 },
    { warmup: false, reps: 10, weight: 35 },
    { warmup: false, reps: 9, weight: 37 },
  ]);
  const r6 = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual(r6.extended, ["Machine Fly"]);
  assert.ok(r6.pushed.includes(d3));
  await assertConverged("S6");
  {
    const p6 = S.parseSheet(state.grid);
    const fly = p6.exercises.find((e) => e.name === "Machine Fly");
    assert.ok(fly, "new block parses back from the header rows");
    assert.strictEqual(fly.slots.filter((s) => s.warmup).length, 1);
    assert.strictEqual(fly.slots.filter((s) => !s.warmup).length, 2);
    assert.strictEqual(fly.group, "PUSH");
  }
  state.patches.length = 0;
  const r6b = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual({ pulled: r6b.pulled, pushed: r6b.pushed, conflicts: r6b.conflicts }, { pulled: [], pushed: [], conflicts: [] });
  assert.strictEqual(state.patches.length, 0, "idempotent after column extension");
  await assertConverged("S6b");

  // --- S7: new sheet exercise → auto-created in the app ---
  const p7 = S.parseSheet(state.grid);
  let start = 2;
  for (const e of p7.exercises) for (const s of e.slots) start = Math.max(start, s.weightCol + 2);
  const w = (r, cells) => cells.forEach(([c, v]) => { ensureCell(state.grid, r, c); state.grid[r][c] = v; });
  w(0, [[start, "PULL"], [start + 1, ""], [start + 2, ""], [start + 3, ""]]);
  w(1, [[start, "Face Pull"], [start + 1, ""], [start + 2, ""], [start + 3, ""]]);
  w(2, [[start, "Warm up"], [start + 1, ""], [start + 2, "Set 1"], [start + 3, ""]]);
  const d7 = seed.sessions[3].date;
  const row7 = p7.rowByDate.get(d7);
  w(row7, [[start, 10], [start + 1, 25], [start + 2, 15], [start + 3, 40]]);
  const r7 = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual(r7.created, ["Face Pull"]);
  assert.deepStrictEqual(r7.pulled, [d7]);
  await assertConverged("S7");
  const face = await d1
    .prepare("SELECT id, warmup_slots, working_sets FROM exercises WHERE user_sub = ? AND name = ?")
    .bind(SUB, "Face Pull")
    .first();
  assert.ok(face, "exercise created in app");
  assert.strictEqual(face.warmup_slots, 1);
  assert.strictEqual(face.working_sets, 1);
  state.patches.length = 0;
  const r7b = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual({ pulled: r7b.pulled, pushed: r7b.pushed, conflicts: r7b.conflicts }, { pulled: [], pushed: [], conflicts: [] });
  assert.strictEqual(state.patches.length, 0, "idempotent after sheet exercise creation");
  await assertConverged("S7b");

  // --- S8: session deleted in the app → sheet cells cleared, date kept ---
  const d8 = seed.sessions[4].date;
  await d1.prepare("DELETE FROM sets WHERE user_sub = ? AND date = ?").bind(SUB, d8).run();
  await d1.prepare("DELETE FROM session_items WHERE user_sub = ? AND date = ?").bind(SUB, d8).run();
  await d1.prepare("DELETE FROM sessions WHERE user_sub = ? AND date = ?").bind(SUB, d8).run();
  const r8 = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual(r8.pushed, [d8]);
  await assertConverged("S8");
  {
    const p8 = S.parseSheet(state.grid);
    assert.ok(!p8.sessionsByDate.has(d8), "sheet row data cleared");
    assert.strictEqual(p8.rowByDate.get(d8) !== undefined, true, "date row still present");
  }

  // --- S9: row cleared in the sheet → session removed from the app ---
  const d9 = seed.sessions[5].date;
  const p9 = S.parseSheet(state.grid);
  const row9 = p9.rowByDate.get(d9);
  for (let c = 1; c < state.grid[row9].length; c++) state.grid[row9][c] = "";
  const r9 = await S.runSync(env, d1, SUB);
  assert.deepStrictEqual(r9.pulled, [d9]);
  await assertConverged("S9");
  assert.strictEqual(
    await d1.prepare("SELECT 1 AS x FROM sessions WHERE user_sub = ? AND date = ?").bind(SUB, d9).first(),
    null,
    "app session removed",
  );

  // --- S10: steady state — repeat syncs do nothing at all ---
  for (let i = 0; i < 2; i++) {
    state.patches.length = 0;
    state.inserts.length = 0;
    const rf = await S.runSync(env, d1, SUB);
    assert.deepStrictEqual({ pulled: rf.pulled, pushed: rf.pushed, conflicts: rf.conflicts, created: rf.created, extended: rf.extended },
      { pulled: [], pushed: [], conflicts: [], created: [], extended: [] });
    assert.strictEqual(rf.unchanged, S.parseSheet(state.grid).sessionsByDate.size, "all dates checked");
    assert.strictEqual(state.patches.length, 0, "steady state writes nothing");
    assert.strictEqual(state.inserts.length, 0, "steady state inserts nothing");
  }

  console.log("ALL SYNC ROUND-TRIP TESTS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
