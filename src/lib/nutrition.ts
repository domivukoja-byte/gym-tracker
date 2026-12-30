/**
 * The maths of the nutrition page (pure — `tools/test-nutrition.cjs` runs it): the calorie goal of a
 * day from BMR, baseline activity and the day's exercise, the weight a day is worked out from, and
 * the averages the page shows. All weights are kg, all energy kcal.
 *
 * The calorie goal follows Cronometer's own energy settings so the two agree:
 *  - BMR is the Mifflin-St Jeor equation: 10·kg + 6.25·cm − 5·age + 5 (men) or − 161 (women);
 *  - baseline activity is a share of BMR (none 0, sedentary 0.2, lightly active 0.375, moderately
 *    active 0.5, very active 0.9) or a fixed number of kcal (custom);
 *  - exercise calories are added on top of that, on the day they were burned.
 * BMR follows the weight: each day uses the latest weigh-in on or before it, so the goal moves
 * with your weight.
 */

import type { ActivityLevel, NutritionDay, NutritionSettings } from "./types";

export const ACTIVITY_LEVELS: { id: ActivityLevel; label: string; factor: number; hint: string }[] = [
  { id: "none", label: "None", factor: 0, hint: "Nothing on top of BMR" },
  { id: "sedentary", label: "Sedentary", factor: 0.2, hint: "BMR × 0.2 · desk job, little walking" },
  { id: "light", label: "Lightly active", factor: 0.375, hint: "BMR × 0.375 · some movement or light exercise 1-3 days/week" },
  { id: "moderate", label: "Moderately active", factor: 0.5, hint: "BMR × 0.5 · on your feet most of the day or exercise 3-5 days/week" },
  { id: "very", label: "Very active", factor: 0.9, hint: "BMR × 0.9 · very physical job or very hard training" },
  { id: "custom", label: "Custom", factor: 0, hint: "A fixed number of kcal per day" },
];

export const DEFAULT_SETTINGS: NutritionSettings = {
  id: "goals",
  sex: "male",
  age: null,
  height_cm: null,
  activity: "sedentary",
  activity_custom_kcal: null,
  goal_mode: "tdee",
  adjustment_kcal: 0,
  fixed_kcal: null,
  add_exercise: true,
  protein_g: null,
  carbs_g: null,
  fat_g: null,
};

/** Energy per gram, for "calories from macros". */
export const KCAL_PER_G = { protein: 4, carbs: 4, fat: 9 } as const;

/** Mifflin-St Jeor basal metabolic rate in kcal/day. */
export function bmrMifflin(sex: "male" | "female", weightKg: number, heightCm: number, age: number): number {
  return 10 * weightKg + 6.25 * heightCm - 5 * age + (sex === "male" ? 5 : -161);
}

/** The weight a day is worked out from: the latest weigh-in on or before it, else the first one after it. */
export function weightOn(days: NutritionDay[], date: string): number | null {
  let before: NutritionDay | null = null;
  let after: NutritionDay | null = null;
  for (const d of days) {
    if (d.weight == null) continue;
    if (d.date <= date) {
      if (!before || d.date > before.date) before = d;
    } else if (!after || d.date < after.date) after = d;
  }
  return (before ?? after)?.weight ?? null;
}

export interface Goal {
  /** The day's calorie goal: the sum of the parts below (each rounded). */
  kcal: number;
  /** Null when the goal is a fixed number. */
  bmr: number | null;
  baseline: number | null;
  exercise: number;
  adjustment: number;
  /** The weight the BMR was worked out from. */
  weight: number | null;
  mode: "tdee" | "fixed";
}

export type GoalResult =
  | { ok: true; goal: Goal }
  | { ok: false; missing: ("age" | "height" | "weight" | "calories")[] };

/** The calorie goal of `date`, or what is still missing to work it out. */
export function calorieGoal(settings: NutritionSettings | null, days: NutritionDay[], date: string): GoalResult {
  const s = settings ?? DEFAULT_SETTINGS;
  const burned = s.add_exercise ? Math.round(days.find((d) => d.date === date)?.burned ?? 0) : 0;

  if (s.goal_mode === "fixed") {
    if (s.fixed_kcal == null) return { ok: false, missing: ["calories"] };
    return { ok: true, goal: { kcal: Math.round(s.fixed_kcal) + burned, bmr: null, baseline: null, exercise: burned, adjustment: 0, weight: null, mode: "fixed" } };
  }

  const weight = weightOn(days, date);
  const missing: ("age" | "height" | "weight")[] = [];
  if (s.age == null) missing.push("age");
  if (s.height_cm == null) missing.push("height");
  if (weight == null) missing.push("weight");
  if (missing.length || s.age == null || s.height_cm == null || weight == null) return { ok: false, missing };

  const bmr = bmrMifflin(s.sex, weight, s.height_cm, s.age);
  const factor = ACTIVITY_LEVELS.find((l) => l.id === s.activity)?.factor ?? 0;
  const baseline = Math.round(s.activity === "custom" ? (s.activity_custom_kcal ?? 0) : bmr * factor);
  const bmrRounded = Math.round(bmr);
  const adjustment = Math.round(s.adjustment_kcal);
  return {
    ok: true,
    goal: { kcal: bmrRounded + baseline + burned + adjustment, bmr: bmrRounded, baseline, exercise: burned, adjustment, weight, mode: "tdee" },
  };
}

/** Calories a day's macros add up to (4 / 4 / 9 per gram), or null when none is entered. */
export function kcalFromMacros(d: { protein?: number | null; carbs?: number | null; fat?: number | null }): number | null {
  if (d.protein == null && d.carbs == null && d.fat == null) return null;
  return Math.round((d.protein ?? 0) * KCAL_PER_G.protein + (d.carbs ?? 0) * KCAL_PER_G.carbs + (d.fat ?? 0) * KCAL_PER_G.fat);
}

export interface Average {
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  /** Days with calories logged that the average is over. */
  days: number;
}

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** The calendar day `n` days before `iso` (`YYYY-MM-DD`, UTC arithmetic so daylight saving can't shift it). */
export function daysBefore(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
}

/** Average intake over the `n` calendar days ending on `endDate`, counting only days with calories logged. */
export function averageIntake(days: NutritionDay[], endDate: string, n: number): Average | null {
  const from = daysBefore(endDate, n - 1);
  const logged = days.filter((d) => d.date >= from && d.date <= endDate && d.kcal != null);
  if (!logged.length) return null;
  return {
    kcal: mean(logged.map((d) => d.kcal as number)),
    protein: mean(logged.map((d) => d.protein ?? 0)),
    carbs: mean(logged.map((d) => d.carbs ?? 0)),
    fat: mean(logged.map((d) => d.fat ?? 0)),
    days: logged.length,
  };
}

/** Whole-number text with thousands separators, e.g. 2,450. */
export const fmtInt = (n: number): string => Math.round(n).toLocaleString("en-US");

/** Weight to one decimal, e.g. 74.5. */
export const fmtWeight = (kg: number): string => (Math.round(kg * 10) / 10).toString();
