import type { D1Like } from "./types";
import seed from "../data/seed.json";

/**
 * Idempotent migration, run server-side before API handling (per isolate).
 * All rows are scoped by user_sub — the auth subject, never client input.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS exercises (
  user_sub TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  muscle_group TEXT NOT NULL,
  formula TEXT NOT NULL DEFAULT 'brzycki',
  warmup_slots INTEGER NOT NULL DEFAULT 1,
  working_sets INTEGER NOT NULL DEFAULT 4,
  order_index INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_sub, id)
);
CREATE TABLE IF NOT EXISTS templates (
  user_sub TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (user_sub, id)
);
CREATE TABLE IF NOT EXISTS template_items (
  user_sub TEXT NOT NULL,
  template_id TEXT NOT NULL,
  exercise_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  target_sets INTEGER NOT NULL DEFAULT 4,
  PRIMARY KEY (user_sub, template_id, position)
);
CREATE TABLE IF NOT EXISTS sessions (
  user_sub TEXT NOT NULL,
  date TEXT NOT NULL,
  template_id TEXT,
  notes TEXT,
  PRIMARY KEY (user_sub, date)
);
CREATE TABLE IF NOT EXISTS session_items (
  user_sub TEXT NOT NULL,
  date TEXT NOT NULL,
  exercise_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (user_sub, date, exercise_id)
);
CREATE TABLE IF NOT EXISTS sets (
  user_sub TEXT NOT NULL,
  date TEXT NOT NULL,
  exercise_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  warmup INTEGER NOT NULL DEFAULT 0,
  reps INTEGER,
  weight REAL,
  PRIMARY KEY (user_sub, date, exercise_id, position)
);
CREATE TABLE IF NOT EXISTS meta (
  user_sub TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (user_sub, key)
);
CREATE INDEX IF NOT EXISTS idx_sessions_date ON sessions (user_sub, date);
CREATE TABLE IF NOT EXISTS onedrive (
  user_sub TEXT PRIMARY KEY,
  share_url TEXT,
  drive_item_id TEXT,
  workbook TEXT,
  access_token TEXT,
  refresh_token TEXT,
  expires_at INTEGER NOT NULL DEFAULT 0,
  hashes TEXT NOT NULL DEFAULT '{}',
  last_sync_at INTEGER NOT NULL DEFAULT 0,
  pending TEXT
);
`;

export async function migrate(db: D1Like): Promise<void> {
  for (const stmt of SCHEMA.split(";")) {
    const sql = stmt.trim();
    if (sql) await db.prepare(sql).run();
  }
}

/** First time a user loads the app: import their Excel history under their sub. */
export async function seedIfEmpty(db: D1Like, sub: string): Promise<void> {
  const flagged = await db
    .prepare("SELECT value FROM meta WHERE user_sub = ? AND key = 'seeded'")
    .bind(sub)
    .first<{ value: string }>();
  if (flagged) return;

  const batch: ReturnType<D1Like["prepare"]>[] = [];
  const mark = db
    .prepare("INSERT OR REPLACE INTO meta (user_sub, key, value) VALUES (?, 'seeded', '1')")
    .bind(sub);
  batch.push(mark);

  for (const ex of seed.exercises)
    batch.push(
      db
        .prepare(
          "INSERT OR REPLACE INTO exercises (user_sub, id, name, muscle_group, formula, warmup_slots, working_sets, order_index) VALUES (?,?,?,?,?,?,?,?)",
        )
        .bind(sub, ex.id, ex.name, ex.group, ex.formula, ex.warmup_slots, ex.working_sets, ex.order),
    );

  for (const t of seed.templates) {
    batch.push(
      db.prepare("INSERT OR REPLACE INTO templates (user_sub, id, name) VALUES (?,?,?)").bind(sub, t.id, t.name),
    );
    t.items.forEach((it, pos) =>
      batch.push(
        db
          .prepare(
            "INSERT OR REPLACE INTO template_items (user_sub, template_id, exercise_id, position, target_sets) VALUES (?,?,?,?,?)",
          )
          .bind(sub, t.id, it.exercise_id, pos, it.target_sets),
      ),
    );
  }

  for (const s of seed.sessions) {
    batch.push(
      db
        .prepare("INSERT OR REPLACE INTO sessions (user_sub, date, template_id, notes) VALUES (?,?,?,?)")
        .bind(sub, s.date, null, null),
    );
    s.items.forEach((item, pos) => {
      batch.push(
        db
          .prepare(
            "INSERT OR REPLACE INTO session_items (user_sub, date, exercise_id, position) VALUES (?,?,?,?)",
          )
          .bind(sub, s.date, item.exercise_id, pos),
      );
      item.sets.forEach((set, idx) =>
        batch.push(
          db
            .prepare(
              "INSERT OR REPLACE INTO sets (user_sub, date, exercise_id, position, warmup, reps, weight) VALUES (?,?,?,?,?,?,?)",
            )
            .bind(sub, s.date, item.exercise_id, idx, set.warmup ? 1 : 0, set.reps, set.weight),
        ),
      );
    });
  }

  await db.batch(batch);
}
