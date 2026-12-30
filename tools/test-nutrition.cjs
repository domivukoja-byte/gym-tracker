/**
 * Tests for the nutrition page's logic:   node tools/test-nutrition.cjs
 *
 *  - `src/lib/cronometer.ts` on small excerpts of real Cronometer exports (tools/fixtures/cronometer):
 *    a CSV with quoted commas, files recognised by their columns whatever they are called, pounds,
 *    kilojoules, several weigh-ins in a day, exercise calories written as negative numbers;
 *  - `src/lib/nutrition.ts`: BMR (Mifflin-St Jeor, 1743 kcal at 74 kg like Cronometer shows), the
 *    baseline activity levels, the day's goal moving with weight and exercise, averages.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const FIX = path.join(__dirname, "fixtures", "cronometer");

let passed = 0;
const check = (name) => {
  passed += 1;
  console.log(`  ok  ${name}`);
};

async function bundle(file, out) {
  const outfile = path.join(ROOT, ".tmp", out);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild.build({ entryPoints: [path.join(ROOT, "src", "lib", file)], bundle: true, format: "cjs", platform: "node", outfile, logLevel: "warning" });
  return require(outfile);
}

const read = (name) => fs.readFileSync(path.join(FIX, name), "utf8");

async function main() {
  const C = await bundle("cronometer.ts", "cronometer-test.cjs");
  const N = await bundle("nutrition.ts", "nutrition-test.cjs");

  /* ---------------- the CSV ---------------- */
  assert.deepEqual(C.parseCsv('a,b\n1,"x, y"\n'), [["a", "b"], ["1", "x, y"]]);
  assert.deepEqual(C.parseCsv('a\n"say ""hi"""\n'), [["a"], ['say "hi"']]);
  assert.deepEqual(C.parseCsv("a,b\r\n1,2\r\n\r\n3,4"), [["a", "b"], ["1", "2"], ["3", "4"]]);
  assert.deepEqual(C.parseCsv("\ufeffDate,x\n1,2"), [["Date", "x"], ["1", "2"]], "a byte-order mark is dropped");
  assert.deepEqual(C.parseCsv('a,b\n"two\nlines",2'), [["a", "b"], ["two\nlines", "2"]]);
  assert.deepEqual(C.parseCsv("a,b\n1,"), [["a", "b"], ["1", ""]], "an empty last cell stays");
  assert.deepEqual(C.parseCsv(""), []);
  check("the CSV reader handles quoted commas and quotes, Windows line breaks, a BOM and blank lines");

  /* ---------------- the real exports ---------------- */
  const daily = C.readCronometerFile("dailysummary.csv", read("dailysummary.csv"));
  assert.equal(daily.kind, "daily");
  assert.equal(daily.error, undefined);
  assert.equal(daily.days.length, 4);
  assert.deepEqual(daily.days[0], { date: "2026-05-26", kcal: 2106, protein: 138.1, carbs: 212.9, fat: 79.1 });
  assert.deepEqual(daily.days[1], { date: "2026-05-27", kcal: 2288, protein: 91.6, carbs: 299.6, fat: 77.2 });
  assert.equal(daily.days[0].carbs, 212.9, "carbs are the total (212.93), not the net carbs column (201.59)");
  check("the daily summary gives calories and total carbs, fat and protein per day, nothing else");

  const bio = C.readCronometerFile("biometrics.csv", read("biometrics.csv"));
  assert.equal(bio.kind, "biometrics");
  assert.deepEqual(bio.weights, [
    { date: "2026-05-24", kg: 80 },
    { date: "2026-05-31", kg: 79 },
    { date: "2026-06-09", kg: 78 },
    { date: "2026-06-18", kg: 77 },
  ]);
  check("biometrics give the weigh-ins in kg");

  const ex = C.readCronometerFile("exercises.csv", read("exercises.csv"));
  assert.equal(ex.kind, "exercises");
  assert.equal(ex.burned.length, 10);
  assert.deepEqual(ex.burned.find((b) => b.date === "2026-06-24"), { date: "2026-06-24", kcal: 100 }, 'the quoted "Stair Treadmill, Hard" row is read whole');
  assert.deepEqual(ex.burned.find((b) => b.date === "2026-07-09"), { date: "2026-07-09", kcal: 394 }, "negative calories count as burned");
  assert.deepEqual(ex.burned.find((b) => b.date === "2026-09-12"), { date: "2026-09-12", kcal: 1626 }, "a row with 0 minutes still counts");
  assert.ok(ex.burned.every((b, i, all) => i === 0 || all[i - 1].date < b.date), "sorted by date");
  check("exercise calories are positive numbers per day, whatever the minutes");

  /* ---------------- recognised by columns, not by name ---------------- */
  assert.equal(C.readCronometerFile("exercises (1).csv", read("exercises.csv")).kind, "exercises");
  assert.equal(C.readCronometerFile("dailysummary (3).csv", read("dailysummary.csv")).kind, "daily");
  assert.equal(C.readCronometerFile("Download 2026-12-30.csv", read("biometrics.csv")).kind, "biometrics");
  assert.equal(C.readCronometerFile("biometrics.csv", read("dailysummary.csv")).kind, "daily", "the columns win over a misleading name");
  const wrong = C.readCronometerFile("dailysummary (1).csv", "Foo,Bar\n1,2\n");
  assert.equal(wrong.kind, null);
  assert.match(wrong.error, /daily summary/i);
  assert.match(C.readCronometerFile("servings.csv", "Day,Food Name,Amount\n2026-01-01,Rice,100\n").error, /isn't one of/);
  assert.match(C.readCronometerFile("x.csv", "").error, /empty/);
  assert.match(C.readCronometerFile("x.csv", "Date,Energy (kcal)\n2026-01-01,2000\n").error, /protein \(g\)/);
  check("files are recognised by their columns (\"exercises (1).csv\" is still the exercises file), with clear errors for others");

  /* ---------------- the odd cases ---------------- */
  const header = "Day,Group,Metric,Unit,Amount\n";
  const lbs = C.readCronometerFile("b.csv", header + '2026-01-01,Uncategorized,"Weight",lbs,165\n2026-01-02,Uncategorized,"Weight",kg,70.5\n');
  assert.deepEqual(lbs.weights, [{ date: "2026-01-01", kg: 74.84 }, { date: "2026-01-02", kg: 70.5 }]);
  const several = C.readCronometerFile("b.csv", header + '2026-01-01,U,"Weight",kg,71\n2026-01-01,U,"Weight",kg,70.4\n2026-01-02,U,"Body Fat",%,18\n2026-01-03,U,"Weight",kg,abc\n2026-13-45,U,"Weight",kg,70\n');
  assert.deepEqual(several.weights, [{ date: "2026-01-01", kg: 70.4 }], "the last weigh-in of a day wins");
  assert.equal(several.ignored, 1, "other metrics are ignored");
  assert.equal(several.skipped, 2, "a bad number or date is skipped");
  const kj = C.readCronometerFile("d.csv", "Date,Energy (kJ),Protein (g),Carbs (g),Fat (g)\n2026-01-01,8368,100,200,50\n");
  assert.equal(kj.days[0].kcal, 2000);
  const blank = C.readCronometerFile("d.csv", "Date,Energy (kcal),Protein (g),Carbs (g),Fat (g)\n2026-01-01,0,0,0,0\n2026-01-02,1800,,150,\n2026-01-03,abc,1,1,1\n");
  assert.deepEqual(blank.days, [{ date: "2026-01-02", kcal: 1800, protein: 0, carbs: 150, fat: 0 }], "empty days are left out, empty macros are 0");
  assert.equal(blank.ignored, 1);
  assert.equal(blank.skipped, 1);
  const sums = C.readCronometerFile("e.csv", "Day,Group,Exercise,Minutes,Calories Burned\n2026-01-01,U,A,10,-100.4\n2026-01-01,U,B,20,-200.4\n2026-01-02,U,C,0,0\n");
  assert.deepEqual(sums.burned, [{ date: "2026-01-01", kcal: 301 }], "several exercises in a day add up; zero is no exercise");
  check("pounds and kilojoules are converted, empty days left out, several entries in a day combined");

  const twice = C.combineFiles([C.readCronometerFile("a.csv", read("dailysummary.csv")), C.readCronometerFile("bad.csv", "x\n1"), daily, bio, ex]);
  assert.equal(twice.days.length, 4);
  assert.equal(twice.weights.length, 4);
  assert.equal(twice.burned.length, 10);
  assert.deepEqual(C.combineFiles([]), { days: [], weights: [], burned: [] });
  check("the three files combine into one import; unusable files are left out");

  /* ---------------- BMR and the goal ---------------- */
  // Cronometer: 1743 kcal at 74 kg for a man (here 178 cm, 23 years — the numbers give the same figure).
  assert.equal(N.bmrMifflin("male", 74, 178, 23), 1742.5);
  assert.equal(Math.round(N.bmrMifflin("male", 74, 178, 23)), 1743);
  assert.equal(N.bmrMifflin("female", 60, 165, 30), 10 * 60 + 6.25 * 165 - 5 * 30 - 161);
  assert.ok(N.bmrMifflin("male", 70, 178, 23) < N.bmrMifflin("male", 74, 178, 23), "BMR follows weight");
  check("BMR is Mifflin-St Jeor: 1743 kcal at 74 kg, lower at a lower weight");

  const w = (date, weight, extra = {}) => ({ date, weight, ...extra });
  const settings = (over = {}) => ({ ...N.DEFAULT_SETTINGS, age: 23, height_cm: 178, ...over });
  const days = [w("2026-07-17", 74), w("2026-07-21", 73, { burned: 394 }), w("2026-08-10", 71)];

  assert.equal(N.weightOn(days, "2026-07-17"), 74);
  assert.equal(N.weightOn(days, "2026-07-20"), 74, "the latest weigh-in on or before the day");
  assert.equal(N.weightOn(days, "2026-08-30"), 71);
  assert.equal(N.weightOn(days, "2026-01-01"), 74, "before the first weigh-in: the first one");
  assert.equal(N.weightOn([{ date: "2026-01-01", kcal: 2000 }], "2026-01-01"), null);
  check("each day is worked out from the latest weigh-in on or before it");

  const g = (date, over, d = days) => {
    const r = N.calorieGoal(settings(over), d, date);
    assert.ok(r.ok, JSON.stringify(r));
    return r.goal;
  };
  // 74 kg: BMR 1743, sedentary adds BMR × 0.2 = 349.
  assert.deepEqual(g("2026-07-17", {}), { kcal: 2092, bmr: 1743, baseline: 349, exercise: 0, adjustment: 0, weight: 74, mode: "tdee" });
  assert.equal(g("2026-07-17", { activity: "none" }).kcal, 1743);
  assert.equal(g("2026-07-17", { activity: "light" }).baseline, 653);
  assert.equal(g("2026-07-17", { activity: "moderate" }).baseline, 871);
  assert.equal(g("2026-07-17", { activity: "very" }).baseline, 1568);
  const custom = g("2026-07-17", { activity: "custom", activity_custom_kcal: 300 });
  assert.equal(custom.baseline, 300);
  assert.equal(custom.kcal, 1743 + 300);
  check("the baseline activity levels are Cronometer's shares of BMR (0 / 0.2 / 0.375 / 0.5 / 0.9) or a fixed number");

  const heavy = g("2026-07-21", {});
  assert.equal(heavy.weight, 73);
  assert.equal(heavy.bmr, Math.round(10 * 73 + 6.25 * 178 - 5 * 23 + 5));
  assert.equal(heavy.exercise, 394);
  assert.equal(heavy.kcal, heavy.bmr + heavy.baseline + 394, "the day's exercise raises that day's goal");
  assert.equal(g("2026-07-21", { add_exercise: false }).exercise, 0);
  assert.equal(g("2026-07-17", {}).exercise, 0, "other days are not affected");
  assert.equal(g("2026-08-12", {}).bmr, Math.round(10 * 71 + 6.25 * 178 - 5 * 23 + 5), "the goal follows the weight");
  assert.ok(g("2026-08-12", {}).kcal < g("2026-07-17", {}).kcal);
  assert.equal(g("2026-07-17", { adjustment_kcal: -500 }).kcal, 2092 - 500);
  const sum = g("2026-07-21", { adjustment_kcal: 250, activity: "light" });
  assert.equal(sum.kcal, sum.bmr + sum.baseline + sum.exercise + sum.adjustment, "the goal is the sum of the parts shown");
  check("the goal follows weight and the day's exercise, and always equals the sum of its parts");

  const fixed = N.calorieGoal(settings({ goal_mode: "fixed", fixed_kcal: 2500 }), days, "2026-07-21");
  assert.deepEqual(fixed.goal, { kcal: 2894, bmr: null, baseline: null, exercise: 394, adjustment: 0, weight: null, mode: "fixed" });
  assert.equal(N.calorieGoal(settings({ goal_mode: "fixed", fixed_kcal: 2500, add_exercise: false }), days, "2026-07-21").goal.kcal, 2500);
  assert.deepEqual(N.calorieGoal(settings({ goal_mode: "fixed" }), days, "2026-07-21"), { ok: false, missing: ["calories"] });
  assert.deepEqual(N.calorieGoal(settings({ age: null, height_cm: null }), days, "2026-07-21"), { ok: false, missing: ["age", "height"] });
  assert.deepEqual(N.calorieGoal(settings(), [{ date: "2026-07-21", kcal: 2000 }], "2026-07-21"), { ok: false, missing: ["weight"] });
  assert.deepEqual(N.calorieGoal(null, days, "2026-07-21"), { ok: false, missing: ["age", "height"] });
  check("a fixed goal still gets the day's exercise; what's missing is reported");

  /* ---------------- averages and helpers ---------------- */
  const log = [
    { date: "2026-12-24", kcal: 2000, protein: 100, carbs: 200, fat: 60 },
    { date: "2026-12-26", kcal: 3000, protein: 140, carbs: 300, fat: 100 },
    { date: "2026-12-27" , weight: 70 },
    { date: "2026-12-30", kcal: 2500, protein: 120, carbs: 250, fat: 80 },
    { date: "2026-12-10", kcal: 9999, protein: 1, carbs: 1, fat: 1 },
  ];
  const avg = N.averageIntake(log, "2026-12-30", 7);
  assert.deepEqual(avg, { kcal: 2500, protein: 120, carbs: 250, fat: 80, days: 3 });
  assert.equal(N.averageIntake(log, "2026-12-30", 1).days, 1);
  assert.equal(N.averageIntake([{ date: "2026-12-27", weight: 70 }], "2026-12-30", 7), null);
  assert.equal(N.daysBefore("2026-03-01", 1), "2026-02-28");
  assert.equal(N.daysBefore("2026-03-30", 1), "2026-03-29", "no daylight-saving slip");
  assert.equal(N.daysBefore("2027-01-01", 0), "2027-01-01");
  assert.equal(N.kcalFromMacros({ protein: 30, carbs: 50, fat: 10 }), 410);
  assert.equal(N.kcalFromMacros({}), null);
  assert.equal(N.fmtInt(2450.4), "2,450");
  assert.equal(N.fmtWeight(74.46), "74.5");
  check("averages cover the last days with calories logged; small helpers");

  console.log(`\n${passed} checks passed.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
