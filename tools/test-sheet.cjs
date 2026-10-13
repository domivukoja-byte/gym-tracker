/**
 * Unit tests for worker/sheet.ts against the REAL Gym.xlsx (dumped as a
 * Graph-like usedRange fixture). Run:
 *   python tools/dump_sheet_fixture.py
 *   npx esbuild worker/sheet.ts --bundle --format=cjs --platform=node --outfile=.tmp/sheet.cjs
 *   node tools/test-sheet.cjs
 */
const assert = require("assert");
const fs = require("fs");
const {
  parseSheet,
  hashSession,
  cellToDate,
  isoToSerial,
  serialToIso,
  colLetter,
  mapSetsToBlock,
  planSync,
} = require("../.tmp/sheet.cjs");

const fixture = JSON.parse(fs.readFileSync(".tmp/sheet-fixture.json", "utf8"));
const seed = JSON.parse(fs.readFileSync("data/seed.json", "utf8"));

const parsed = parseSheet(fixture.values);

// 1. Session dates, items and sets must match the original extraction exactly.
assert.deepStrictEqual(
  [...parsed.sessionsByDate.keys()].sort(),
  seed.sessions.map((s) => s.date).sort(),
  "session dates",
);

const nameById = new Map(seed.exercises.map((e) => [e.id, e.name]));
for (const sess of seed.sessions) {
  const got = parsed.sessionsByDate.get(sess.date);
  assert.ok(got, `missing session ${sess.date}`);
  const want = sess.items.map((it) => ({
    name: nameById.get(it.exercise_id),
    sets: it.sets.map((s) => ({ warmup: s.warmup, reps: s.reps, weight: s.weight })),
  }));
  assert.deepStrictEqual(got.map((i) => i.name), want.map((i) => i.name), `items ${sess.date}`);
  for (let i = 0; i < got.length; i++)
    assert.deepStrictEqual(got[i].sets, want[i].sets, `sets ${sess.date} / ${want[i].name}`);
  assert.strictEqual(hashSession(got), hashSession(want), `hash ${sess.date}`);
}

// 2. Exercise metadata: names, groups, warm-up/working slot counts.
assert.strictEqual(parsed.exercises.length, seed.exercises.length, "exercise count");
for (const e of seed.exercises) {
  const ex = parsed.exercises.find((x) => x.name === e.name);
  assert.ok(ex, `exercise ${e.name}`);
  assert.strictEqual(ex.group, e.group, `group ${e.name}`);
  assert.strictEqual(ex.slots.filter((s) => s.warmup).length, e.warmup_slots, `warmup slots ${e.name}`);
  assert.strictEqual(ex.slots.filter((s) => !s.warmup).length, e.working_sets, `working slots ${e.name}`);
}

// 3. Date + column helpers.
assert.strictEqual(serialToIso(isoToSerial("2026-10-09")), "2026-10-09");
assert.strictEqual(cellToDate(isoToSerial("2026-09-27")), "2026-09-27");
assert.strictEqual(cellToDate("9.10.2026"), "2026-10-09");
assert.strictEqual(cellToDate("10/9/2026"), "2026-10-09");
assert.strictEqual(cellToDate("2026-10-9"), "2026-10-09");
assert.strictEqual(cellToDate(""), null);
assert.strictEqual(cellToDate(null), null);
assert.strictEqual(colLetter(0), "A");
assert.strictEqual(colLetter(26), "AA");

// 4. Push planning: Bench has 2 warm-up + 4 working slots (cols C..N = 12 cells).
const benchEx = parsed.exercises.find((e) => e.name === "Bench");
const seven = [
  { warmup: true, reps: 10, weight: 60 },
  { warmup: true, reps: 5, weight: 70 },
  { warmup: false, reps: 5, weight: 85 },
  { warmup: false, reps: 5, weight: 85 },
  { warmup: false, reps: 4, weight: 85 },
  { warmup: false, reps: 5, weight: 80 },
  { warmup: false, reps: 3, weight: 90 }, // 5th working set doesn't fit
];
const plan = mapSetsToBlock(benchEx.slots, seven);
assert.strictEqual(plan.values.length, 12, "block width");
assert.deepStrictEqual(plan.values.slice(0, 4), [10, 60, 5, 70], "warmups in warm slots");
assert.deepStrictEqual(plan.values.slice(4, 8), [5, 85, 5, 85], "working sets 1-2");
assert.deepStrictEqual(plan.values.slice(8, 12), [4, 85, 5, 80], "working sets 3-4");
assert.strictEqual(plan.overflow.length, 1, "one overflow set");
assert.strictEqual(plan.overflow[0].reps, 3);
assert.strictEqual(plan.overflow[0].weight, 90);
assert.strictEqual(plan.overflow[0].warmup, false);

// Unknown exercise (no block) → everything overflows, warmups first.
const none = mapSetsToBlock([], seven.slice(0, 2));
assert.strictEqual(none.values.length, 0);
assert.deepStrictEqual(none.overflow, [seven[0], seven[1]]);

// Clearing a row: every slot cell becomes "" (never null — null would skip).
const clear = mapSetsToBlock(benchEx.slots, []);
assert.deepStrictEqual(clear.values, new Array(12).fill(""));

