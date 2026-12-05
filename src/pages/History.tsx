import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ChevronRight, Pencil, Trash2 } from "lucide-react";
import { useData, useSessions } from "../state/store";
import type { Session } from "../lib/types";
import { GROUP_COLORS } from "../lib/types";
import {
  estimate1RM,
  fmtDate,
  fmtKg,
  sessionVolume,
  totalVolume,
  workingSetCount,
} from "../lib/fitness";

function groupOf(session: Session, exMap: Map<string, { group: keyof typeof GROUP_COLORS }>) {
  const groups = new Set<string>();
  for (const it of session.items) {
    const ex = exMap.get(it.exercise_id);
    if (ex) groups.add(ex.group);
  }
  return [...groups] as (keyof typeof GROUP_COLORS)[];
}

export default function History() {
  const sessions = useSessions();
  const { data } = useData();
  const exMap = useMemo(() => new Map((data?.exercises ?? []).map((e) => [e.id, e])), [data]);

  const byMonth = useMemo(() => {
    const desc = [...sessions].reverse();
    const map = new Map<string, Session[]>();
    for (const s of desc) {
      const key = fmtDate(s.date, { month: "long", year: "numeric" });
      const arr = map.get(key) ?? [];
      arr.push(s);
      map.set(key, arr);
    }
    return [...map.entries()];
  }, [sessions]);

  if (!sessions.length)
    return (
      <div className="card p-8 text-center">
        <p className="text-sm text-stone-400">No workouts logged yet.</p>
        <Link className="btn-primary mt-4" to="/log">
          Start your first workout
        </Link>
      </div>
    );

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-xl font-bold text-white">History</h1>
        <p className="text-sm text-stone-500">{sessions.length} sessions logged</p>
      </header>

      {byMonth.map(([month, list]) => (
        <section key={month}>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-stone-500">{month}</h2>
          <div className="space-y-2">
            {list.map((s) => (
              <Link
                key={s.date}
                to={`/history/${s.date}`}
                className="card flex items-center gap-3 px-4 py-3 transition hover:border-amber-500/40"
              >
                <div className="w-14 shrink-0 text-center">
                  <div className="text-lg font-bold leading-none text-white">{new Date(s.date + "T00:00:00").getDate()}</div>
                  <div className="text-[10px] uppercase text-stone-500">{fmtDate(s.date, { weekday: "short" })}</div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap gap-1">
                    {groupOf(s, exMap).map((g) => (
                      <span key={g} className={`chip ${GROUP_COLORS[g]}`}>
                        {g}
                      </span>
                    ))}
                  </div>
                  <div className="mt-1 text-xs text-stone-500">
                    {s.items.length} exercises · {workingSetCount(s)} sets · {fmtKg(totalVolume(s))}
                  </div>
                </div>
                <ChevronRight className="h-4 w-4 shrink-0 text-stone-600" />
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

export function SessionDetail() {
  const { date = "" } = useParams();
  const { data, deleteSession } = useData();
  const sessions = useSessions();
  const nav = useNavigate();
  const [confirming, setConfirming] = useState(false);

  const session = sessions.find((s) => s.date === date);
  const exMap = useMemo(() => new Map((data?.exercises ?? []).map((e) => [e.id, e])), [data]);

  if (!session)
    return (
      <div className="card p-8 text-center">
        <p className="text-sm text-stone-400">Session not found.</p>
        <Link className="btn-ghost mt-4" to="/history">
          Back to history
        </Link>
      </div>
    );

  const tpl = data?.templates.find((t) => t.id === session.template_id);

  return (
    <div className="space-y-4">
      <header className="flex items-start justify-between gap-3">
        <div>
          <Link to="/history" className="text-xs text-stone-500 hover:text-stone-300">
            ← History
          </Link>
          <h1 className="text-xl font-bold text-white">{fmtDate(date, { weekday: "long" })}</h1>
          <p className="text-sm text-stone-500">
            {fmtDate(date, { day: "numeric", month: "long", year: "numeric" })}
            {tpl ? ` · ${tpl.name}` : ""} · {fmtKg(totalVolume(session))} · {workingSetCount(session)} sets
          </p>
        </div>
        <div className="flex gap-2">
          <Link className="btn-ghost" to={`/log?date=${date}`}>
            <Pencil className="h-4 w-4" /> Edit
          </Link>
          {confirming ? (
            <button
              className="btn-danger"
              onClick={() => {
                void deleteSession(date).then(() => nav("/history"));
              }}
            >
              Confirm delete
            </button>
          ) : (
            <button className="btn-ghost !text-red-300" onClick={() => setConfirming(true)} aria-label="Delete session">
              <Trash2 className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      <div className="space-y-3">
        {session.items.map((item) => {
          const ex = exMap.get(item.exercise_id);
          if (!ex) return null;
          const vol = sessionVolume(item);
          // Sets that were actually filled in; working sets are numbered from S1, warm-ups don't count.
          const shown = item.sets.filter((s) => s.reps != null || s.weight != null);
          const top = item.sets
            .filter((s) => !s.warmup && s.reps != null && s.weight != null)
            .map((s) => ({ s, e: estimate1RM(ex.formula, s.weight!, s.reps!) }))
            .sort((a, b) => (b.e ?? 0) - (a.e ?? 0))[0];
          return (
            <section key={item.exercise_id} className="card">
              <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-white">{ex.name}</h3>
                  <span className={`chip ${GROUP_COLORS[ex.group]}`}>{ex.group}</span>
                </div>
                <div className="text-[11px] text-stone-500">
                  {fmtKg(vol)}
                  {top && (
                    <>
                      {" · top "}
                      <span className="text-amber-400">
                        {top.s.weight}×{top.s.reps} → {Math.round(top.e ?? 0)}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <div className="grid gap-x-4 gap-y-1 px-4 py-2.5 sm:grid-cols-2">
                {shown.map((s, j) => {
                    const e = !s.warmup && s.reps != null && s.weight != null ? estimate1RM(ex.formula, s.weight, s.reps) : null;
                    return (
                      <div key={j} className="flex items-center gap-2 text-sm">
                        <span className="w-9 text-[10px] font-semibold uppercase text-stone-600">
                          {s.warmup ? "WU" : `S${shown.slice(0, j).filter((x) => !x.warmup).length + 1}`}
                        </span>
                        <span className="tabular-nums text-stone-300">
                          {s.weight ?? "—"} kg × {s.reps ?? "—"}
                        </span>
                        {e != null && <span className="ml-auto text-[11px] tabular-nums text-stone-600">{Math.round(e)}</span>}
                      </div>
                    );
                  })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
