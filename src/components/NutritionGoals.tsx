import { useEffect, useMemo, useState } from "react";
import { Check } from "lucide-react";
import { useData, useNutrition } from "../state/store";
import { ACTIVITY_LEVELS, DEFAULT_SETTINGS, calorieGoal, fmtInt } from "../lib/nutrition";
import { todayISO } from "../lib/fitness";
import type { ActivityLevel, NutritionSettings } from "../lib/types";

/** A number from an input's text: empty is null, anything unreadable is NaN. */
const toNum = (t: string): number | null => {
  const s = t.trim().replace(",", ".");
  return s === "" ? null : Number(s);
};

const text = (n: number | null | undefined): string => (n == null ? "" : String(n));

interface Form {
  sex: "male" | "female";
  age: string;
  height: string;
  activity: ActivityLevel;
  custom: string;
  mode: "tdee" | "fixed";
  adjustment: string;
  fixed: string;
  addExercise: boolean;
  protein: string;
  carbs: string;
  fat: string;
}

const toForm = (s: NutritionSettings): Form => ({
  sex: s.sex,
  age: text(s.age),
  height: text(s.height_cm),
  activity: s.activity,
  custom: text(s.activity_custom_kcal),
  mode: s.goal_mode,
  adjustment: s.adjustment_kcal ? String(s.adjustment_kcal) : "",
  fixed: text(s.fixed_kcal),
  addExercise: s.add_exercise,
  protein: text(s.protein_g),
  carbs: text(s.carbs_g),
  fat: text(s.fat_g),
});

/** The form as settings, or what is wrong with it. */
function toSettings(f: Form): { ok: true; settings: NutritionSettings } | { ok: false; error: string } {
  const n = (t: string) => toNum(t);
  const fields = { age: n(f.age), height: n(f.height), custom: n(f.custom), adjustment: n(f.adjustment), fixed: n(f.fixed), protein: n(f.protein), carbs: n(f.carbs), fat: n(f.fat) };
  if (Object.values(fields).some((v) => v !== null && !Number.isFinite(v))) return { ok: false, error: "Numbers only, please." };
  return {
    ok: true,
    settings: {
      id: "goals",
      sex: f.sex,
      age: fields.age,
      height_cm: fields.height,
      activity: f.activity,
      activity_custom_kcal: fields.custom,
      goal_mode: f.mode,
      adjustment_kcal: fields.adjustment ?? 0,
      fixed_kcal: fields.fixed,
      add_exercise: f.addExercise,
      protein_g: fields.protein,
      carbs_g: fields.carbs,
      fat_g: fields.fat,
    },
  };
}

const MISSING_LABEL = { age: "your age", height: "your height", weight: "a weigh-in", calories: "a calorie goal" } as const;

