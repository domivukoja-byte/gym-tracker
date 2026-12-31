/**
 * Renders the Nutrition page and the Dashboard to HTML with realistic data and checks what they show
 * (no browser needed):   node tools/test-nutrition-page.cjs
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, ".tmp", "nutrition-page.cjs");
let passed = 0;
const check = (name) => {
  passed += 1;
  console.log(`  ok  ${name}`);
};

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const ago = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return iso(d);
};
const text = (html) => html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/\s+/g, " ");

const goals = { id: "goals", sex: "male", age: 23, height_cm: 178, activity: "sedentary", activity_custom_kcal: null, goal_mode: "tdee", adjustment_kcal: 0, fixed_kcal: null, add_exercise: true, protein_g: 160, carbs_g: 300, fat_g: 80 };
const data = (over = {}) => ({
  exercises: [],
  templates: [],
  sessions: [],
  user: { username: "paketic", owner: true },
  nutrition: [
    { date: ago(3), kcal: 2300, protein: 150, carbs: 280, fat: 70, weight: 74.5 },
    { date: ago(1), kcal: 2600, protein: 170, carbs: 300, fat: 90, burned: 400 },
    { date: ago(0), kcal: 1850, protein: 120, carbs: 200, fat: 60, weight: 74, burned: 394 },
  ],
  nutrition_settings: goals,
  ...over,
});

async function main() {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(__dirname, "fixtures", "render-entry.tsx")],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    jsx: "automatic",
    outfile: OUT,
    logLevel: "error",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "store-stub",
        setup(build) {
          build.onResolve({ filter: /state\/store$/ }, () => ({ path: path.join(__dirname, "fixtures", "store-stub.tsx") }));
        },
      },
    ],
  });
  const { render } = require(OUT);

  // Today: 1,850 kcal logged against 1743 + 349 + 394 = 2,486.
  let t = text(render("nutrition", data()));
  assert.match(t, /Nutrition/);
  assert.match(t, /1,850 kcal of 2,486/);
  assert.match(t, /636 left/);
  assert.match(t, /BMR 1,743 \+ activity 349 \+ exercise 394 · at 74 kg/);
  assert.match(t, /Protein 120 g of 160 g/);
  assert.match(t, /Carbs 200 g of 300 g/);
  assert.match(t, /Fat 60 g of 80 g/);
  assert.match(t, /Log today/);
  assert.match(t, /Recent days/);
  assert.match(t, /Import from Cronometer/);
  assert.match(t, /Goals/);
  assert.match(t, /Average, 7 days to/);
  check("today shows calories against the goal (BMR + activity + exercise), macros against their goals, and the import and goals panels");

  // The history rows compare each day with that day's own goal (weight and exercise of that day).
  assert.match(t, /Recent days.*2,600 kcal.*P 170/);
  assert.match(t, /2,300 kcal.*74\.5 kg/);
  check("recent days list every logged day with its macros and weight");

  // The form is filled from the day.
  const html = render("nutrition", data());
  assert.match(html, /value="1850"/);
  assert.match(html, /value="74"/);
  assert.match(html, /value="120"/);
  check("the day's form starts with the saved numbers");

  // No goals yet: the page says what is missing instead of inventing a goal.
  t = text(render("nutrition", data({ nutrition_settings: null })));
  assert.match(t, /Set your age and your height in Goals below to get a calorie goal/);
  assert.match(t, /1,850\s*kcal/);
  assert.ok(!/ left/.test(t) && !/ over/.test(t));
  check("without goals there is no calorie goal, and the page says what to fill in");

  // Over the goal.
  t = text(render("nutrition", data({ nutrition: [{ date: ago(0), kcal: 3000, weight: 74, burned: 0 }] })));
  assert.match(t, /3,000 kcal of 2,092/);
  assert.match(t, /908 over/);
  check("going over the goal is shown as over");

  // A brand-new account: empty but working.
  t = text(render("nutrition", data({ nutrition: [], nutrition_settings: null })));
  assert.match(t, /Nothing logged yet/);
  assert.match(t, /No calories logged yet/);
  assert.match(t, /No weigh-ins yet/);
  check("an empty account renders without errors");

  // The dashboard has the button.
  const dash = render("dashboard", data());
  assert.match(dash, /href="\/nutrition"[^>]*>.*Nutrition/s);
  assert.match(dash, /href="\/log"/);
  check("the dashboard has a Nutrition button next to Start workout");

  // The dashboard's e1RM chart: Bench by default, and the exercise picked there is remembered.
  {
    const ex = (id, name) => ({ id, name, group: "PUSH", formula: "epley", warmup_slots: 1, working_sets: 4, order_index: 0 });
    const day = (date, id) => ({ date, template_id: null, notes: null, items: [{ exercise_id: id, sets: [{ warmup: false, reps: 8, weight: 30 }] }] });
    const dd = data({
      exercises: [ex("tri", "Tricep pushdowns"), ex("bench", "Bench")],
      sessions: [day("2026-12-01", "tri"), day("2026-12-02", "tri"), day("2026-12-03", "tri"), day("2026-12-04", "bench")],
    });
    const selected = (html) => /<option value="([^"]+)" selected/.exec(html)?.[1] ?? /<option value="([^"]+)"[^>]*selected/.exec(html)?.[1];
    assert.equal(selected(render("dashboard", dd)), "bench", "Bench, though pushdowns have more sessions");
    const asked = [];
    globalThis.localStorage = { getItem: (k) => (asked.push(k), "tri"), setItem() {} };
    assert.equal(selected(render("dashboard", dd)), "tri", "the remembered exercise wins");
    assert.deepEqual(asked, ["gt:e1rm-chart:paketic"], "remembered per account");
    globalThis.localStorage = { getItem: () => "gone", setItem() {} };
    assert.equal(selected(render("dashboard", dd)), "bench", "a remembered exercise that was deleted falls back");
    globalThis.localStorage = { getItem: () => { throw new Error("blocked"); }, setItem() {} };
    assert.equal(selected(render("dashboard", dd)), "bench", "blocked storage doesn't break the page");
    delete globalThis.localStorage;
    check("the dashboard e1RM chart starts on Bench and remembers the exercise picked, per account");
  }

  console.log(`\n${passed} checks passed.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
