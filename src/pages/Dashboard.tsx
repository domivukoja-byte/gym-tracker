import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Play, Trophy, Utensils } from "lucide-react";
import type { MuscleGroup } from "../lib/types";
import { useData, useSessions } from "../state/store";
import { e1rmRecords, e1rmSeries, fmtDate, pickChartExercise, fmtKg, groupSplit, heatLevel, personalRecords, todayISO, trainingCalendar } from "../lib/fitness";

const AXIS = { stroke: "#78716c", fontSize: 11 };
const tooltipStyle = {
  contentStyle: {
    background: "#171412",
    border: "1px solid #2b2520",
    borderRadius: 10,
    fontSize: 12,
    color: "#e7e5e4",
  },
  labelStyle: { color: "#a8a29e" },
};

export default function Dashboard() {
  const { data } = useData();
  const sessions = useSessions();
  // The exercise picked for the e1RM chart is remembered on this device, per account.
  const choiceKey = `gt:e1rm-chart:${data?.user?.username ?? ""}`;
  const [exId, setExId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(choiceKey);
    } catch {
      return null;
    }
  });
  const chooseExercise = (id: string) => {
    setExId(id);
    try {
      localStorage.setItem(choiceKey, id);
    } catch {
      /* storage can be blocked; the choice then lasts until the page is left */
    }
  };

  const today = todayISO();
  const exercises = data?.exercises ?? [];

  const loggedToday = useMemo(() => sessions.some((s) => s.date === today), [sessions, today]);

  const calendar = useMemo(() => trainingCalendar(sessions, today, exercises), [sessions, today, exercises]);
  const calendarSessionCount = calendar.flat().filter((d) => d && d.volume > 0).length;
  const monthLabels = useMemo(
    () =>
      calendar.map((week, wi) => {
        const first = week.find(Boolean);
        if (!first) return "";
        const prev = wi > 0 ? calendar[wi - 1].find(Boolean) : null;
        const month = (d: string) => d.slice(5, 7);
        return !prev || month(prev.date) !== month(first.date) ? fmtDate(first.date, { month: "short" }) : "";
      }),
    [calendar],
  );

  const prs = useMemo(() => personalRecords(sessions, exercises), [sessions, exercises]);
  const recentPrs = useMemo(
    () => [...prs.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 6),
    [prs],
  );

  // charted exercise: your pick, else Bench, else the one with the most logged sessions
  const chartEx = useMemo(() => pickChartExercise(exercises, sessions, exId), [exercises, sessions, exId]);

  const e1rmPoints = useMemo(
    () => (chartEx ? e1rmRecords(e1rmSeries(sessions, chartEx)) : []),
    [sessions, chartEx],
  );

  const split = useMemo(() => {
    const last = sessions.length ? sessions[sessions.length - 1].date : today;
    return groupSplit(sessions, exercises, 30, last);
  }, [sessions, exercises, today]);
  const splitTotal = split.PUSH + split.PULL + split.LEGS || 1;

  return (
    <div className="space-y-4">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-white">Dashboard</h1>
          <p className="text-sm text-stone-500">{fmtDate(today, { weekday: "long", day: "numeric", month: "long" })}</p>
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Link className="btn-ghost" to="/nutrition">
            <Utensils className="h-4 w-4" />
            Nutrition
          </Link>
          <Link className="btn-primary" to="/log">
            <Play className="h-4 w-4" />
            {loggedToday ? "Continue workout" : "Start workout"}
          </Link>
        </div>
      </header>

      {/* Calendar (weeks start on Monday) */}
      <section className="card p-4">
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-white">Training calendar</h2>
          <span className="text-[11px] text-stone-500">{calendarSessionCount} sessions · last 12 weeks</span>
        </div>
        <div className="overflow-x-auto pb-1">
          <div className="flex min-w-max gap-[3px]">
            <div className="mr-1 flex flex-col gap-[3px] pt-[18px] text-[9px] text-stone-600">
              {["Mon", "", "Wed", "", "Fri", "", ""].map((d, i) => (
                <span key={i} className="h-5 w-7 pr-1 text-right leading-5">
                  {d}
                </span>
              ))}
            </div>
            {calendar.map((week, wi) => (
              <div key={wi} className="flex flex-col gap-[3px]">
                <div className="h-4 text-center text-[9px] font-medium leading-4 text-stone-500">{monthLabels[wi]}</div>
                {week.map((day, di) =>
                  day ? (
                    <div
                      key={day.date}
                      title={`${fmtDate(day.date, { weekday: "short", day: "numeric", month: "short" })} — ${
                        day.volume > 0
                          ? `${day.groups.length ? day.groups.map(groupLabel).join(" + ") + " · " : ""}${fmtKg(day.volume)}`
                          : "rest"
                      }`}
                      className={`h-5 w-5 rounded-[4px] text-center text-[9px] font-medium leading-5 tabular-nums ${
                        day.volume > 0 ? "text-white [text-shadow:0_1px_2px_rgba(0,0,0,0.7)]" : "bg-white/[0.04] text-stone-600"
                      }`}
                      style={day.volume > 0 ? { background: dayBackground(day.groups, heatLevel(day.volume)) } : undefined}
                    >
                      {Number(day.date.slice(8))}
                    </div>
                  ) : (
                    <div key={`x-${wi}-${di}`} className="h-5 w-5" />
                  ),
                )}
              </div>
            ))}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-stone-500">
          {GROUPS.map((g) => (
            <span key={g} className="flex items-center gap-1">
              <span className="h-3 w-3 rounded-[3px]" style={{ background: dayBackground([g], 0.85) }} />
              {groupLabel(g)}
            </span>
          ))}
          <span className="flex items-center gap-1">
            <span className="h-3 w-3 rounded-[3px]" style={{ background: dayBackground(["PULL", "LEGS"], 0.85) }} />
            two in one day
          </span>
        </div>
        <div className="mt-1.5 flex items-center gap-1.5 text-[10px] text-stone-500">
          lighter
          {[0.3, 0.5, 0.7, 0.95].map((a) => (
            <span key={a} className="h-3 w-3 rounded-[3px]" style={{ background: `rgba(231,229,228,${a * 0.8})` }} />
          ))}
          heavier day
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-5">
        {/* e1RM trend */}
        <section className="card p-4 lg:col-span-3">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">
              Estimated 1RM trend <span className="font-normal text-stone-500">· new highs only</span>
            </h2>
            <select
              className="field max-w-[190px] truncate"
              value={chartEx?.id ?? ""}
              onChange={(e) => chooseExercise(e.target.value)}
            >
              {exercises.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </div>
          {e1rmPoints.length === 0 ? (
            <Empty text="No data yet for this exercise." />
          ) : (
            <div className="h-52">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={e1rmPoints} margin={{ top: 5, right: 8, bottom: 0, left: -18 }}>
                  <CartesianGrid stroke="#2b2520" vertical={false} />
                  <XAxis
                    dataKey="date"
                    tickFormatter={(d: string) => fmtDate(d, { day: "numeric", month: "short" })}
                    tick={AXIS}
                    axisLine={false}
                    tickLine={false}
                    minTickGap={28}
                  />
                  <YAxis tick={AXIS} axisLine={false} tickLine={false} width={44} domain={["auto", "auto"]} />
                  <Tooltip
                    {...tooltipStyle}
                    formatter={(v) => [`${Math.round(Number(v))} kg`, "e1RM"]}
                    labelFormatter={(l) => fmtDate(String(l))}
                  />
                  <Line
                    type="monotone"
                    dataKey="e1rm"
                    stroke="#fbbf24"
                    strokeWidth={2}
                    dot={{ r: 3, fill: "#fbbf24", strokeWidth: 0 }}
                    activeDot={{ r: 5 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>

        {/* Recent PRs */}
        <section className="card p-4 lg:col-span-2">
          <h2 className="mb-3 text-sm font-semibold text-white">Recent records</h2>
          {recentPrs.length === 0 ? (
            <Empty text="Log a few sessions to earn badges." />
          ) : (
            <ul className="space-y-2">
              {recentPrs.map((pr) => {
                const ex = exercises.find((e) => e.id === pr.exerciseId);
                return (
                  <li key={pr.exerciseId} className="flex items-center gap-3 rounded-lg border border-line bg-black/20 px-3 py-2">
                    <Trophy className="h-4 w-4 shrink-0 text-amber-400" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-stone-200">{ex?.name ?? pr.exerciseId}</div>
                      <div className="text-[11px] text-stone-500">
                        {pr.weight} kg × {pr.reps} → <span className="text-amber-400">{Math.round(pr.e1rm)} kg</span> e1RM
                      </div>
                    </div>
                    <span className="shrink-0 text-[11px] text-stone-500">{fmtDate(pr.date, { day: "numeric", month: "short" })}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      {/* Group split */}
      <section className="card p-4">
        <h2 className="mb-1 text-sm font-semibold text-white">Muscle split · 30 days</h2>
        <p className="mb-4 text-[11px] text-stone-500">share of total lifted volume</p>
        <div className="space-y-4">
          {(["PUSH", "PULL", "LEGS"] as const).map((g) => {
            const v = split[g];
            const pct = Math.round((v / splitTotal) * 100);
            return (
              <div key={g}>
                <div className="mb-1 flex justify-between text-xs">
                  <span className="font-medium text-stone-300">{g}</span>
                  <span className="text-stone-500">
                    {fmtKg(v)} · {pct}%
                  </span>
                </div>
                <div className="h-2.5 overflow-hidden rounded-full bg-white/5">
                  <div className="h-full rounded-full" style={{ width: `${pct}%`, background: GROUP_HEX[g] }} />
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="flex h-24 items-center justify-center text-sm text-stone-600">{text}</div>;
}

const GROUPS: MuscleGroup[] = ["PUSH", "PULL", "LEGS"];

/** Dark blue, dark green and amber: the muscle-split bars and the calendar share them (and the tags match). */
const GROUP_HEX: Record<MuscleGroup, string> = { PUSH: "#2f5fc9", PULL: "#2f8f5b", LEGS: "#f59e0b" };
/** For a day whose exercises have no known group: neutral, so it can't be mistaken for Legs. */
const UNKNOWN_HEX = "#a8a29e";

const groupLabel = (g: MuscleGroup): string => g[0] + g.slice(1).toLowerCase();

const rgba = (hex: string, alpha: number): string => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
};

/**
 * A calendar cell's fill: the colour of the muscle group trained (side by side on a diagonal when a
 * day had several), drawn brighter the heavier the day was.
 */
function dayBackground(groups: MuscleGroup[], alpha: number): string {
  const colors = groups.length ? groups.map((g) => GROUP_HEX[g]) : [UNKNOWN_HEX];
  if (colors.length === 1) return rgba(colors[0], alpha);
  const step = 100 / colors.length;
  const stops = colors.map((c, i) => `${rgba(c, alpha)} ${(i * step).toFixed(1)}% ${((i + 1) * step).toFixed(1)}%`);
  return `linear-gradient(135deg, ${stops.join(", ")})`;
}
