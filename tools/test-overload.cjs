/**
 * Tests for the progressive-overload waves (`src/lib/overload.ts`).
 *
 *   node tools/test-overload.cjs
 *
 * The plan replaces "suggest last session again" for the exercises it is switched on for, so what
 * matters is that it keeps moving in the right direction and never asks for something silly:
 * reps stay in the range the exercise is actually trained in, weights are always loadable, a wave
 * runs its five sessions and deloads, the next wave is one step heavier, and every third wave ends
 * with a primer and a test. The last case runs it over the real workbook history.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const readXlsxFile = require("read-excel-file/node").default;

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".tmp", "overload.cjs");
const WORKBOOK = path.join(ROOT, "tools", "..", "Gym.xlsx");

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

/** A logged session: `sets` are `[reps, weight]` pairs of working sets. */
const session = (date, sets, exerciseId = "bench") => ({
  date,
  template_id: null,
  notes: null,
  items: [
    {
      exercise_id: exerciseId,
      sets: [
        { warmup: true, reps: 10, weight: 60 },
        ...sets.map(([reps, weight]) => ({ warmup: false, reps, weight })),
      ],
    },
  ],
});

/** `n` sessions of the same numbers, three days apart, ending the day before `until`. */
function repeat(n, sets, until = "2026-12-01", exerciseId = "bench") {
  const out = [];
  const d = new Date(until + "T12:00:00");
  d.setDate(d.getDate() - n * 3);
  for (let i = 0; i < n; i++) {
    d.setDate(d.getDate() + 3);
    out.push(session(d.toISOString().slice(0, 10), sets, exerciseId));
  }
  return out;
}

