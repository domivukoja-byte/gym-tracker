/**
 * Data model and mutations for the Netlify port.
 *
 * This replaces the D1 schema in `worker/db.ts` with one JSON document per
 * deployment. Validation, clamping and conflict rules are deliberately the
 * same as the Worker implementation so the SPA sees identical behaviour.
 */

import seedJson from "../../data/seed.json";
import { readDoc, writeDoc } from "./store";

export type MuscleGroup = "PUSH" | "PULL" | "LEGS";
export type FormulaKey = "brzycki" | "epley" | "mayhew075" | "exponential055";

export interface Exercise {
  id: string;
  name: string;
  group: MuscleGroup;
  formula: FormulaKey;
  warmup_slots: number;
  working_sets: number;
  order_index: number;
}

export interface TemplateItem {
  exercise_id: string;
  target_sets: number;
}

export interface Template {
  id: string;
  name: string;
  items: TemplateItem[];
}

export interface SetEntry {
  warmup: boolean;
  reps: number | null;
  weight: number | null;
}

export interface SessionItem {
  exercise_id: string;
  sets: SetEntry[];
}

export interface Session {
  date: string;
  template_id: string | null;
  notes: string | null;
  items: SessionItem[];
}

export interface AppState {
  seeded: boolean;
  exercises: Exercise[];
  templates: Template[];
  sessions: Session[];
}

export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = (status: number, error: string): Result<never> => ({ ok: false, status, error });

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const GROUPS = new Set(["PUSH", "PULL", "LEGS"]);
const FORMULAS = new Set(["brzycki", "epley", "mayhew075", "exponential055"]);

export const slugOk = (s: string) => SLUG.test(s);
export const dateOk = (s: string) => DATE.test(s);

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampNum(v: unknown, max: number): number | null {
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(max, n));
}

function clampReps(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(999, Math.round(n)));
}

function slugify(name: string, fallback: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || fallback
  );
}

/* ---------------- seed ---------------- */

interface SeedFile {
  exercises: {
    id: string;
    name: string;
    group: string;
    formula: string;
    warmup_slots: number;
    working_sets: number;
    order: number;
  }[];
  templates: { id: string; name: string; items: { exercise_id: string; target_sets: number }[] }[];
  sessions: {
    date: string;
    items: { exercise_id: string; sets: { warmup: boolean; reps: number | null; weight: number | null }[] }[];
  }[];
}

const seed = seedJson as unknown as SeedFile;

/** The Excel history imported on first use (same data the Worker seeds). */
function fromSeed(): AppState {
  return {
    seeded: true,
    exercises: seed.exercises.map((e) => ({
      id: e.id,
      name: e.name,
      group: e.group as MuscleGroup,
      formula: e.formula as FormulaKey,
      warmup_slots: e.warmup_slots,
      working_sets: e.working_sets,
      order_index: e.order,
    })),
    templates: seed.templates.map((t) => ({
      id: t.id,
      name: t.name,
      items: t.items.map((i) => ({ exercise_id: i.exercise_id, target_sets: i.target_sets })),
    })),
    sessions: seed.sessions.map((s) => ({
      date: s.date,
      template_id: null,
      notes: null,
      items: s.items.map((i) => ({
        exercise_id: i.exercise_id,
        sets: i.sets.map((x) => ({ warmup: !!x.warmup, reps: x.reps, weight: x.weight })),
      })),
    })),
  };
}

export async function loadState(): Promise<AppState> {
  const doc = await readDoc<AppState>();
  if (doc && doc.seeded) return doc;
  const fresh = fromSeed();
  await writeDoc(fresh);
  return fresh;
}

/* ---------------- sessions ---------------- */

interface SessionPayload {
  template_id?: string | null;
  notes?: string | null;
  items: { exercise_id: string; sets: { warmup: boolean; reps: number | null; weight: number | null }[] }[];
}

export async function saveSession(date: string, body: unknown): Promise<Result<null>> {
  if (!dateOk(date)) return fail(400, "Bad date");
  const p = body as SessionPayload | null;
  if (!p || !Array.isArray(p.items) || p.items.length > 100) return fail(400, "Bad payload");

  const state = await loadState();
  const known = new Set(state.exercises.map((e) => e.id));

  const items: SessionItem[] = [];
  for (const item of p.items) {
    if (!item || typeof item.exercise_id !== "string") continue;
    if (!known.has(item.exercise_id) || !Array.isArray(item.sets)) continue;
    items.push({
      exercise_id: item.exercise_id,
      sets: item.sets.map((s) => ({
        warmup: !!s?.warmup,
        reps: clampReps(s?.reps),
        weight: clampNum(s?.weight, 2000),
      })),
    });
  }

  // Same rule as the Worker: an empty payload clears the day.
  state.sessions = state.sessions.filter((s) => s.date !== date);
  if (items.length > 0) {
    state.sessions.push({
      date,
      template_id: typeof p.template_id === "string" ? p.template_id : null,
      notes: typeof p.notes === "string" ? p.notes : null,
      items,
    });
    state.sessions.sort((a, b) => a.date.localeCompare(b.date));
  }

  await writeDoc(state);
  return ok(null);
}

