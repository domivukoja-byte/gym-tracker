import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Bar, CartesianGrid, ComposedChart, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ArrowLeft, Check, ChevronLeft, ChevronRight } from "lucide-react";
import { useData, useNutrition } from "../state/store";
import { addDays, fmtDate, todayISO } from "../lib/fitness";
import { averageIntake, calorieGoal, daysBefore, fmtInt, fmtWeight, kcalFromMacros, weightOn } from "../lib/nutrition";
import type { NutritionDay } from "../lib/types";
import NutritionGoals from "../components/NutritionGoals";
import CronometerImport from "../components/CronometerImport";

const AXIS = { stroke: "#78716c", fontSize: 11 };
const tooltipStyle = {
  contentStyle: { background: "#171412", border: "1px solid #2b2520", borderRadius: 10, fontSize: 12, color: "#e7e5e4" },
  labelStyle: { color: "#a8a29e" },
};

const MACROS = [
  { key: "protein", label: "Protein", color: "#60a5fa", goal: "protein_g" },
  { key: "carbs", label: "Carbs", color: "#fbbf24", goal: "carbs_g" },
  { key: "fat", label: "Fat", color: "#f472b6", goal: "fat_g" },
] as const;

const RANGES = [
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 0, label: "All" },
] as const;

type Fields = { kcal: string; protein: string; carbs: string; fat: string; weight: string };

const text = (n: number | undefined): string => (n === undefined ? "" : String(n));
const fromDay = (d: NutritionDay | null): Fields => ({ kcal: text(d?.kcal), protein: text(d?.protein), carbs: text(d?.carbs), fat: text(d?.fat), weight: text(d?.weight) });

/** A number from an input's text: empty is null, anything unreadable is NaN. */
const toNum = (t: string): number | null => {
  const s = t.trim().replace(",", ".");
  return s === "" ? null : Number(s);
};

const shortDate = (iso: string) => fmtDate(iso, { day: "numeric", month: "short" });