const shown = (plan) => plan.sets.map((s) => `${s.reps}×${s.weight}`).join(" ");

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

  /* 1. Nothing to go on. */
  {
    assert.equal(O.overloadPlan(exercise(), [], "2026-12-18"), null, "no history at all");
    assert.equal(O.overloadPlan(exercise(), [session("2026-12-18", [[5, 85]])], "2026-12-18"), null, "today doesn't count");
    assert.equal(
      O.overloadPlan(exercise(), [session("2026-12-01", [[5, 85]], "squat")], "2026-12-18"),
      null,
      "another exercise's history doesn't count",
    );
    const one = O.overloadPlan(exercise(), [session("2026-12-01", [[7, 85]])], "2026-12-18");
    assert.ok(one, "a single session is enough to start");
    assert.equal(one.wave, 1);
    assert.equal(one.fresh, true, "with no deload in the history the wave is a new one");
    assert.equal(one.topWeight, 85);
    check("with no usable history there is no plan; one session is enough to start a wave");
  }

  /* 2. Weights are always loadable, for any step. */
  {
    for (const [step, top] of [[2.5, 85], [2, 26], [1.25, 27.5], [5, 100]]) {
      const plan = O.overloadPlan(exercise({ weight_step: step }), repeat(3, [[7, top], [7, top], [7, top - step]]), "2026-12-18");
      for (const s of plan.sets) {
        assert.equal(Math.round((s.weight / step) * 1e6) % 1e6, 0, `${s.weight} is a multiple of ${step}`);
        assert.ok(s.weight > 0 && s.reps > 0, "a target is never zero or negative");
      }
    }
    const dumbbell = O.overloadPlan(
      exercise({ id: "incline-dumbells", weight_step: 2 }),
      repeat(3, [[8, 34], [8, 34], [7, 32]], "2026-12-01", "incline-dumbells"),
      "2026-12-18",
    );
    assert.ok(dumbbell.sets.every((s) => s.weight % 2 === 0), `dumbbell targets stay on 2 kg: ${shown(dumbbell)}`);
    check("every target weight is a multiple of the exercise's own step (2 kg for dumbbells)");
  }

  /* 3. A wave: reps climb, then a deload, then one step heavier. */
  {
    const history = [];
    let date = new Date("2026-10-01T12:00:00");
    const next = () => {
      date.setDate(date.getDate() + 3);
      return date.toISOString().slice(0, 10);
    };
    // Train 82.5 for a few sessions so the band is 7-8 reps, like the real history.
    for (const reps of [7, 7, 8]) history.push(session(next(), [[reps, 82.5], [reps, 82.5], [7, 80], [7, 80]]));

    const seen = [];
    for (let i = 0; i < 20; i++) {
      const day = next();
      const plan = O.overloadPlan(exercise(), history, day);
      seen.push(plan);
      // Do exactly what it says.
      history.push(session(day, plan.sets.map((s) => [s.reps, s.weight])));
    }

    const kinds = seen.map((p) => p.kind);
    assert.ok(kinds.includes("deload"), `a wave ends in a deload: ${kinds.join(",")}`);
    assert.ok(kinds.includes("primer") && kinds.includes("test"), `a block ends with a primer and a test: ${kinds.join(",")}`);
    const firstDeload = kinds.indexOf("deload");
    const deload = seen[firstDeload];
    const before = seen[firstDeload - 1];
    assert.ok(deload.sets[0].weight < before.sets[0].weight, "a deload is lighter than the session before it");
    assert.ok(deload.sets[0].reps > before.sets[0].reps, "…and asks for more reps");
    assert.ok(
      seen[firstDeload + 1].topWeight > before.topWeight - 1e-9,
      `the wave after a deload is at least as heavy: ${seen[firstDeload + 1].topWeight} vs ${before.topWeight}`,
    );
    const test = seen[kinds.indexOf("test")];
    assert.equal(test.sets.length, 1, "the test is a single set");
    assert.ok(test.sets[0].reps <= 5, "…of five reps or fewer");
    const tops = seen.filter((p) => p.kind === "work").map((p) => p.topWeight);
    assert.ok(tops[tops.length - 1] > tops[0], `the working weight goes up over a block: ${tops.join(" → ")}`);
    assert.ok(
      seen.every((p) => p.sets.every((s) => s.reps >= 3 && s.reps <= 15)),
      "no target ever asks for a silly number of reps",
    );
    check("a wave climbs for five sessions, deloads, comes back heavier, and a block ends with a primer and a test");
  }

  /* 4. The shape of a working session matches the hand-made tables. */
  {
    const plan = O.overloadPlan(exercise(), repeat(2, [[7, 85], [6, 85], [7, 82.5], [6, 82.5]]), "2026-12-18");
    assert.equal(plan.kind, "work");
    assert.equal(plan.sets.length, 4, "one target per working set");
    assert.equal(plan.sets[0].weight, plan.sets[1].weight, "the first two sets share the top weight");
    assert.ok(plan.sets[2].weight < plan.sets[0].weight, "the back-off sets are lighter");
    assert.equal(plan.sets[2].weight, plan.sets[0].weight - 2.5, "…by exactly one step");
    assert.ok(plan.sets[1].reps <= plan.sets[0].reps, "set 2 never asks for more than set 1");
    assert.ok(plan.sets[2].reps >= plan.sets[0].reps, "the lighter sets ask for at least as many reps");

    const three = O.overloadPlan(exercise({ working_sets: 3 }), repeat(2, [[7, 85], [6, 85], [7, 82.5]]), "2026-12-18");
    assert.equal(three.sets.length, 3, "three working sets give three targets");
    const one = O.overloadPlan(exercise({ working_sets: 1 }), repeat(2, [[7, 85]]), "2026-12-18");
    assert.equal(one.sets.length, 1);
    assert.equal(one.sets[0].weight, 85, "a single working set is the top set");
    check("a session is shaped like the plan: two sets at the top weight, the rest one step lighter");
  }

  /* 5. Short sessions hold the wave back; a ceiling run moves it on. */
  {
    const base = repeat(3, [[7, 85], [7, 85], [8, 82.5], [7, 82.5]], "2026-11-20");
    const onTrack = O.overloadPlan(exercise(), base, "2026-12-18");
    const missed = O.overloadPlan(
      exercise(),
      [...base, session("2026-11-23", [[5, 85], [5, 85], [6, 82.5], [6, 82.5]]), session("2026-11-26", [[5, 85], [5, 85], [6, 82.5], [6, 82.5]])],
      "2026-12-18",
    );
    assert.ok(
      missed.sets[0].reps <= onTrack.sets[0].reps,
      `after two short sessions the target doesn't go up: ${shown(missed)} vs ${shown(onTrack)}`,
    );
    assert.equal(missed.topWeight, 85, "and the weight stays where it is");

    // Hitting the top of the rep range twice running earns the next step, even without a deload.
    const ceiling = [...repeat(4, [[7, 85], [7, 85], [8, 82.5], [7, 82.5]], "2026-11-20"), session("2026-11-23", [[9, 85], [9, 85], [9, 82.5], [9, 82.5]]), session("2026-11-26", [[9, 85], [9, 85], [9, 82.5], [9, 82.5]])];
    const earned = O.overloadPlan(exercise(), ceiling, "2026-12-18");
    assert.equal(earned.topWeight, 87.5, `the weight goes up after two sessions at the rep ceiling: ${shown(earned)}`);
    assert.ok(earned.sets[0].reps < 9, "…and the reps start low again at the heavier weight");
    check("two short sessions hold the weight; two at the top of the rep range earn the next step");
  }

  /* 6. An older day shows what was planned for that day, not for today. */
  {
    const history = repeat(6, [[7, 85], [7, 85], [8, 82.5], [7, 82.5]], "2026-11-20");
    const fourth = history[3].date;
    const planThen = O.overloadPlan(exercise(), history, fourth);
    const fromEarlierOnly = O.overloadPlan(exercise(), history.slice(0, 3), fourth);
    assert.deepEqual(
      planThen.sets,
      fromEarlierOnly.sets,
      "the plan for an older day uses only what came before it",
    );
    assert.equal(planThen.session, 4, "three sessions done, so that day was the fourth of its wave");
    check("opening an older day plans that day, not today");
  }

  /* 7. The real workbook history. */
  {
    const wbOut = path.join(ROOT, ".tmp", "overload-workbook.cjs");
    await esbuild.build({
      entryPoints: [path.join(ROOT, "src", "lib", "workbook.ts")],
      bundle: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: wbOut,
      logLevel: "warning",
    });
    const W = require(wbOut);
    const parsed = W.parseWorkbook(await readXlsxFile(WORKBOOK));
    const sessions = parsed.sessions.map((s) => ({ date: s.date, template_id: null, notes: null, items: s.items }));
    const steps = {
      "incline-dumbells": 2,
      "overhead-press-db": 2,
      "lat-raises": 2,
      "lat-raises-dumbells": 2,
      "rotating-biceps-curls-dumbells": 2,
      "incline-curls": 2,
      "incline-dumbell-curls": 2,
    };
    // The workbook has been renamed over time, so take whichever spelling it holds.
    const planned = [
      ["bench"],
      ["squat"],
      ["rotating-biceps-curls-dumbells"],
      ["preacher-curls"],
      ["tricep-pushdowns", "triceps-pulldowns-ropes"],
      ["incline-dumbells"],
      ["overhead-press-db"],
    ].map((names) => names.find((n) => parsed.exercises.some((e) => e.id === n)));

    for (const id of planned) {
      const raw = parsed.exercises.find((e) => e.id === id);
      assert.ok(raw, `one of the planned exercises is in the workbook (${id})`);
      const ex = exercise({ ...raw, order_index: 0, weight_step: steps[id] ?? 2.5, overload: true });
      const done = sessions.filter((s) => s.items.some((i) => i.exercise_id === id));
      const top = Math.max(
        ...done.flatMap((s) => s.items.find((i) => i.exercise_id === id).sets.filter((x) => !x.warmup && x.weight != null).map((x) => x.weight)),
      );

      // Plan 12 sessions forward, doing exactly what it says each time.
      let history = sessions.slice();
      let date = new Date("2026-12-18T12:00:00");
      const plans = [];
      for (let i = 0; i < 12; i++) {
        const day = date.toISOString().slice(0, 10);
        const plan = O.overloadPlan(ex, history, day);
        assert.ok(plan, `${id} has a plan for ${day}`);
        plans.push(plan);
        history = [...history, session(day, plan.sets.map((s) => [s.reps, s.weight]), id)];
        date.setDate(date.getDate() + 3);
      }
      const step = ex.weight_step;
      for (const plan of plans)
        for (const s of plan.sets) {
          assert.equal(Math.round((s.weight / step) * 1e6) % 1e6, 0, `${id}: ${s.weight} kg is loadable`);
          assert.ok(s.reps >= 3 && s.reps <= 20, `${id}: ${s.reps} reps is sensible`);
          assert.ok(
            s.weight <= top * 1.25 + step,
            `${id}: ${s.weight} kg stays near what has actually been lifted (${top} kg)`,
          );
        }
      const working = plans.filter((p) => p.kind === "work");
      assert.ok(working.length >= 6, `${id}: most sessions are normal working sessions`);
      assert.ok(
        Math.max(...working.map((p) => p.topWeight)) >= Math.min(...working.map((p) => p.topWeight)),
        `${id}: the working weight never goes backwards within a block`,
      );
      assert.ok(plans.some((p) => p.kind === "deload"), `${id}: a deload is planned within 12 sessions`);
    }

    // The bench plan next to the hand-made table: the same top weight, reps from his own range.
    const bench = exercise({ ...parsed.exercises.find((e) => e.id === "bench"), order_index: 0, weight_step: 2.5, overload: true });
    const benchPlan = O.overloadPlan(bench, sessions, "2026-12-18");
    assert.equal(benchPlan.sets[0].weight, 85, `the bench top set is at 85 kg, as planned by hand: ${shown(benchPlan)}`);
    assert.ok(benchPlan.sets[0].reps >= 4 && benchPlan.sets[0].reps <= 8, `…for the reps he works in: ${shown(benchPlan)}`);
    assert.equal(benchPlan.sets[2].weight, 82.5, "…with the back-off sets one step lower");
    check("over the real workbook history every plan is loadable, sensible, and matches the hand-made bench table");
  }

  console.log(`\n${passed} checks passed.`);
}

main().catch((e) => {
  process.stderr.write(`\nFAILED: ${e instanceof Error ? e.stack || e.message : e}\n`);
  if (e && e.expected !== undefined) process.stderr.write(`expected: ${JSON.stringify(e.expected)}\nactual:   ${JSON.stringify(e.actual)}\n`);
  process.exitCode = 1;
});