export async function deleteSession(date: string): Promise<Result<null>> {
  if (!dateOk(date)) return fail(400, "Bad date");
  const state = await loadState();
  state.sessions = state.sessions.filter((s) => s.date !== date);
  await writeDoc(state);
  return ok(null);
}

/* ---------------- exercises ---------------- */

export async function createExercise(body: unknown): Promise<Result<{ id: string }>> {
  const b = body as {
    name?: unknown;
    muscle_group?: unknown;
    formula?: unknown;
    warmup_slots?: unknown;
    working_sets?: unknown;
  } | null;
  if (!b || typeof b.name !== "string" || !b.name.trim()) return fail(400, "Name required");

  const state = await loadState();
  const base = slugify(b.name, "exercise");
  const taken = new Set(state.exercises.map((e) => e.id));
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  if (!slugOk(id)) return fail(400, "Bad id");

  const maxOrder = state.exercises.reduce((m, e) => Math.max(m, e.order_index), -1);
  state.exercises.push({
    id,
    name: b.name.trim().slice(0, 80),
    group: (GROUPS.has(String(b.muscle_group)) ? b.muscle_group : "PUSH") as MuscleGroup,
    formula: (FORMULAS.has(String(b.formula)) ? b.formula : "brzycki") as FormulaKey,
    warmup_slots: clampInt(b.warmup_slots, 0, 6, 1),
    working_sets: clampInt(b.working_sets, 1, 12, 4),
    order_index: maxOrder + 1,
  });

  await writeDoc(state);
  return ok({ id });
}

export async function updateExercise(id: string, body: unknown): Promise<Result<null>> {
  if (!slugOk(id)) return fail(400, "Bad id");
  const b = body as Record<string, unknown> | null;
  if (!b) return fail(400, "Bad payload");

  const state = await loadState();
  const cur = state.exercises.find((e) => e.id === id);
  if (!cur) return fail(404, "Not found");

  if (typeof b.name === "string" && b.name.trim()) cur.name = b.name.trim().slice(0, 80);
  if (GROUPS.has(String(b.muscle_group))) cur.group = b.muscle_group as MuscleGroup;
  if (FORMULAS.has(String(b.formula))) cur.formula = b.formula as FormulaKey;
  cur.warmup_slots = clampInt(b.warmup_slots, 0, 6, cur.warmup_slots);
  cur.working_sets = clampInt(b.working_sets, 1, 12, cur.working_sets);

  await writeDoc(state);
  return ok(null);
}

export async function deleteExercise(id: string): Promise<Result<null>> {
  if (!slugOk(id)) return fail(400, "Bad id");
  const state = await loadState();
  const used = state.sessions.some((s) => s.items.some((i) => i.exercise_id === id));
  if (used) return fail(409, "Exercise has logged history; it cannot be deleted.");

  state.exercises = state.exercises.filter((e) => e.id !== id);
  state.templates = state.templates.map((t) => ({
    ...t,
    items: t.items.filter((i) => i.exercise_id !== id),
  }));

  await writeDoc(state);
  return ok(null);
}

/* ---------------- templates ---------------- */

function readTemplateItems(raw: unknown): TemplateItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 50)
    .filter((it): it is { exercise_id: string; target_sets?: number } => !!it && typeof it.exercise_id === "string")
    .map((it) => ({ exercise_id: it.exercise_id, target_sets: clampInt(it.target_sets, 1, 12, 4) }));
}

export async function createTemplate(body: unknown): Promise<Result<{ id: string }>> {
  const b = body as { name?: unknown; items?: unknown } | null;
  if (!b || typeof b.name !== "string" || !b.name.trim()) return fail(400, "Name required");

  const state = await loadState();
  const base = slugify(b.name, "template");
  const taken = new Set(state.templates.map((t) => t.id));
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;

  state.templates.push({
    id,
    name: b.name.trim().slice(0, 60),
    items: readTemplateItems(b.items),
  });

  await writeDoc(state);
  return ok({ id });
}

export async function updateTemplate(id: string, body: unknown): Promise<Result<null>> {
  if (!slugOk(id)) return fail(400, "Bad id");
  const b = body as { name?: unknown; items?: unknown } | null;
  if (!b) return fail(400, "Bad payload");

  const state = await loadState();
  const cur = state.templates.find((t) => t.id === id);
  if (!cur) return fail(404, "Not found");

  if (typeof b.name === "string" && b.name.trim()) cur.name = b.name.trim().slice(0, 60);
  if (Array.isArray(b.items)) cur.items = readTemplateItems(b.items);

  await writeDoc(state);
  return ok(null);
}

export async function deleteTemplate(id: string): Promise<Result<null>> {
  if (!slugOk(id)) return fail(400, "Bad id");
  const state = await loadState();
  state.templates = state.templates.filter((t) => t.id !== id);
  await writeDoc(state);
  return ok(null);
}
