/**
 * Tests for the progressive-overload waves (`src/lib/overload.ts`).
 *
 *   node tools/test-overload.cjs
 *
 * The app no longer guesses which workout of a wave it is: the number is picked while logging and
 * saved with the workout. These tests pin down what each number turns into — above all that the
 * plan reproduces the hand-made tables row for row — and that nothing but the wave's own
 * workout 1 (and, for the deload, the last deload) is ever looked at.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".tmp", "overload.cjs");

let passed = 0;
const check = (name) => {
  passed += 1;
  console.log(`  ok  ${name}`);
};

const exercise = (over = {}) => ({
  id: "bench",
  name: "Bench",
  group: "PUSH",
  formula: "exponential055",
  warmup_slots: 1,
  working_sets: 4,
  order_index: 0,
  weight_step: 2.5,
  overload: true,
  ...over,
});

/** A logged workout: `sets` are `[reps, weight]` pairs of working sets; `position` is its number in the wave. */
const session = (date, position, sets, exerciseId = "bench") => ({
  date,
  template_id: null,
  notes: null,
  items: [
    {
      exercise_id: exerciseId,
      ...(position === undefined ? {} : { wave_position: position }),
      sets: [{ warmup: true, reps: 10, weight: 60 }, ...sets.map(([reps, weight]) => ({ warmup: false, reps, weight }))],
    },
  ],
});

/** The plan's sets as `reps×kg` strings, the way the tables write them. */
const rows = (plan) => plan.sets.map((s) => `${s.reps}×${s.weight}`);

// Wave 1 of the hand-made table: the first workout, and what the other five rows are.
const WAVE1_FIRST = [[7, 82.5], [6, 82.5], [6, 80], [6, 80]];
const WAVE1 = {
  2: ["7×82.5", "7×82.5", "6×80", "6×80"],
  3: ["8×82.5", "7×82.5", "7×80", "6×80"],
  4: ["8×82.5", "8×82.5", "7×80", "7×80"],
  5: ["8×82.5", "8×82.5", "8×80", "7×80"],
  6: ["10×70", "10×70", "8×70", "8×70"],
};