export default function Nutrition() {
  const { saveNutritionDay } = useData();
  const { days, settings } = useNutrition();
  const today = todayISO();
  const [date, setDate] = useState(today);
  const [range, setRange] = useState<number>(30);
  const [shown, setShown] = useState(14);

  const day = useMemo(() => days.find((d) => d.date === date) ?? null, [days, date]);
  const goal = useMemo(() => calorieGoal(settings, days, date), [settings, days, date]);

  /* ---- the form for the selected day ---- */
  const stored = fromDay(day);
  const storedKey = JSON.stringify(stored);
  const [fields, setFields] = useState<Fields>(stored);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setFields(JSON.parse(storedKey) as Fields);
    setSaved(false);
    setError(null);
  }, [date, storedKey]);
  const dirty = JSON.stringify(fields) !== storedKey;

  const edit = (key: keyof Fields, value: string) => {
    setSaved(false);
    setError(null);
    setFields((f) => ({ ...f, [key]: value }));
  };

  const submit = async (clear: boolean) => {
    const parsed = Object.fromEntries((Object.keys(fields) as (keyof Fields)[]).map((k) => [k, clear ? null : toNum(fields[k])])) as Record<keyof Fields, number | null>;
    if (Object.values(parsed).some((v) => v !== null && !Number.isFinite(v))) return setError("Numbers only, please.");
    setBusy(true);
    setError(null);
    try {
      await saveNutritionDay(date, parsed);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save.");
    } finally {
      setBusy(false);
    }
  };

  const fromMacros = fields.kcal.trim() === "" ? kcalFromMacros({ protein: toNum(fields.protein), carbs: toNum(fields.carbs), fat: toNum(fields.fat) }) : null;
  const hasManual = !!day && (day.kcal != null || day.protein != null || day.carbs != null || day.fat != null || day.weight != null);

  /* ---- numbers shown for the selected day ---- */
  const logged = day?.kcal;
  const goalKcal = goal.ok ? goal.goal.kcal : null;
  const pct = logged != null && goalKcal ? Math.min(100, Math.round((logged / goalKcal) * 100)) : 0;

  /* ---- averages and charts, relative to the latest day with data (not today) ---- */
  const lastKcalDate = useMemo(() => days.filter((d) => d.kcal != null).reduce<string | null>((m, d) => (m === null || d.date > m ? d.date : m), null), [days]);
  const average = useMemo(() => (lastKcalDate ? averageIntake(days, lastKcalDate, 7) : null), [days, lastKcalDate]);

  const cutoff = (dates: string[]): string => {
    if (range === 0 || !dates.length) return "0000-00-00";
    return daysBefore(dates.reduce((m, d) => (d > m ? d : m), dates[0]), range - 1);
  };
  const calorieData = useMemo(() => {
    const rows = days.filter((d) => d.kcal != null);
    const from = cutoff(rows.map((d) => d.date));
    return rows
      .filter((d) => d.date >= from)
      .map((d) => {
        const g = calorieGoal(settings, days, d.date);
        return { date: d.date, kcal: d.kcal as number, goal: g.ok ? g.goal.kcal : undefined };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, settings, range]);
  const weightData = useMemo(() => {
    const rows = days.filter((d) => d.weight != null);
    const from = cutoff(rows.map((d) => d.date));
    return rows.filter((d) => d.date >= from).map((d) => ({ date: d.date, weight: d.weight as number }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, range]);
  const weightChange = weightData.length > 1 ? weightData[weightData.length - 1].weight - weightData[0].weight : null;

  const history = useMemo(() => days.filter((d) => d.kcal != null).sort((a, b) => b.date.localeCompare(a.date)), [days]);
  const currentWeight = weightOn(days, today);

  const goalLine = goal.ok
    ? goal.goal.mode === "tdee"
      ? `BMR ${fmtInt(goal.goal.bmr ?? 0)} + activity ${fmtInt(goal.goal.baseline ?? 0)}` +
        (goal.goal.exercise ? ` + exercise ${fmtInt(goal.goal.exercise)}` : "") +
        (goal.goal.adjustment ? ` ${goal.goal.adjustment > 0 ? "+" : "−"} ${fmtInt(Math.abs(goal.goal.adjustment))}` : "") +
        ` · at ${fmtWeight(goal.goal.weight ?? 0)} kg`
      : goal.goal.exercise
        ? `fixed goal + exercise ${fmtInt(goal.goal.exercise)}`
        : "fixed goal"
    : null;
  const needs = !goal.ok ? goal.missing.map((m) => ({ age: "your age", height: "your height", weight: "a weigh-in", calories: "a calorie goal" })[m]) : [];

  return (
    <div className="space-y-4">
      <header>
        <Link to="/" className="mb-1 inline-flex items-center gap-1 text-xs text-stone-500 hover:text-stone-300">
          <ArrowLeft className="h-3.5 w-3.5" /> Dashboard
        </Link>
        <h1 className="text-xl font-bold text-white">Nutrition</h1>
        <p className="text-sm text-stone-500">
          Calories, macros and weight{currentWeight != null ? ` · ${fmtWeight(currentWeight)} kg` : ""}
        </p>
      </header>

      {/* The selected day */}
      <section className="card p-4">
        <div className="mb-3 flex items-center gap-2">
          <button className="btn-ghost px-2" aria-label="Previous day" onClick={() => setDate(addDays(date, -1))}>
            <ChevronLeft className="h-4 w-4" />
          </button>
          <input
            type="date"
            className="field min-w-0 flex-1 text-center"
            value={date}
            max={today}
            onChange={(e) => e.target.value && setDate(e.target.value)}
          />
          <button className="btn-ghost px-2" aria-label="Next day" disabled={date >= today} onClick={() => setDate(addDays(date, 1))}>
            <ChevronRight className="h-4 w-4" />
          </button>
          {date !== today && (
            <button className="btn-ghost" onClick={() => setDate(today)}>
              Today
            </button>
          )}
        </div>

        <div className="mb-1 flex items-baseline justify-between gap-2">
          <div className="text-2xl font-bold tabular-nums text-white">
            {logged != null ? fmtInt(logged) : "—"}
            <span className="ml-1 text-sm font-normal text-stone-500">kcal{goalKcal != null ? ` of ${fmtInt(goalKcal)}` : ""}</span>
          </div>
          {logged != null && goalKcal != null && (
            <div className={`text-xs tabular-nums ${logged > goalKcal ? "text-red-300" : "text-emerald-300"}`}>
              {logged > goalKcal ? `${fmtInt(logged - goalKcal)} over` : `${fmtInt(goalKcal - logged)} left`}
            </div>
          )}
        </div>
        {goalKcal != null && (
          <div className="h-2.5 overflow-hidden rounded-full bg-white/5">
            <div className={`h-full rounded-full ${logged != null && logged > goalKcal ? "bg-red-400" : "bg-amber-400"}`} style={{ width: `${pct}%` }} />
          </div>
        )}
        <p className="mt-1.5 text-[11px] text-stone-500">
          {goalLine ?? `Set ${needs.join(" and ")} in Goals below to get a calorie goal.`}
        </p>

        <div className="mt-4 space-y-3">
          {MACROS.map((m) => {
            const value = day?.[m.key] ?? 0;
            const g = settings?.[m.goal] ?? null;
            return (
              <div key={m.key}>
                <div className="mb-1 flex justify-between text-xs">
                  <span className="font-medium text-stone-300">{m.label}</span>
                  <span className="tabular-nums text-stone-500">
                    {fmtInt(value)} g{g != null ? ` of ${fmtInt(g)} g` : ""}
                  </span>
                </div>
                {g != null && g > 0 && (
                  <div className="h-2 overflow-hidden rounded-full bg-white/5">
                    <div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.round((value / g) * 100))}%`, background: m.color }} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Typing a day in */}
      <section className="card p-4">
        <h2 className="mb-3 text-sm font-semibold text-white">Log {date === today ? "today" : fmtDate(date, { day: "numeric", month: "long" })}</h2>
        <div className="grid grid-cols-2 gap-3">
          {(
            [
              ["kcal", "Calories", "kcal"],
              ["weight", "Body weight", "kg"],
              ["protein", "Protein", "g"],
              ["carbs", "Carbs", "g"],
              ["fat", "Fat", "g"],
            ] as const
          ).map(([key, label, unit]) => (
            <label key={key} className="block">
              <span className="mb-1 block text-xs text-stone-500">{label}</span>
              <input
                className="field w-full tabular-nums"
                inputMode="decimal"
                value={fields[key]}
                onChange={(e) => edit(key, e.target.value)}
                placeholder={unit}
              />
            </label>
          ))}
        </div>
        {fromMacros != null && fromMacros > 0 && (
          <p className="mt-2 text-[11px] text-stone-500">
            ≈ {fmtInt(fromMacros)} kcal from these macros{" "}
            <button className="text-amber-300 underline-offset-2 hover:underline" onClick={() => edit("kcal", String(fromMacros))}>
              use it
            </button>
          </p>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button className="btn-primary" disabled={busy || !dirty} onClick={() => void submit(false)}>
            {busy ? "Saving…" : "Save day"}
          </button>
          {hasManual && (
            <button className="btn-ghost" disabled={busy} onClick={() => void submit(true)}>
              Clear day
            </button>
          )}
          {saved && !dirty && (
            <span className="flex items-center gap-1 text-xs text-emerald-300">
              <Check className="h-3.5 w-3.5" /> Saved
            </span>
          )}
          {error && <span className="text-xs text-red-300">{error}</span>}
        </div>
      </section>

      {/* Trends */}
      <section className="card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white">Trends</h2>
          <div className="flex gap-1.5">
            {RANGES.map((r) => (
              <button
                key={r.days}
                className={`chip px-2.5 py-1 ${range === r.days ? "border-amber-500/60 bg-amber-500/15 text-amber-300" : "border-line text-stone-500"}`}
                onClick={() => setRange(r.days)}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>

        {average && lastKcalDate && (
          <p className="mb-3 text-xs text-stone-400">
            <span className="text-stone-500">Average, 7 days to {shortDate(lastKcalDate)}:</span>{" "}
            <span className="font-semibold text-stone-200">{fmtInt(average.kcal)} kcal</span> · P {fmtInt(average.protein)} · C {fmtInt(average.carbs)} · F {fmtInt(average.fat)}
            <span className="text-stone-600"> ({average.days} of 7 days logged)</span>
          </p>
        )}

        <h3 className="mb-1 text-xs font-medium text-stone-400">Calories{calorieData.some((d) => d.goal != null) ? " and goal" : ""}</h3>
        {calorieData.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-600">No calories logged yet.</p>
        ) : (
          <div className="h-48">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={calorieData} margin={{ top: 5, right: 8, bottom: 0, left: -12 }}>
                <CartesianGrid stroke="#2b2520" vertical={false} />
                <XAxis dataKey="date" tickFormatter={shortDate} tick={AXIS} axisLine={false} tickLine={false} minTickGap={28} />
                <YAxis tick={AXIS} axisLine={false} tickLine={false} width={44} domain={[0, "auto"]} />
                <Tooltip
                  {...tooltipStyle}
                  formatter={(v, name) => [`${fmtInt(Number(v))} kcal`, name === "kcal" ? "Eaten" : "Goal"]}
                  labelFormatter={(l) => fmtDate(String(l))}
                />
                <Bar dataKey="kcal" fill="#fbbf24" fillOpacity={0.75} radius={[2, 2, 0, 0]} />
                <Line type="monotone" dataKey="goal" stroke="#e7e5e4" strokeWidth={1.5} strokeDasharray="4 3" dot={false} connectNulls />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        )}

        <h3 className="mb-1 mt-4 flex items-baseline justify-between text-xs font-medium text-stone-400">
          <span>Weight</span>
          {weightChange != null && (
            <span className="font-normal text-stone-500">
              {fmtWeight(weightData[0].weight)} → {fmtWeight(weightData[weightData.length - 1].weight)} kg ({weightChange > 0 ? "+" : weightChange < 0 ? "−" : ""}
              {fmtWeight(Math.abs(weightChange))})
            </span>
          )}
        </h3>
        {weightData.length === 0 ? (
          <p className="py-6 text-center text-xs text-stone-600">No weigh-ins yet.</p>
        ) : (
          <div className="h-44">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={weightData} margin={{ top: 5, right: 8, bottom: 0, left: -12 }}>
                <CartesianGrid stroke="#2b2520" vertical={false} />
                <XAxis dataKey="date" tickFormatter={shortDate} tick={AXIS} axisLine={false} tickLine={false} minTickGap={28} />
                <YAxis tick={AXIS} axisLine={false} tickLine={false} width={44} domain={["dataMin - 1", "dataMax + 1"]} tickFormatter={(v) => fmtWeight(Number(v))} />
                <Tooltip {...tooltipStyle} formatter={(v) => [`${fmtWeight(Number(v))} kg`, "Weight"]} labelFormatter={(l) => fmtDate(String(l))} />
                <Line type="monotone" dataKey="weight" stroke="#60a5fa" strokeWidth={2} dot={{ r: 3, fill: "#60a5fa", strokeWidth: 0 }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </section>

      {/* Recent days */}
      <section className="card p-4">
        <h2 className="mb-3 text-sm font-semibold text-white">Recent days</h2>
        {history.length === 0 ? (
          <p className="text-xs text-stone-600">Nothing logged yet — type a day in above or import from Cronometer below.</p>
        ) : (
          <ul className="space-y-1.5">
            {history.slice(0, shown).map((d) => {
              const g = calorieGoal(settings, days, d.date);
              const diff = g.ok && d.kcal != null ? d.kcal - g.goal.kcal : null;
              return (
                <li key={d.date}>
                  <button
                    className={`flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left ${d.date === date ? "border-amber-500/40 bg-amber-500/5" : "border-line bg-black/20 hover:bg-white/5"}`}
                    onClick={() => {
                      setDate(d.date);
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                  >
                    <div className="w-16 shrink-0 text-xs text-stone-400">{fmtDate(d.date, { day: "numeric", month: "short" })}</div>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium tabular-nums text-stone-200">{fmtInt(d.kcal ?? 0)} kcal</div>
                      <div className="text-[11px] tabular-nums text-stone-500">
                        P {fmtInt(d.protein ?? 0)} · C {fmtInt(d.carbs ?? 0)} · F {fmtInt(d.fat ?? 0)}
                        {d.weight != null ? ` · ${fmtWeight(d.weight)} kg` : ""}
                      </div>
                    </div>
                    {diff != null && (
                      <div className={`shrink-0 text-xs tabular-nums ${diff > 0 ? "text-red-300" : "text-emerald-300"}`}>
                        {diff > 0 ? "+" : diff < 0 ? "−" : ""}
                        {fmtInt(Math.abs(diff))}
                      </div>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {history.length > shown && (
          <button className="btn-ghost mt-3" onClick={() => setShown((n) => n + 14)}>
            Show more
          </button>
        )}
      </section>

      <NutritionGoals />
      <CronometerImport />
    </div>
  );
}