/** Goals and what the calorie goal is worked out from, with a live look at today's numbers. */
export default function NutritionGoals() {
  const { saveNutritionSettings } = useData();
  const { days, settings } = useNutrition();
  const [form, setForm] = useState<Form>(() => toForm(settings ?? DEFAULT_SETTINGS));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Follow the stored goals when they change from elsewhere (a reload, the other device after a sync).
  const stored = JSON.stringify(settings);
  useEffect(() => {
    setForm(toForm(settings ?? DEFAULT_SETTINGS));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored]);

  const draft = useMemo(() => {
    const r = toSettings(form);
    return r.ok ? r.settings : null;
  }, [form]);
  const today = todayISO();
  const preview = draft ? calorieGoal(draft, days, today) : null;
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings ?? DEFAULT_SETTINGS);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    setSaved(false);
    setError(null);
    setForm((f) => ({ ...f, [key]: value }));
  };

  const save = async () => {
    const r = toSettings(form);
    if (!r.ok) return setError(r.error);
    setBusy(true);
    setError(null);
    try {
      await saveNutritionSettings(r.settings);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save.");
    } finally {
      setBusy(false);
    }
  };

  const level = ACTIVITY_LEVELS.find((l) => l.id === form.activity);
  const num = "field w-full tabular-nums";

  return (
    <section className="card p-4">
      <h2 className="text-sm font-semibold text-white">Goals</h2>
      <p className="mb-3 text-xs text-stone-500">
        Your calorie goal is worked out from your weight (BMR, the way Cronometer does it) plus how active you are, and goes up on days you exercise.
      </p>

      <div className="mb-3 flex gap-2">
        {(["tdee", "fixed"] as const).map((m) => (
          <button
            key={m}
            className={`chip px-3 py-1.5 ${form.mode === m ? "border-amber-500/60 bg-amber-500/15 text-amber-300" : "border-line text-stone-500"}`}
            onClick={() => set("mode", m)}
          >
            {m === "tdee" ? "From my weight" : "Fixed number"}
          </button>
        ))}
      </div>

      {form.mode === "tdee" ? (
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <div>
              <span className="mb-1 block text-xs text-stone-500">Sex</span>
              <select className={num} value={form.sex} onChange={(e) => set("sex", e.target.value as "male" | "female")}>
                <option value="male">Male</option>
                <option value="female">Female</option>
              </select>
            </div>
            <label>
              <span className="mb-1 block text-xs text-stone-500">Age</span>
              <input className={num} inputMode="numeric" value={form.age} onChange={(e) => set("age", e.target.value)} placeholder="years" />
            </label>
            <label>
              <span className="mb-1 block text-xs text-stone-500">Height</span>
              <input className={num} inputMode="decimal" value={form.height} onChange={(e) => set("height", e.target.value)} placeholder="cm" />
            </label>
          </div>

          <div>
            <span className="mb-1 block text-xs text-stone-500">Baseline activity</span>
            <select className="field w-full" value={form.activity} onChange={(e) => set("activity", e.target.value as ActivityLevel)}>
              {ACTIVITY_LEVELS.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </select>
            <p className="mt-1 text-[11px] text-stone-500">{level?.hint}. Exercise is added on top, so pick what your ordinary days look like.</p>
          </div>

          {form.activity === "custom" && (
            <label className="block">
              <span className="mb-1 block text-xs text-stone-500">Activity calories per day</span>
              <input className={num} inputMode="numeric" value={form.custom} onChange={(e) => set("custom", e.target.value)} placeholder="kcal" />
            </label>
          )}

          <label className="block">
            <span className="mb-1 block text-xs text-stone-500">Adjustment (negative to cut, positive to bulk)</span>
            <input className={num} inputMode="numeric" value={form.adjustment} onChange={(e) => set("adjustment", e.target.value)} placeholder="0 kcal" />
          </label>
        </div>
      ) : (
        <label className="block">
          <span className="mb-1 block text-xs text-stone-500">Daily calories</span>
          <input className={num} inputMode="numeric" value={form.fixed} onChange={(e) => set("fixed", e.target.value)} placeholder="kcal" />
        </label>
      )}

      <label className="mt-3 flex items-center gap-2 text-xs text-stone-300">
        <input type="checkbox" checked={form.addExercise} onChange={(e) => set("addExercise", e.target.checked)} className="h-4 w-4 accent-amber-500" />
        Add the calories burned by exercise to that day's goal
      </label>

      <div className="mt-4">
        <span className="mb-1 block text-xs text-stone-500">Macro goals (grams per day)</span>
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              ["protein", "Protein"],
              ["carbs", "Carbs"],
              ["fat", "Fat"],
            ] as const
          ).map(([key, label]) => (
            <label key={key}>
              <span className="mb-1 block text-[11px] text-stone-500">{label}</span>
              <input className={num} inputMode="numeric" value={form[key]} onChange={(e) => set(key, e.target.value)} placeholder="g" />
            </label>
          ))}
        </div>
      </div>

      <div className="mt-4 rounded-lg border border-line bg-black/20 px-3 py-2 text-xs">
        <div className="mb-0.5 text-[11px] uppercase tracking-wide text-stone-500">Today with these settings</div>
        {!preview ? (
          <span className="text-red-300">Fix the numbers above first.</span>
        ) : preview.ok ? (
          <span className="text-stone-300">
            <span className="font-semibold text-amber-300">{fmtInt(preview.goal.kcal)} kcal</span>
            {preview.goal.mode === "tdee"
              ? ` = BMR ${fmtInt(preview.goal.bmr ?? 0)} (at ${preview.goal.weight} kg) + activity ${fmtInt(preview.goal.baseline ?? 0)}` +
                (preview.goal.exercise ? ` + exercise ${fmtInt(preview.goal.exercise)}` : "") +
                (preview.goal.adjustment ? ` ${preview.goal.adjustment > 0 ? "+" : "−"} ${fmtInt(Math.abs(preview.goal.adjustment))} adjustment` : "")
              : preview.goal.exercise
                ? ` = fixed + exercise ${fmtInt(preview.goal.exercise)}`
                : " (fixed)"}
          </span>
        ) : (
          <span className="text-stone-400">Still needed: {preview.missing.map((m) => MISSING_LABEL[m]).join(", ")}.</span>
        )}
      </div>

      <div className="mt-4 flex items-center gap-3">
        <button className="btn-primary" onClick={() => void save()} disabled={busy || !dirty}>
          {busy ? "Saving…" : "Save goals"}
        </button>
        {saved && !dirty && (
          <span className="flex items-center gap-1 text-xs text-emerald-300">
            <Check className="h-3.5 w-3.5" /> Saved
          </span>
        )}
        {error && <span className="text-xs text-red-300">{error}</span>}
      </div>
    </section>
  );
}