async function main() {
  fs.mkdirSync(path.join(ROOT, ".tmp"), { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "lib", "overload.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    outfile: OUT,
    logLevel: "warning",
  });
  const O = require(OUT);
  const bench = exercise();
  const anchor = session("2026-11-01", 1, WAVE1_FIRST);
  const plan = (sessions, date, position, ex = bench) => O.overloadPlan(ex, sessions, date, position);

  /* 1. The tables. */
  for (const position of [2, 3, 4, 5, 6]) {
    const p = plan([anchor], "2026-11-04", position);
    assert.deepEqual(rows(p), WAVE1[position], `wave 1, workout ${position}`);
  }
  check("workouts 2-6 reproduce the wave-1 table row for row (from its workout 1 alone)");

  const opener = plan([anchor], "2026-11-20", 1);
  assert.deepEqual(rows(opener), ["7×85", "6×85", "6×82.5", "6×82.5"]);
  assert.equal(opener.kind, "opener");
  check("workout 1 of the next wave is the last workout 1 one step heavier — the wave-2 table's first row");

  const wave2 = [anchor, session("2026-11-20", 1, [[7, 85], [6, 85], [6, 82.5], [6, 82.5]]), session("2026-12-01", 6, [[10, 70], [10, 70], [8, 70], [8, 70]])];
  assert.deepEqual(rows(plan(wave2.slice(0, 2), "2026-11-23", 3)), ["8×85", "7×85", "7×82.5", "6×82.5"]);
  check("the next wave is built from its own workout 1, at its own weights");

  /* 2. Only the wave's workout 1 matters. */
  {
    const noise = [
      session("2026-11-02", 2, [[9, 90], [9, 90], [9, 90], [9, 90]]), // a marked later workout, heavier: ignored
      session("2026-11-03", undefined, [[3, 120]]), // an unmarked one: ignored
    ];
    const clean = rows(plan([anchor], "2026-11-10", 4));
    assert.deepEqual(rows(plan([anchor, ...noise], "2026-11-10", 4)), clean);
    assert.deepEqual(rows(plan([...noise, anchor], "2026-11-10", 4)), clean, "the order of the list doesn't matter");
    check("everything except the wave's workout 1 is ignored (other marks, unmarked days, order)");

    const older = session("2026-10-01", 1, [[5, 70], [5, 70], [5, 65], [5, 65]]);
    assert.deepEqual(rows(plan([older, anchor], "2026-11-10", 2)), WAVE1[2]);
    assert.deepEqual(rows(plan([older, anchor], "2026-10-20", 2)), ["5×70", "6×70", "5×65", "5×65"]);
    check("the newest workout 1 before the day is the anchor; planning an older day uses only what came before it");

    assert.deepEqual(rows(plan([anchor], "2026-11-01", 2)), [], "the day itself is never its own anchor");
    const later = session("2026-11-15", 1, [[8, 87.5], [8, 87.5], [8, 85], [8, 85]]);
    assert.deepEqual(rows(plan([anchor, later], "2026-11-10", 5)), WAVE1[5], "a workout 1 from the future is ignored");
    check("a workout 1 on the same day or later is never used");

    const empty = { ...session("2026-11-05", 1, []), items: [{ exercise_id: "bench", wave_position: 1, sets: [{ warmup: true, reps: 10, weight: 60 }] }] };
    assert.deepEqual(rows(plan([anchor, empty], "2026-11-10", 2)), WAVE1[2]);
    const other = session("2026-11-06", 1, [[9, 50]], "squat");
    assert.deepEqual(rows(plan([anchor, other], "2026-11-10", 2)), WAVE1[2]);
    check("a workout 1 with nothing logged, or of another exercise, is skipped");
  }

  /* 3. Nothing to build from. */
  {
    const none = plan([], "2026-11-10", 3);
    assert.deepEqual(none.sets, []);
    assert.match(none.note, /mark it as 1/);
    const first = plan([], "2026-11-10", 1);
    assert.deepEqual(first.sets, []);
    assert.equal(O.planTarget(first, 0), null);
    assert.equal(plan([anchor], "2026-11-10", 0), null);
    assert.equal(plan([anchor], "2026-11-10", 7), null);
    assert.equal(plan([anchor], "2026-11-10", 2.5), null);
    check("with no workout 1 to build from the plan is empty and says so; impossible numbers give no plan");
  }

  /* 4. Limits. */
  {
    const high = session("2026-11-01", 1, [[12, 20], [11, 20], [11, 15], [10, 15]]);
    for (const position of [2, 3, 4, 5, 6])
      for (const s of plan([high], "2026-11-04", position).sets) assert.ok(s.reps <= O.MAX_REPS && s.reps >= 1, `workout ${position}: ${s.reps}`);
    assert.deepEqual(rows(plan([high], "2026-11-04", 5)), ["12×20", "12×20", "12×15", "11×15"]);
    assert.deepEqual(rows(plan([high], "2026-11-04", 6)).slice(0, 2), ["12×17.5", "12×17.5"]);
    const eleven = session("2026-11-01", 1, [[11, 60], [11, 60], [11, 60], [11, 60]]);
    assert.deepEqual(rows(plan([eleven], "2026-11-04", 6)), ["12×50", "12×50", "12×50", "12×50"], "deload reps are capped too");
    assert.deepEqual(rows(plan([high], "2026-12-01", 1)), ["12×22.5", "11×22.5", "11×17.5", "10×17.5"]);
    check("reps never go above 12 — in the climb, the deload or the opener");
  }

  /* 5. The deload. */
  {
    // The anchor's top is 82.5: about 85 % of it is 70, and the first two sets get +3 reps, the others +1.
    assert.deepEqual(rows(plan([anchor], "2026-11-10", 6)), WAVE1[6]);
    // A deload already done wins: its weight is reused even when 85 % would say something else.
    const heavy = session("2026-11-20", 1, [[7, 90], [6, 90], [6, 87.5], [6, 87.5]]);
    const past = session("2026-11-14", 6, [[10, 67.5], [10, 67.5], [8, 67.5], [8, 67.5]]);
    assert.deepEqual(rows(plan([anchor, past, heavy], "2026-11-30", 6)), ["10×67.5", "10×67.5", "8×67.5", "8×67.5"]);
    check("the deload reuses the weight of the exercise's last deload, else about 85 % of the top weight");
    // The newest deload counts.
    const newer = session("2026-11-18", 6, [[10, 72.5], [10, 72.5], [8, 72.5], [8, 72.5]]);
    assert.equal(plan([anchor, past, newer, heavy], "2026-11-30", 6).sets[0].weight, 72.5);
    // A "deload" that isn't lighter than this wave's top weight is no basis for one.
    const odd = session("2026-11-14", 6, [[10, 90], [10, 90]]);
    assert.equal(plan([anchor, odd], "2026-11-30", 6).sets[0].weight, 70);
    // Only a clearly lighter workout counts as a deload: up to 90 % of the top weight (74.25 of 82.5).
    assert.equal(plan([anchor, session("2026-11-14", 6, [[10, 72.5], [10, 72.5]])], "2026-11-30", 6).sets[0].weight, 72.5);
    assert.equal(plan([anchor, session("2026-11-14", 6, [[8, 80], [8, 80]])], "2026-11-30", 6).sets[0].weight, 70, "a heavy workout numbered 6 by renumbering is not a deload");
    // A deload from after the day, or with nothing logged, is ignored.
    assert.equal(plan([anchor, session("2026-12-20", 6, [[10, 65]])], "2026-11-30", 6).sets[0].weight, 70);
    check("the newest earlier deload counts; a heavier or later one is not used");
    const dumbbell = exercise({ id: "curl", weight_step: 2 });
    const dbAnchor = session("2026-11-01", 1, [[10, 21], [9, 21], [9, 19], [9, 19]], "curl");
    const dbDeload = plan([dbAnchor], "2026-11-10", 6, dumbbell);
    assert.ok(dbDeload.sets.every((s) => Math.abs(s.weight / 2 - Math.round(s.weight / 2)) < 1e-9), "loadable with 2 kg steps");
    check("computed weights are always loadable with the exercise's step");
  }

  /* 6. Other shapes of an exercise. */
  {
    const three = session("2026-11-01", 1, [[8, 100], [7, 100], [7, 95]]);
    assert.deepEqual(rows(plan([three], "2026-11-05", 3)), ["9×100", "8×100", "8×95"]);
    assert.deepEqual(rows(plan([three], "2026-11-05", 6)), ["11×85", "11×85", "9×85"]);
    const five = session("2026-11-01", 1, [[8, 100], [7, 100], [7, 95], [7, 95], [7, 95]]);
    assert.deepEqual(rows(plan([five], "2026-11-05", 4)), ["9×100", "9×100", "8×95", "8×95", "8×95"]);
    const one = session("2026-11-01", 1, [[5, 140]]);
    assert.deepEqual(rows(plan([one], "2026-11-05", 3)), ["6×140"]);
    check("any number of working sets works: the climb follows the set's column, extra sets follow the last");
    const warm = session("2026-11-01", 1, WAVE1_FIRST);
    warm.items[0].sets.unshift({ warmup: true, reps: 12, weight: 40 }, { warmup: true, reps: 8, weight: 100 });
    assert.deepEqual(rows(plan([warm], "2026-11-05", 2)), WAVE1[2]);
    check("warm-up sets are never part of the plan");
  }

  /* 7. The suggested number. */
  {
    assert.equal(O.nextWavePosition("bench", [], "2026-11-10"), undefined);
    assert.equal(O.nextWavePosition("bench", [anchor], "2026-11-10"), 2);
    const s3 = session("2026-11-08", 3, WAVE1_FIRST);
    assert.equal(O.nextWavePosition("bench", [anchor, s3], "2026-11-10"), 4);
    assert.equal(O.nextWavePosition("bench", [anchor, s3, session("2026-11-09", 6, WAVE1_FIRST)], "2026-11-10"), 1);
    assert.equal(O.nextWavePosition("bench", [anchor, s3], "2026-11-08"), 2, "only days before the day count");
    assert.equal(O.nextWavePosition("squat", [anchor, s3], "2026-11-10"), undefined, "per exercise");
    assert.equal(O.nextWavePosition("bench", [session("2026-11-08", undefined, WAVE1_FIRST), session("2026-11-02", 2, WAVE1_FIRST)], "2026-11-10"), 3, "unmarked days are skipped");
    check("the number offered next is the last marked one plus 1, and 1 again after the deload");
    assert.equal(O.validPosition(1), 1);
    assert.equal(O.validPosition(6), 6);
    for (const bad of [0, 7, -1, 1.5, "2", null, undefined, NaN]) assert.equal(O.validPosition(bad), undefined);
    check("only whole numbers 1-6 are positions");
  }

  /* 8. Labels. */
  {
    assert.equal(plan([anchor], "2026-11-10", 3).label, "workout 3 of 6");
    assert.equal(plan([anchor], "2026-11-10", 6).label, "workout 6 of 6 · deload");
    assert.equal(plan([anchor], "2026-11-10", 3).anchorDate, "2026-11-01");
    assert.equal(plan([anchor], "2026-11-10", 1).anchorDate, null);
    assert.equal(O.roundToStep(70.125, 2.5), 70);
    assert.equal(O.weightStepOf({ weight_step: undefined }), 2.5);
    check("labels and the anchor's date are filled in");
  }

  console.log(`\n${passed} checks passed.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