// Hash is order- and case-insensitive across exercises, but detects set changes.
const benchItem = { name: "Bench", sets: [{ warmup: false, reps: 5, weight: 80 }] };
const dipsItem = { name: "Dips", sets: [{ warmup: false, reps: 6, weight: 90 }] };
assert.strictEqual(
  hashSession([dipsItem, { ...benchItem, name: " bench " }]),
  hashSession([benchItem, dipsItem]),
  "hash ignores item order/case",
);
assert.strictEqual(hashSession([benchItem]), hashSession([benchItem]), "hash stable");
assert.notStrictEqual(
  hashSession([benchItem]),
  hashSession([{ name: "Bench", sets: [{ warmup: false, reps: 6, weight: 80 }] }]),
  "hash detects set changes",
);
assert.strictEqual(
  hashSession([{ name: "Bench", sets: [] }]),
  "",
  "empty-set items are dropped from the hash",
);

// 5. planSync — direction/conflict decisions per date.
const S = (date, items) => [date, items];
const item = (name, sets) => ({ name, group: "PUSH", sets });
const bench = (reps, weight) => [{ warmup: false, reps, weight }];
const mk = (pairs) => new Map(pairs);

const sheet1 = mk([
  S("2026-10-01", [item("Bench", bench(5, 80))]),
  S("2026-10-02", [item("Bench", bench(5, 80))]),
  S("2026-10-03", [item("Bench", bench(6, 82))]), // sheet edited → pull
  S("2026-10-04", [item("Bench", bench(5, 82))]), // edited in both → conflict (app wins)
  // 2026-10-05 row deleted in the sheet → pull removes it from the app
  S("2026-10-06", [item("Bench", bench(5, 80))]), // deleted in the app → push clears the sheet
]);
const app1 = mk([
  S("2026-10-01", [item("Bench", bench(5, 80))]),
  S("2026-10-02", [item("Bench", bench(6, 82))]), // app-only change → push
  S("2026-10-03", [item("Bench", bench(5, 80))]),
  S("2026-10-04", [item("Bench", bench(8, 90))]), // both changed → conflict (app wins)
  S("2026-10-05", [item("Bench", bench(5, 80))]),
]);
const old = hashSession([item("Bench", bench(5, 80))]);
const last1 = {
  "2026-10-01": old,
  "2026-10-02": old,
  "2026-10-03": old,
  "2026-10-04": old,
  "2026-10-05": old,
  "2026-10-06": old,
};
const plan1 = planSync(sheet1, app1, last1);
const byDate = Object.fromEntries(plan1.map((p) => [p.date, p]));
assert.strictEqual(byDate["2026-10-01"].action, "noop");
assert.strictEqual(byDate["2026-10-02"].action, "push");
assert.strictEqual(byDate["2026-10-02"].conflict, false);
assert.strictEqual(byDate["2026-10-03"].action, "pull");
assert.strictEqual(byDate["2026-10-04"].action, "push");
assert.strictEqual(byDate["2026-10-04"].conflict, true);
assert.strictEqual(byDate["2026-10-05"].action, "pull");
assert.strictEqual(byDate["2026-10-06"].action, "push");
assert.strictEqual(byDate["2026-10-06"].conflict, false);

// First sync (no baseline): identical sides no-op; app-only data pushes; sheet-only pulls;
// differing data conflicts with app winning.
const first = planSync(
  mk([
    S("2026-09-01", [item("Bench", bench(5, 80))]),
    S("2026-09-02", [item("Bench", bench(5, 80))]),
    S("2026-09-03", [item("Bench", bench(5, 80))]),
  ]),
  mk([
    S("2026-09-01", [item("Bench", bench(5, 80))]),
    S("2026-09-02", [item("Bench", bench(3, 100))]),
    S("2026-09-04", [item("Dips", bench(8, 20))]),
  ]),
  {},
);
const fd = Object.fromEntries(first.map((p) => [p.date, p]));
assert.strictEqual(fd["2026-09-01"].action, "noop");
assert.strictEqual(fd["2026-09-02"].action, "push");
assert.strictEqual(fd["2026-09-02"].conflict, true);
assert.strictEqual(fd["2026-09-03"].action, "pull");
assert.strictEqual(fd["2026-09-04"].action, "push");
assert.strictEqual(fd["2026-09-04"].conflict, false);

// Both sides deleted a previously synced date → no-op (baseline cleared, not a pull).
const bothGone = planSync(mk([]), mk([]), { "2026-08-01": "bench:s5x80" });
assert.strictEqual(bothGone.length, 1);
assert.strictEqual(bothGone[0].action, "noop");

// Both changed identically → no-op.
const sameChange = planSync(
  mk([S("2026-10-09", [item("Bench", bench(5, 85))])]),
  mk([S("2026-10-09", [item("bench", bench(5, 85))])]),
  { "2026-10-09": hashSession([item("Bench", bench(5, 80))]) },
);
assert.strictEqual(sameChange[0].action, "noop");

console.log("ALL SHEET CORE TESTS PASSED");
