/**
 * Logic behind the workout-logging page that is easy to get subtly wrong:
 *  - which of last time's values a row should show (matched by kind, not position);
 *  - when this device's cached draft may be used instead of the server's session.
 *
 *   node tools/test-logging.cjs
 */

const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
let passed = 0;
const check = (name) => {
  passed += 1;
  console.log(`  ok  ${name}`);
};

async function load(file, out) {
  const outfile = path.join(ROOT, ".tmp", out);
  await esbuild.build({ entryPoints: [path.join(ROOT, "src", "lib", file)], bundle: true, format: "esm", platform: "node", outfile, logLevel: "warning" });
  return import(pathToFileURL(outfile).href);
}

const W = (weight, reps) => ({ warmup: false, reps, weight });
const U = (weight, reps) => ({ warmup: true, reps, weight });
const E = (warmup = false) => ({ warmup, reps: null, weight: null });

async function main() {
  const { addDays, calendarGroups, currentStreak, e1rmRecords, e1rmSeries, ghostFor, pickChartExercise, groupSplit, heatLevel, historyGroups, isoOf, todayISO, trainingCalendar } = await load("fitness.ts", "fitness-test.mjs");
  const { filledKey, pickDraft } = await load("draftCache.ts", "draft-test.mjs");

  // ---- ghostFor: last time had 1 warm-up and 3 working sets; today has 2 warm-up rows and 4 working rows
  const last = [U(40, 10), W(100, 5), W(105, 5), W(110, 4)];
  const rows = [E(true), E(true), E(), E(), E(), E()];
  const got = rows.map((_, j) => ghostFor(last, rows, j));
  assert.deepEqual(got[0], U(40, 10), "first warm-up row <- last warm-up");
  assert.equal(got[1], undefined, "an extra warm-up row has nothing to copy, and never borrows a working set");
  assert.deepEqual(got[2], W(100, 5));
  assert.deepEqual(got[3], W(105, 5));
  assert.deepEqual(got[4], W(110, 4));
  assert.deepEqual(got[5], W(110, 4), "extra working rows reuse the last working set");
  check("one-tap values match warm-ups to warm-ups and working sets to working sets");

  assert.equal(ghostFor(undefined, rows, 0), undefined);
  assert.equal(ghostFor([W(100, 5)], [E(true)], 0), undefined, "no warm-up last time: nothing for a warm-up row");
  assert.deepEqual(ghostFor([U(40, 10)], [E(true), E()], 1), undefined, "only warm-ups last time: nothing for a working row");
  assert.deepEqual(ghostFor([{ warmup: false, reps: null, weight: null }, W(90, 6)], [E()], 0), W(90, 6), "empty rows last time are ignored");
  assert.equal(ghostFor(last, rows, 99), undefined, "a row that doesn't exist");
  check("ghost values: missing, empty and out-of-range cases");

  // ---- filledKey: only what the server would hold
  const a = { items: [{ exercise_id: "squat", sets: [U(40, 10), W(100, 5), E()] }, { exercise_id: "bench", sets: [E(), E()] }] };
  const b = { items: [{ exercise_id: "squat", sets: [U(40, 10), W(100, 5)] }] };
  assert.equal(filledKey(a), filledKey(b), "empty rows and unstarted exercises don't count");
  assert.equal(filledKey(null), "[]");
  assert.equal(filledKey({ items: [] }), "[]");
  assert.notEqual(filledKey(b), filledKey({ items: [{ exercise_id: "squat", sets: [U(40, 10), W(100, 6)] }] }), "a changed value counts");
  assert.notEqual(filledKey(b), filledKey({ items: [{ exercise_id: "squat", sets: [W(40, 10), W(100, 5)] }] }), "warm-up vs working counts");
  // Which workout of its wave it was is content too — but only when there is one, so older drafts keep their key.
  const waved = (p) => ({ items: [{ exercise_id: "squat", ...(p === undefined ? {} : { wave_position: p }), sets: [U(40, 10), W(100, 5)] }] });
  assert.equal(filledKey(waved(undefined)), filledKey(b), "no wave number: the same key as before it existed");
  assert.notEqual(filledKey(waved(3)), filledKey(waved(undefined)), "setting the number counts as an edit");
  assert.notEqual(filledKey(waved(3)), filledKey(waved(4)), "changing the number counts as an edit");
  assert.equal(filledKey(waved(3)), filledKey(waved(3)));
  check("the draft fingerprint ignores empty rows and exercises but sees every real change");

  // ---- pickDraft
  const draft = (items) => ({ draft: { template_id: null, notes: null, items }, synced: null });
  const planned = [{ exercise_id: "squat", sets: [E(true), E()] }, { exercise_id: "bench", sets: [E()] }];
  const logged = (n) => [{ exercise_id: "squat", sets: [W(100, 5), ...Array(n - 1).fill(W(100, 5))] }, { exercise_id: "bench", sets: [E()] }];

  assert.deepEqual(pickDraft(null, "[]"), { use: false, unsent: false }, "no cached draft");
  assert.deepEqual(pickDraft(draft(planned), "[]"), { use: true, unsent: false }, "planned exercises, nothing logged: kept");
  const inSync = { ...draft(logged(2)), synced: filledKey({ items: logged(2) }) };
  assert.deepEqual(pickDraft(inSync, filledKey({ items: logged(2) })), { use: true, unsent: false }, "in sync with the server: kept");
  const ahead = { ...draft(logged(3)), synced: filledKey({ items: logged(2) }) };
  assert.deepEqual(pickDraft(ahead, filledKey({ items: logged(2) })), { use: true, unsent: true }, "server still has the old version: unsent edits are kept and sent");
  assert.deepEqual(pickDraft(ahead, filledKey({ items: logged(5) })), { use: false, unsent: false }, "server changed elsewhere: the server wins");
  assert.deepEqual(pickDraft(inSync, "[]"), { use: false, unsent: false }, "session deleted on the server: not brought back");
  assert.deepEqual(pickDraft({ ...draft(logged(1)), synced: "[]" }, "[]"), { use: true, unsent: true }, "never reached the server (offline): kept and sent");
  check("a cached draft is used only when consistent with the server — never resurrecting deletions or overwriting newer data");


  // ---- dates must not shift in any timezone (UTC+1/+2 used to move every date back a day)
  const sess = (date, weight = 100, reps = 10) => ({ date, items: [{ exercise_id: "squat", sets: [{ warmup: false, reps, weight }] }] });
  for (const tz of ["Europe/Zagreb", "UTC", "America/Los_Angeles", "Pacific/Auckland", "Asia/Kolkata", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    process.env.TZ = tz;
    const at = `[${tz}]`;
    assert.equal(isoOf(new Date(2026, 11, 4)), "2026-12-04", `${at} a local date keeps its own day`);
    assert.equal(isoOf(new Date(2026, 11, 4, 23, 59, 59)), "2026-12-04", at);
    assert.equal(addDays("2026-12-04", 1), "2026-12-05", `${at} next day`);
    assert.equal(addDays("2026-12-04", -1), "2026-12-03", `${at} previous day`);
    assert.equal(addDays("2026-03-01", -1), "2026-02-28", `${at} month boundary`);
    assert.equal(addDays("2026-12-31", 1), "2027-01-01", `${at} year boundary`);
    assert.equal(addDays("2026-03-28", 1), "2026-03-29", `${at} across the spring clock change`);
    assert.equal(addDays("2026-03-29", 1), "2026-03-30", at);
    assert.equal(addDays("2026-10-24", 1), "2026-10-25", `${at} across the autumn clock change`);
    assert.equal(addDays("2026-10-25", 1), "2026-10-26", at);
    assert.equal(addDays(addDays("2026-12-04", 100), -100), "2026-12-04", at);
    assert.match(todayISO(), /^\d{4}-\d{2}-\d{2}$/);

    // calendar: columns are weeks, rows Monday..Sunday, the last week is the current one
    const cal = trainingCalendar([sess("2026-12-01")], "2026-12-04"); // Tuesday's session; today is a Friday
    assert.equal(cal.length, 12, at);
    cal.forEach((week, w) =>
      week.forEach((cell, d) => {
        if (cell) assert.equal(new Date(cell.date + "T12:00:00").getDay(), (d + 1) % 7, `${at} row ${d} of week ${w} is a ${["Mon","Tue","Wed","Thu","Fri","Sat","Sun"][d]}`);
      }),
    );
    assert.equal(cal[0][0].date, "2026-09-14", `${at} the first column starts on a Monday, 11 weeks earlier`);
    assert.equal(cal[11][0].date, "2026-11-30", `${at} the current week starts on Monday`);
    assert.equal(cal[11][4].date, "2026-12-04", `${at} today is in the Friday row`);
    assert.equal(cal[11][5], null, `${at} no future days`);
    assert.equal(cal[11][1].volume, 1000, `${at} Tuesday's session sits in the Tuesday row`);
    assert.equal(cal[11][0].volume + cal[11][2].volume, 0, `${at} the days around it are rest days`);
    assert.equal(trainingCalendar([], "2026-12-06")[11][6].date, "2026-12-06", `${at} on a Sunday the week still ends with today`);
    assert.equal(trainingCalendar([], "2026-12-07")[11][0].date, "2026-12-07", `${at} on a Monday it starts a new column`);

    // streak and the muscle-split window count the right days
    const run = [sess("2026-12-01"), sess("2026-12-02"), sess("2026-12-03")];
    assert.equal(currentStreak(run, "2026-12-04"), 3, `${at} streak stands when today isn't logged yet`);
    assert.equal(currentStreak([...run, sess("2026-12-04")], "2026-12-04"), 4, at);
    assert.equal(currentStreak([sess("2026-12-01")], "2026-12-04"), 0, `${at} a gap breaks it`);
    const ex = [{ id: "squat", group: "LEGS" }];
    const wide = [sess("2026-11-04", 10, 1), sess("2026-11-05", 20, 1), sess("2026-12-04", 40, 1)];
    assert.equal(groupSplit(wide, ex, 30, "2026-12-04").LEGS, 60, `${at} a 30-day window is exactly 30 days (Nov 5 – Dec 4)`);
  }
  delete process.env.TZ;
  check("dates, the Monday-first calendar, streaks and day navigation are right in every timezone");

  // ---- calendar days are tagged with what was trained (Push / Pull / Legs), in a fixed order
  {
    const ex = [
      { id: "bench", group: "PUSH" },
      { id: "row", group: "PULL" },
      { id: "squat", group: "LEGS" },
    ];
    const item = (exercise_id, ...sets) => ({ exercise_id, sets });
    const day = (date, ...items) => ({ date, items });
    const sessions = [
      day("2026-12-01", item("bench", W(60, 8))), // push only
      day("2026-12-02", item("squat", W(100, 5)), item("row", W(50, 8))), // legs + pull, logged legs first
      day("2026-12-03", item("squat", W(100, 5)), item("bench", W(60, 8)), item("row", W(50, 8))), // all three
      day("2026-12-04", item("mystery", W(10, 10))), // an exercise that no longer exists
      day("2026-11-30", item("squat", U(40, 10)), item("bench", W(60, 8))), // legs only warmed up: doesn't count as legs
    ];
    const week = trainingCalendar(sessions, "2026-12-06", ex)[11]; // Mon 30 Nov .. Sun 6 Dec
    const groups = week.map((d) => (d ? d.groups : null));
    assert.deepEqual(groups[0], ["PUSH"], "a warm-up alone doesn't add a group");
    assert.deepEqual(groups[1], ["PUSH"], "push day");
    assert.deepEqual(groups[2], ["PULL", "LEGS"], "two kinds in one day, always in Push, Pull, Legs order");
    assert.deepEqual(groups[3], ["PUSH", "PULL", "LEGS"], "all three kinds");
    assert.deepEqual(groups[4], [], "an unknown exercise adds no group");
    assert.ok(week[4].volume > 0, "...but the day still counts as a training day");
    assert.deepEqual(groups[5], [], "a rest day has none");
    assert.equal(week[5].volume, 0);
    assert.deepEqual(trainingCalendar(sessions, "2026-12-06")[11][1].groups, [], "without the exercise list there are no groups, only volume");
    check("calendar days say whether they were push, pull and/or legs");
    // ---- majority rule: the group with the most exercises wins; ties show every tied group
    const groupOf = new Map([
      ["b1", "PUSH"], ["b2", "PUSH"], ["b3", "PUSH"], ["b4", "PUSH"], ["b5", "PUSH"], ["b6", "PUSH"],
      ["r1", "PULL"], ["r2", "PULL"], ["r3", "PULL"], ["r4", "PULL"], ["r5", "PULL"],
      ["s1", "LEGS"], ["s2", "LEGS"],
    ]);
    const mk = (...ids) => ({ date: "2026-12-01", items: ids.map((id) => ({ exercise_id: id, sets: [W(50, 8)] })) });
    const cal = (...ids) => calendarGroups(mk(...ids), groupOf);
    const hist = (...ids) => historyGroups(mk(...ids), groupOf);
    assert.deepEqual(cal("b1", "b2", "b3", "b4", "b5", "b6", "r1", "r2"), ["PUSH"], "6 push + 2 pull = a push day");
    assert.deepEqual(cal("r1", "r2", "r3", "r4", "r5", "s1", "b1"), ["PULL"], "5 pull + 1 legs + 1 push = a pull day");
    assert.deepEqual(cal("s1", "s2", "b1"), ["LEGS"], "2 legs + 1 push = a legs day");
    assert.deepEqual(cal("b1", "b2", "r1", "r2", "s1"), ["PUSH", "PULL"], "2 push + 2 pull + 1 legs: push and pull tie");
    assert.deepEqual(cal("b1", "r1", "s1"), ["PUSH", "PULL", "LEGS"], "1/1/1: all three tie");
    assert.deepEqual(cal("r1", "r2", "s1", "s2", "b1"), ["PULL", "LEGS"], "2 pull + 2 legs + 1 push: pull and legs tie, in Push/Pull/Legs order");
    assert.deepEqual(cal("b1"), ["PUSH"]);
    assert.deepEqual(cal(), [], "an empty day has no group");
    assert.deepEqual(cal("unknown-exercise"), [], "unknown exercises count for nothing");
    // History: the same, but any leg exercise at all adds the Legs label
    assert.deepEqual(hist("b1", "b2", "b3", "b4", "b5", "b6", "r1", "r2"), ["PUSH"], "no legs: same as the calendar");
    assert.deepEqual(hist("b1", "b2", "b3", "b4", "b5", "b6", "r1", "r2", "s1"), ["PUSH", "LEGS"], "6 push + 2 pull + 1 legs: push day, and legs is still shown");
    assert.deepEqual(hist("r1", "r2", "r3", "r4", "r5", "s1", "b1"), ["PULL", "LEGS"], "5 pull + 1 legs + 1 push: pull + legs");
    assert.deepEqual(hist("b1", "b2", "r1", "r2", "s1"), ["PUSH", "PULL", "LEGS"], "a tie plus a legs exercise: all three");
    assert.deepEqual(hist("s1", "s2", "b1"), ["LEGS"], "legs already the majority: shown once");
    assert.deepEqual(hist("b1", "r1", "s1"), ["PUSH", "PULL", "LEGS"]);
    assert.deepEqual(hist("s1"), ["LEGS"], "one leg exercise on its own is a legs day");
    // a warm-up alone doesn't make an exercise count
    const warm = { date: "2026-12-01", items: [{ exercise_id: "b1", sets: [W(50, 8)] }, { exercise_id: "s1", sets: [U(40, 10)] }] };
    assert.deepEqual(historyGroups(warm, groupOf), ["PUSH"], "a leg warm-up with no working set is not a legs day");
    check("a day is coloured by the majority group (ties share it); History also always shows Legs when legs were trained");


    // heavier days are drawn brighter, in four steps
    assert.deepEqual([0, 1, 2499, 2500, 4999, 5000, 7499, 7500, 20000].map(heatLevel), [0.3, 0.3, 0.3, 0.5, 0.5, 0.7, 0.7, 0.95, 0.95]);
    for (let v = 0; v < 20000; v += 250) assert.ok(heatLevel(v + 250) >= heatLevel(v), "never dimmer for a heavier day");
    check("calendar brightness grows with the day's volume (0.3 / 0.5 / 0.7 / 0.95)");
  }

  // The dashboard's estimated-1RM trend shows new highs only.
  {
    const ex = { id: "bench", name: "Bench", formula: "epley" };
    const day = (date, reps, weight) => ({ date, template_id: null, notes: null, items: [{ exercise_id: "bench", sets: [{ warmup: true, reps: 10, weight: 40 }, { warmup: false, reps, weight }] }] });
    const sessions = [
      day("2026-12-01", 5, 100), // 116.7 — the first one always counts
      day("2026-12-03", 5, 100), // the same again: not a new high
      day("2026-12-05", 5, 95), // lower
      day("2026-12-08", 6, 100), // 120
      day("2026-12-10", 3, 110), // 121
      day("2026-12-12", 6, 100), // 120 again: lower than the best so far
      day("2026-12-15", 5, 105), // 122.5
      { date: "2026-12-17", template_id: null, notes: null, items: [{ exercise_id: "bench", sets: [{ warmup: true, reps: 10, weight: 60 }] }] }, // warm-up only: no point at all
    ].reverse(); // the order of the list doesn't matter
    const all = e1rmSeries(sessions, ex);
    assert.equal(all.length, 7);
    const highs = e1rmRecords(all);
    assert.deepEqual(highs.map((p) => p.date), ["2026-12-01", "2026-12-08", "2026-12-10", "2026-12-15"]);
    for (let i = 1; i < highs.length; i++) assert.ok(highs[i].e1rm > highs[i - 1].e1rm, "every point is higher than the one before");
    assert.equal(all.length, 7, "the full series isn't changed");
    assert.deepEqual(e1rmRecords([]), []);
    assert.deepEqual(e1rmRecords([{ e1rm: 100 }, { e1rm: 100 + 1e-12 }, { e1rm: 99 }]), [{ e1rm: 100 }]);
    check("the e1RM trend keeps only the sessions that beat every earlier estimate");
  }

  // The dashboard's e1RM chart: your pick, else Bench, else the most logged exercise.
  {
    const exs = [{ id: "tri", name: "Tricep pushdowns" }, { id: "bench", name: "Bench" }, { id: "squat", name: "Squat" }];
    const logged = (id, n) => Array.from({ length: n }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, "0")}`, template_id: null, notes: null, items: [{ exercise_id: id, sets: [] }] }));
    const sessions = [...logged("tri", 5), ...logged("bench", 2)].map((s, i) => ({ ...s, date: `2026-11-${String(i + 1).padStart(2, "0")}` }));
    assert.equal(pickChartExercise(exs, sessions, null).id, "bench", "Bench even when another exercise has more sessions");
    assert.equal(pickChartExercise(exs, sessions, "squat").id, "squat", "a picked exercise wins");
    assert.equal(pickChartExercise(exs, sessions, "deleted").id, "bench", "a pick that no longer exists falls back");
    const noBench = exs.filter((e) => e.id !== "bench");
    assert.equal(pickChartExercise(noBench, sessions, null).id, "tri", "without Bench: the most logged");
    assert.equal(pickChartExercise([{ id: "x1", name: "bench press" }, ...noBench], sessions, null).id, "x1", "a Bench by name counts too");
    assert.equal(pickChartExercise([], sessions, null), null);
    check("the dashboard e1RM chart shows your pick, else Bench, else the most logged exercise");
  }

  console.log(`\n${passed} checks passed.`);
}

main().catch((e) => {
  console.error("\nFAILED:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
