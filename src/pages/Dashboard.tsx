import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { CalendarDays, Flame, Play, Trophy, Weight } from "lucide-react";
import { useData, useSessions } from "../state/store";
import type { Session } from "../lib/types";
import {
  currentStreak,
  e1rmSeries,
  fmtDate,
  fmtKg,
  groupSplit,
  personalRecords,
  todayISO,
  totalVolume,
  volumeSeries,
  workingSetCount,
} from "../lib/fitness";

const AXIS = { stroke: "#475569", fontSize: 11 };
const tooltipStyle = {
  contentStyle: {
    background: "#111823",
    border: "1px solid #1f2a3a",
    borderRadius: 10,
    fontSize: 12,
    color: "#e2e8f0",
  },
  labelStyle: { color: "#94a3b8" },
};

function StatCard({
  icon,
  label,
  value,
  sub,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <div className="card flex items-center gap-3 px-4 py-3.5">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-400">
        {icon}
      </div>
      <div className="min-w-0">
        <div className="truncate text-[11px] uppercase tracking-wide text-slate-500">{label}</div>
        <div className="text-lg font-bold text-white">{value}</div>
        {sub && <div className="truncate text-[11px] text-slate-500">{sub}</div>}
      </div>
    </div>
  );
}

export default function Dashboard() {
  const { data } = useData();
  const sessions = useSessions();
  const [exId, setExId] = useState<string | null>(null);

  const today = todayISO();
  const exercises = data?.exercises ?? [];

  const stats = useMemo(() => {
    const from = new Date(today + "T00:00:00");
    from.setDate(from.getDate() - 6);
    const fromStr = from.toISOString().slice(0, 10);
    const recent = sessions.filter((s) => s.date >= fromStr && s.date <= today);
    const volume = recent.reduce((n, s) => n + totalVolume(s), 0);
    const sets = recent.reduce((n, s) => n + workingSetCount(s), 0);
    return {
      count: recent.length,
      volume,
      sets,
      streak: currentStreak(sessions, today),
      lastDate: sessions.length ? sessions[sessions.length - 1].date : null,
      loggedToday: sessions.some((s) => s.date === today),
    };
  }, [sessions, today]);

  const prs = useMemo(() => personalRecords(sessions, exercises), [sessions, exercises]);
  const recentPrs = useMemo(
    () => [...prs.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 6),
    [prs],
  );

  // default charted exercise: the one with the most logged sessions
  const chartEx = useMemo(() => {
    if (!exercises.length) return null;
    const counts = new Map<string, number>();
    for (const s of sessions) for (const i of s.items) counts.set(i.exercise_id, (counts.get(i.exercise_id) ?? 0) + 1);
    const fallback = [...exercises].sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))[0];
    return exercises.find((e) => e.id === exId) ?? fallback;
  }, [exercises, sessions, exId]);

  const e1rmPoints = useMemo(
    () => (chartEx ? e1rmSeries(sessions, chartEx) : []),
    [sessions, chartEx],
  );

  const volPoints = useMemo(() => volumeSeries(sessions).slice(-14), [sessions]);

  const split = useMemo(() => {
    const last = sessions.length ? sessions[sessions.length - 1].date : today;
    return groupSplit(sessions, exercises, 30, last);
  }, [sessions, exercises, today]);
  const splitTotal = split.PUSH + split.PULL + split.LEGS || 1;

  const calendar = useMemo(() => buildCalendar(sessions, today), [sessions, today]);
  const calendarSessionCount = calendar.flat().filter((d) => d && d.volume > 0).length;
  const monthLabels = useMemo(
    () =>
      calendar.map((week, wi) => {
        const first = week.find(Boolean);
        if (!first) return "";
        const m = fmtDate(first.date, { month: "short" });
        const prev = wi > 0 ? calendar[wi - 1].find(Boolean) : null;
        return !prev || fmtDate(prev.date, { month: "short" }) !== m ? m : "";
      }),
    [calendar],
  );

  return (
    <div className="space-y-4">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-white">Dashboard</h1>
          <p className="text-sm text-slate-500">{fmtDate(today, { weekday: "long", day: "numeric", month: "long" })}</p>
        </div>
        <Link className="btn-primary" to="/log">
          <Play className="h-4 w-4" />
          {stats.loggedToday ? "Continue workout" : "Start workout"}
        </Link>
      </header>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatCard
          icon={<CalendarDays className="h-5 w-5" />}
          label="Sessions · 7 days"
          value={String(stats.count)}
          sub={stats.lastDate ? `last: ${fmtDate(stats.lastDate)}` : "no sessions yet"}
        />
        <StatCard icon={<Weight className="h-5 w-5" />} label="Volume · 7 days" value={fmtKg(stats.volume)} />
        <StatCard icon={<Trophy className="h-5 w-5" />} label="Working sets · 7 days" value={String(stats.sets)} />
        <StatCard icon={<Flame className="h-5 w-5" />} label="Streak" value={`${stats.streak} wk-days`} sub="consecutive training days" />
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        {/* e1RM trend */}
        <section className="card p-4 lg:col-span-3">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">Estimated 1RM trend</h2>
            <select
              className="field max-w-[190px] truncate"
              value={chartEx?.id ?? ""}
              onChange={(e) => setExId(e.target.value)}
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
                  <CartesianGrid stroke="#1f2a3a" vertical={false} />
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
                    stroke="#34d399"
                    strokeWidth={2}
                    dot={{ r: 3, fill: "#34d399", strokeWidth: 0 }}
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
                      <div className="truncate text-sm font-medium text-slate-200">{ex?.name ?? pr.exerciseId}</div>
                      <div className="text-[11px] text-slate-500">
                        {pr.weight} kg × {pr.reps} → <span className="text-emerald-400">{Math.round(pr.e1rm)} kg</span> e1RM
                      </div>
                    </div>
                    <span className="shrink-0 text-[11px] text-slate-500">{fmtDate(pr.date, { day: "numeric", month: "short" })}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        {/* Volume */}
        <section className="card p-4 lg:col-span-3">
          <h2 className="mb-3 text-sm font-semibold text-white">Session volume</h2>
          {volPoints.length === 0 ? (
            <Empty text="No sessions yet." />
          ) : (
            <div className="h-44">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={volPoints} margin={{ top: 5, right: 8, bottom: 0, left: -18 }}>
                  <defs>
                    <linearGradient id="vol" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#34d399" stopOpacity={0.5} />
                      <stop offset="100%" stopColor="#34d399" stopOpacity={0.05} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke="#1f2a3a" vertical={false} />
                  <XAxis
                    dataKey="date"
                    tickFormatter={(d: string) => fmtDate(d, { day: "numeric", month: "short" })}
                    tick={AXIS}
                    axisLine={false}
                    tickLine={false}
                    minTickGap={24}
                  />
                  <YAxis tick={AXIS} axisLine={false} tickLine={false} width={52} tickFormatter={(v: number) => fmtKg(v)} />
                  <Tooltip
                    {...tooltipStyle}
                    formatter={(v) => [fmtKg(Number(v)), "volume"]}
                    labelFormatter={(l) => fmtDate(String(l))}
                  />
                  <Area type="monotone" dataKey="volume" stroke="#34d399" strokeWidth={2} fill="url(#vol)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>

        {/* Group split */}
        <section className="card p-4 lg:col-span-2">
          <h2 className="mb-1 text-sm font-semibold text-white">Muscle split · 30 days</h2>
          <p className="mb-4 text-[11px] text-slate-500">share of total lifted volume</p>
          <div className="space-y-4">
            {(["PUSH", "PULL", "LEGS"] as const).map((g) => {
              const v = split[g];
              const pct = Math.round((v / splitTotal) * 100);
              const color = g === "PUSH" ? "bg-rose-400" : g === "PULL" ? "bg-sky-400" : "bg-emerald-400";
              return (
                <div key={g}>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-slate-300">{g}</span>
                    <span className="text-slate-500">
                      {fmtKg(v)} · {pct}%
                    </span>
                  </div>
                  <div className="h-2.5 overflow-hidden rounded-full bg-white/5">
                    <div className={`h-full rounded-full ${color}`} style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Calendar */}
      <section className="card p-4">
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-white">Training calendar</h2>
          <span className="text-[11px] text-slate-500">
            {calendarSessionCount} sessions · last 12 weeks
          </span>
        </div>
        <div className="overflow-x-auto pb-1">
          <div className="flex min-w-max gap-[3px]">
            <div className="mr-1 flex flex-col gap-[3px] pt-[18px] text-[9px] text-slate-600">
              {["Mon", "", "Wed", "", "Fri", "", ""].map((d, i) => (
                <span key={i} className="h-5 w-7 pr-1 text-right leading-5">
                  {d}
                </span>
              ))}
            </div>
            {calendar.map((week, wi) => (
              <div key={wi} className="flex flex-col gap-[3px]">
                <div className="h-4 text-center text-[9px] font-medium leading-4 text-slate-500">
                  {monthLabels[wi]}
                </div>
                {week.map((day) =>
                  day ? (
                    <div
                      key={day.date}
                      title={`${fmtDate(day.date, { weekday: "short", day: "numeric", month: "short" })} — ${
                        day.volume ? fmtKg(day.volume) : "rest"
                      }`}
                      className={`h-5 w-5 rounded-[4px] ${heatColor(day.volume)}`}
                    />
                  ) : (
                    <div key={`x-${wi}`} className="h-5 w-5" />
                  ),
                )}
              </div>
            ))}
          </div>
        </div>
        <div className="mt-3 flex items-center gap-1.5 text-[10px] text-slate-500">
          less
          {[0, 2500, 5000, 7500, 10000].map((v) => (
            <span key={v} className={`h-3 w-3 rounded-[3px] ${heatColor(v)}`} />
          ))}
          more
        </div>
      </section>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <div className="flex h-24 items-center justify-center text-sm text-slate-600">{text}</div>;
}

function heatColor(volume: number): string {
  if (volume <= 0) return "bg-white/[0.04]";
  if (volume < 2500) return "bg-emerald-500/30";
  if (volume < 5000) return "bg-emerald-500/50";
  if (volume < 7500) return "bg-emerald-500/70";
  return "bg-emerald-500/95";
}

/** Last 12 weeks, columns = weeks (Mon..Sun), aligned to the current week. */
function buildCalendar(sessions: Session[], today: string) {
  const vols = new Map(sessions.map((s) => [s.date, totalVolume(s)]));
  const end = new Date(today + "T00:00:00");
  const dow = (end.getDay() + 6) % 7; // Mon=0
  end.setDate(end.getDate() - dow); // move back to Monday of the current week
  const weeks: ({ date: string; volume: number } | null)[][] = [];
  const start = new Date(end);
  start.setDate(start.getDate() - 11 * 7);
  for (let w = 0; w < 12; w++) {
    const week: ({ date: string; volume: number } | null)[] = [];
    for (let d = 0; d < 7; d++) {
      const dt = new Date(start);
      dt.setDate(start.getDate() + w * 7 + d);
      const iso = dt.toISOString().slice(0, 10);
      if (iso > today) week.push(null);
      else week.push({ date: iso, volume: vols.get(iso) ?? 0 });
    }
    weeks.push(week);
  }
  return weeks;
}
