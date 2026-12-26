import { useState } from "react";
import { Pencil, Plus, Trash2, X } from "lucide-react";
import { useData } from "../state/store";
import type { Exercise, FormulaKey, MuscleGroup, Template } from "../lib/types";
import { FORMULA_LABELS, GROUP_COLORS } from "../lib/types";

const GROUPS: MuscleGroup[] = ["PUSH", "PULL", "LEGS"];
const FORMULAS = Object.keys(FORMULA_LABELS) as FormulaKey[];

export default function Exercises() {
  const { data, createExercise, deleteExercise, updateExercise, createTemplate, updateTemplate, deleteTemplate } =
    useData();
  const exercises = data?.exercises ?? [];
  const templates = data?.templates ?? [];
  const [editEx, setEditEx] = useState<Exercise | "new" | null>(null);
  const [editTpl, setEditTpl] = useState<Template | "new" | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const removeExercise = async (id: string) => {
    setErr(null);
    try {
      await deleteExercise(id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="space-y-6">
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-white">Exercises & templates</h1>
          <p className="text-sm text-stone-500">Your day plans and exercise library.</p>
        </div>
        <button className="btn-primary" onClick={() => setEditEx("new")}>
          <Plus className="h-4 w-4" /> New exercise
        </button>
      </header>

      {err && (
        <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{err}</div>
      )}

      {/* Templates */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-stone-500">Day plans</h2>
          <button className="btn-ghost !py-1.5 text-xs" onClick={() => setEditTpl("new")}>
            <Plus className="h-3.5 w-3.5" /> New template
          </button>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {templates.map((t) => (
            <div key={t.id} className="card flex items-center justify-between gap-2 p-3">
              <div className="min-w-0 truncate text-sm font-semibold text-white">{t.name}</div>
              <div className="flex shrink-0 gap-1">
                <button className="rounded-lg p-1.5 text-stone-500 hover:bg-white/10" onClick={() => setEditTpl(t)} aria-label="Edit template">
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  className="rounded-lg p-1.5 text-stone-500 hover:bg-red-500/10 hover:text-red-400"
                  onClick={() => void deleteTemplate(t.id)}
                  aria-label="Delete template"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
          {!templates.length && <div className="text-sm text-stone-600">No templates yet.</div>}
        </div>
      </section>

      {/* Library */}
      {GROUPS.map((g) => {
        const list = exercises.filter((e) => e.group === g);
        if (!list.length) return null;
        return (
          <section key={g} className="space-y-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-stone-500">{g}</h2>
            <div className="card divide-y divide-line/60">
              {list.map((e) => (
                <div key={e.id} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-stone-200">{e.name}</div>
                    <div className="text-[11px] text-stone-600">
                      {e.warmup_slots} warm-up · {e.working_sets} sets · {e.weight_step ?? 2.5} kg steps
                      {e.overload ? " · wave plan" : ""}
                    </div>
                  </div>
                  <span className={`chip hidden w-14 justify-center sm:inline-flex ${GROUP_COLORS[e.group]}`}>{e.group}</span>
                  <button className="rounded-lg p-1.5 text-stone-500 hover:bg-white/10" onClick={() => setEditEx(e)} aria-label="Edit">
                    <Pencil className="h-4 w-4" />
                  </button>
                  <button
                    className="rounded-lg p-1.5 text-stone-500 hover:bg-red-500/10 hover:text-red-400"
                    onClick={() => void removeExercise(e.id)}
                    aria-label="Delete"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          </section>
        );
      })}

      {editEx && (
        <ExerciseModal
          exercise={editEx === "new" ? null : editEx}
          onClose={() => setEditEx(null)}
          onSave={async (values) => {
            if (editEx === "new") await createExercise(values);
            else await updateExercise(editEx.id, values);
            setEditEx(null);
          }}
        />
      )}
      {editTpl && (
        <TemplateModal
          template={editTpl === "new" ? null : editTpl}
          exercises={exercises}
          onClose={() => setEditTpl(null)}
          onSave={async (values) => {
            if (editTpl === "new") await createTemplate(values);
            else await updateTemplate(editTpl.id, values);
            setEditTpl(null);
          }}
        />
      )}
    </div>
  );
}

function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 sm:items-center sm:p-4" onClick={onClose}>
      <div
        className="max-h-[85dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border border-line bg-panel p-4 sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">{title}</h3>
          <button className="rounded-lg p-1.5 text-stone-500 hover:bg-white/10" onClick={onClose} aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ExerciseModal({
  exercise,
  onClose,
  onSave,
}: {
  exercise: Exercise | null;
  onClose: () => void;
  onSave: (v: {
    name: string;
    muscle_group: MuscleGroup;
    formula: FormulaKey;
    warmup_slots: number;
    working_sets: number;
    weight_step: number;
    overload: boolean;
  }) => Promise<void>;
}) {
  const [name, setName] = useState(exercise?.name ?? "");
  const [group, setGroup] = useState<MuscleGroup>(exercise?.group ?? "PUSH");
  const [formula, setFormula] = useState<FormulaKey>(exercise?.formula ?? "brzycki");
  const [warmups, setWarmups] = useState(exercise?.warmup_slots ?? 1);
  const [sets, setSets] = useState(exercise?.working_sets ?? 4);
  const [stepText, setStepText] = useState(String(exercise?.weight_step ?? 2.5));
  const [overload, setOverload] = useState(exercise?.overload ?? false);
  const [busy, setBusy] = useState(false);

  const num = (v: string, min: number, max: number) => Math.max(min, Math.min(max, Number(v) || min));
  const step = (() => {
    const n = Math.round(Number(stepText.replace(",", ".")) * 100) / 100;
    return Number.isFinite(n) && n >= 0.5 && n <= 25 ? n : 2.5;
  })();

  return (
    <Modal title={exercise ? "Edit exercise" : "New exercise"} onClose={onClose}>
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs text-stone-500">Name</span>
          <input className="field w-full" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Bench press" />
        </label>
        <div>
          <span className="mb-1 block text-xs text-stone-500">Day type</span>
          <div className="flex gap-2">
            {GROUPS.map((g) => (
              <button
                key={g}
                className={`chip flex-1 justify-center py-2 ${group === g ? GROUP_COLORS[g] : "border-line text-stone-500"}`}
                onClick={() => setGroup(g)}
              >
                {g}
              </button>
            ))}
          </div>
        </div>
        <label className="block">
          <span className="mb-1 block text-xs text-stone-500">1RM formula</span>
          <select className="field w-full" value={formula} onChange={(e) => setFormula(e.target.value as FormulaKey)}>
            {FORMULAS.map((f) => (
              <option key={f} value={f}>
                {FORMULA_LABELS[f]}
              </option>
            ))}
          </select>
        </label>
        <div className="grid grid-cols-3 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs text-stone-500">Warm-up slots</span>
            <input
              className="field w-full"
              inputMode="numeric"
              value={warmups}
              onChange={(e) => setWarmups(num(e.target.value, 0, 6))}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-stone-500">Working sets</span>
            <input className="field w-full" inputMode="numeric" value={sets} onChange={(e) => setSets(num(e.target.value, 1, 12))} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-stone-500">Weight step</span>
            <input
              className="field w-full"
              inputMode="decimal"
              value={stepText}
              onChange={(e) => setStepText(e.target.value)}
              onBlur={() => setStepText(String(step))}
              aria-label="Weight step in kg"
            />
          </label>
        </div>
        <p className="-mt-1 text-[11px] text-stone-600">
          Weight step: how much + and − change the weight in the log. 2 kg for dumbbells, 2.5 kg for most bars and
          machines.
        </p>

        <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-line bg-black/20 p-3">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 shrink-0 accent-amber-500"
            checked={overload}
            onChange={(e) => setOverload(e.target.checked)}
          />
          <span className="min-w-0">
            <span className="block text-xs font-semibold text-stone-200">Progressive overload plan</span>
            <span className="block text-[11px] text-stone-500">
              Plan in waves of six workouts: five that climb in reps, then a deload. While logging you pick which
              workout of the wave it is; workout 1 is yours to set and the rest are built from it. Without this, the
              log suggests your last session again.
            </span>
          </span>
        </label>

        <button
          className="btn-primary w-full"
          disabled={!name.trim() || busy}
          onClick={() => {
            setBusy(true);
            void onSave({
              name: name.trim(),
              muscle_group: group,
              formula,
              warmup_slots: warmups,
              working_sets: sets,
              weight_step: step,
              overload,
            }).finally(() => setBusy(false));
          }}
        >
          Save
        </button>
      </div>
    </Modal>
  );
}

function TemplateModal({
  template,
  exercises,
  onClose,
  onSave,
}: {
  template: Template | null;
  exercises: Exercise[];
  onClose: () => void;
  onSave: (v: { name: string; items: { exercise_id: string; target_sets: number }[] }) => Promise<void>;
}) {
  const [name, setName] = useState(template?.name ?? "");
  const [items, setItems] = useState(template?.items ?? []);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const used = new Set(items.map((i) => i.exercise_id));

  return (
    <Modal title={template ? "Edit template" : "New template"} onClose={onClose}>
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs text-stone-500">Name</span>
          <input className="field w-full" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Push day" />
        </label>

        <div className="space-y-1.5">
          {items.map((it, idx) => {
            const ex = exercises.find((e) => e.id === it.exercise_id);
            return (
              <div key={it.exercise_id} className="flex items-center gap-2 rounded-lg border border-line bg-black/20 px-3 py-2">
                <span className="w-5 text-[11px] text-stone-600">{idx + 1}</span>
                <span className="min-w-0 flex-1 truncate text-sm text-stone-200">{ex?.name ?? it.exercise_id}</span>
                <input
                  className="field !w-14 !px-1.5 !py-1 text-center"
                  inputMode="numeric"
                  value={it.target_sets}
                  onChange={(e) =>
                    setItems((cur) =>
                      cur.map((c, i) =>
                        i === idx ? { ...c, target_sets: Math.max(1, Math.min(12, Number(e.target.value) || 1)) } : c,
                      ),
                    )
                  }
                  aria-label="Target sets"
                />
                <button
                  className="rounded p-1 text-stone-600 hover:text-red-400"
                  onClick={() => setItems((cur) => cur.filter((_, i) => i !== idx))}
                  aria-label="Remove"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
          {!items.length && <div className="text-xs text-stone-600">No exercises in this plan yet.</div>}
        </div>

        <div className="flex gap-2">
          <select className="field min-w-0 flex-1" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Add exercise…</option>
            {GROUPS.map((g) => (
              <optgroup key={g} label={g}>
                {exercises
                  .filter((e) => e.group === g && !used.has(e.id))
                  .map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
          <button
            className="btn-ghost"
            disabled={!pick}
            onClick={() => {
              const ex = exercises.find((e) => e.id === pick);
              if (!ex) return;
              setItems((cur) => [...cur, { exercise_id: ex.id, target_sets: ex.working_sets }]);
              setPick("");
            }}
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>

        <button
          className="btn-primary w-full"
          disabled={!name.trim() || busy}
          onClick={() => {
            setBusy(true);
            void onSave({ name: name.trim(), items }).finally(() => setBusy(false));
          }}
        >
          Save
        </button>
      </div>
    </Modal>
  );
}
