/**
 * One-off cleanup of every account's exercises and day plans, on the site:
 *
 *   node tools/cleanup-exercises.cjs              dry run: prints what WOULD change, writes nothing
 *   node tools/cleanup-exercises.cjs --apply      does it
 *
 * What it does, in this order:
 *  1. Duplicates. Exercises are matched by NAME (not id), per account. Names that differ only in
 *     case or spacing are one exercise, and ALIASES below says which other names mean the same
 *     thing. Each group is merged into one exercise (named as the alias target says); every logged
 *     set of the others is moved onto it. If a workout has both, their sets are kept together.
 *  2. Unused exercises. An exercise that no account has ever logged is deleted from every account.
 *     (One that someone logged stays everywhere it exists.)
 *  3. Day plans. Every account's day plans are replaced by exactly two: "Push", from the exercises
 *     of the owner's workout on PUSH_DATE, and "Pull", from the owner's workout on PULL_DATE.
 *     An account that lacks one of those exercises gets a copy of it. Old workouts that pointed at
 *     "Push day" / "Pull day" now point at "Push" / "Pull"; any other pointer is cleared (it would
 *     point at a plan that no longer exists).
 *
 * Nothing logged is ever lost: before anything is written the tool checks that every set of every
 * workout of every account is still there, on the same exercise, and refuses otherwise. The data
 * comes from and goes back through the site's sync route (`GET`/`PUT /api/sync`, same SYNC_URL and
 * SYNC_SECRET as `npm run sync`); the PUT is refused if anything changed on the site since the read.
 * A copy of everything is saved to .data/cleanup-backups/ first.
 *
 * Do the phone's first `npm run sync` BEFORE this (a first sync is a union, so the phone's old
 * copies of the exercises and plans would come back), and sync again after.
 *
 * Options: --from <account>    whose workouts the plans come from (default paketic)
 *          --push-date <date>  (default 2026-12-20)     --pull-date <date>  (default 2026-12-19)
 *          --alias "Old name=New name"   more names that mean the same exercise (repeatable)
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

/** Names that mean the same exercise: [other spelling, the name to keep]. */
const ALIASES = [
  ["Triceps pulldowns (ropes)", "Tricep pushdowns"],
  ["Lat raises (dumbells)", "Lat raises"],
];

/* ---------------- names ---------------- */

const tidy = (s) => String(s).trim().replace(/\s+/g, " ");
const norm = (s) => tidy(s).toLowerCase();

/** A looser spelling, only used to WARN about names that might be the same exercise. */
function looseKey(name) {
  return norm(name)
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((w) => w.replace(/dumbbell/, "dumbell").replace(/s$/, ""))
    .join("");
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const stable = (x) => JSON.stringify(x, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
const countSets = (session) => session.items.reduce((n, it) => n + it.sets.length, 0);

/* ---------------- the plan (pure: data in, data + report out) ---------------- */

function plan(states, options = {}) {
  const owner = options.owner || "paketic";
  const pushDate = options.pushDate || "2026-12-20";
  const pullDate = options.pullDate || "2026-12-19";
  const aliases = [...ALIASES, ...(options.aliases || [])];
  const now = options.now || new Date().toISOString();

  const before = states;
  const next = clone(states);
  const users = Object.keys(next).sort();
  const report = { users: {}, warnings: [], templates: {}, deletedEverywhere: [] };
  const say = (user) => (report.users[user] ??= { renamed: [], merged: [], sameDayMerges: [], removed: [], added: [], sessionsTouched: 0, templatesBefore: 0, linksChanged: 0 });

  if (!next[owner]) throw new Error(`There is no account called "${owner}" on the site (accounts: ${users.join(", ") || "none"}).`);

  /* --- which name is which --- */
  const aliasKey = new Map(); // normalised other spelling -> normalised name to keep
  const aliasDisplay = new Map(); // normalised name to keep -> its exact spelling
  for (const [from, to] of aliases) {
    aliasKey.set(norm(from), norm(to));
    aliasDisplay.set(norm(to), tidy(to));
  }
  const keyOf = (name) => {
    let k = norm(name);
    for (let i = 0; i < 10 && aliasKey.has(k); i++) k = aliasKey.get(k);
    return k;
  };
  const spellings = new Map(); // key -> Map(spelling -> count)
  for (const user of users)
    for (const e of next[user].exercises) {
      const k = keyOf(e.name);
      const m = spellings.get(k) ?? new Map();
      m.set(tidy(e.name), (m.get(tidy(e.name)) ?? 0) + 1);
      spellings.set(k, m);
    }
  const displayOf = (k) => {
    if (aliasDisplay.has(k)) return aliasDisplay.get(k);
    const m = spellings.get(k);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
  };

  const touch = (doc, kind, key) => {
    const changed = (doc.changed ??= {});
    (changed[kind] ??= {})[key] = now;
  };
  const forget = (doc, kind, key) => {
    if (doc.changed?.[kind]) delete doc.changed[kind][key];
  };

  /* --- 1. merge duplicates, per account --- */
  for (const user of users) {
    const doc = next[user];
    const r = say(user);
    const uses = (id) => doc.sessions.reduce((n, s) => n + s.items.filter((i) => i.exercise_id === id).length, 0);
    const groups = new Map();
    for (const e of doc.exercises) {
      const k = keyOf(e.name);
      groups.set(k, [...(groups.get(k) ?? []), e]);
    }
    for (const [k, list] of groups) {
      const display = displayOf(k);
      const ranked = [...list].sort(
        (a, b) =>
          Number(tidy(b.name) === display) - Number(tidy(a.name) === display) || uses(b.id) - uses(a.id) || a.order_index - b.order_index || (a.id < b.id ? -1 : 1),
      );
      const keeper = ranked[0];
      const dups = ranked.slice(1);
      if (dups.length) {
        const usesBefore = [keeper, ...dups].map((e) => uses(e.id));
        const dupIds = new Set(dups.map((d) => d.id));
        for (const s of doc.sessions) {
          const hits = s.items.filter((i) => i.exercise_id === keeper.id || dupIds.has(i.exercise_id));
          if (!hits.some((i) => dupIds.has(i.exercise_id))) continue;
          const merged = { exercise_id: keeper.id, sets: hits.flatMap((i) => i.sets) };
          let placed = false;
          s.items = s.items.flatMap((i) => {
            if (i.exercise_id !== keeper.id && !dupIds.has(i.exercise_id)) return [i];
            if (placed) return [];
            placed = true;
            return [merged];
          });
          if (hits.length > 1) r.sameDayMerges.push(`${s.date}: "${display}" was logged under ${hits.length} spellings that day — their ${merged.sets.length} sets are now one block`);
          touch(doc, "sessions", s.date);
          r.sessionsTouched++;
        }
        doc.exercises = doc.exercises.filter((e) => !dupIds.has(e.id));
        for (const d of dups) forget(doc, "exercises", d.id);
        r.merged.push(`${dups.map((d) => `"${d.name}"`).join(", ")} → "${display}" (${usesBefore.join("+")} logged uses)`);
      }
      if (keeper.name !== display) {
        r.renamed.push(`"${keeper.name}" → "${display}"`);
        keeper.name = display;
        touch(doc, "exercises", keeper.id);
      } else if (dups.length) touch(doc, "exercises", keeper.id);
    }
  }

  /* --- 2. exercises nobody has ever logged --- */
  const used = new Set();
  for (const user of users) {
    const ids = new Set(next[user].sessions.flatMap((s) => s.items.map((i) => i.exercise_id)));
    for (const e of next[user].exercises) if (ids.has(e.id)) used.add(keyOf(e.name));
  }
  const everNames = new Set();
  for (const user of users) {
    const doc = next[user];
    const keep = [];
    for (const e of doc.exercises) {
      if (used.has(keyOf(e.name))) keep.push(e);
      else {
        say(user).removed.push(`"${e.name}"`);
        forget(doc, "exercises", e.id);
        everNames.add(e.name);
      }
    }
    doc.exercises = keep;
  }
  report.deletedEverywhere = [...everNames].sort();

  /* --- 3. day plans --- */
  const specOf = (date, label) => {
    const doc = next[owner];
    const s = doc.sessions.find((x) => x.date === date);
    if (!s) throw new Error(`"${owner}" has no workout on ${date}, so the ${label} plan can't be built from it.`);
    const byId = new Map(doc.exercises.map((e) => [e.id, e]));
    const items = s.items.map((i) => {
      const e = byId.get(i.exercise_id);
      if (!e) throw new Error(`The workout of "${owner}" on ${date} uses an exercise that isn't in the catalogue (${i.exercise_id}).`);
      const working = i.sets.filter((x) => !x.warmup).length;
      return { exercise: e, target_sets: Math.max(1, Math.min(12, working || e.working_sets || 4)) };
    });
    if (!items.length) throw new Error(`The workout of "${owner}" on ${date} has no exercises.`);
    return items;
  };
  const specs = { Push: specOf(pushDate, "Push"), Pull: specOf(pullDate, "Pull") };
  report.templates = {
    Push: specs.Push.map((i) => `${i.exercise.name} × ${i.target_sets}`),
    Pull: specs.Pull.map((i) => `${i.exercise.name} × ${i.target_sets}`),
  };
  for (const user of users) {
    const doc = next[user];
    const r = say(user);
    const oldNames = new Map(doc.templates.map((t) => [t.id, norm(t.name)]));
    r.templatesBefore = doc.templates.length;
    const idOf = (exercise) => {
      const k = keyOf(exercise.name);
      const have = doc.exercises.find((e) => keyOf(e.name) === k);
      if (have) return have.id;
      const taken = new Set(doc.exercises.map((e) => e.id));
      let id = exercise.id;
      for (let n = 2; taken.has(id); n++) id = `${exercise.id}-${n}`;
      const copy = { ...clone(exercise), id, order_index: doc.exercises.reduce((m, e) => Math.max(m, e.order_index), -1) + 1 };
      doc.exercises.push(copy);
      touch(doc, "exercises", id);
      r.added.push(`"${exercise.name}" (a plan needs it)`);
      return id;
    };
    const templates = [
      { id: "push", name: "Push", items: specs.Push.map((i) => ({ exercise_id: idOf(i.exercise), target_sets: i.target_sets })) },
      { id: "pull", name: "Pull", items: specs.Pull.map((i) => ({ exercise_id: idOf(i.exercise), target_sets: i.target_sets })) },
    ];
    for (const t of doc.templates) forget(doc, "templates", t.id);
    doc.templates = templates;
    for (const t of templates) touch(doc, "templates", t.id);
    for (const s of doc.sessions) {
      if (s.template_id == null) continue;
      const name = oldNames.get(s.template_id) ?? "";
      const target = /\bpush\b/.test(name) ? "push" : /\bpull\b/.test(name) ? "pull" : null;
      if (target !== s.template_id) {
        s.template_id = target;
        touch(doc, "sessions", s.date);
        r.linksChanged++;
      }
    }
  }

  /* --- possible duplicates this tool does NOT touch --- */
  const loose = new Map();
  for (const user of users)
    for (const e of next[user].exercises) {
      const l = looseKey(e.name);
      const names = loose.get(l) ?? new Set();
      names.add(tidy(e.name));
      loose.set(l, names);
    }
  for (const names of loose.values())
    if (names.size > 1) report.warnings.push(`These look alike but were NOT merged (add --alias "A=B" if they are the same): ${[...names].map((n) => `"${n}"`).join(" / ")}`);

  verify(before, next, keyOf, users);
  return { states: next, report };
}

/* ---------------- the safety net ---------------- */

/** Throws unless every logged set is still there, on the same exercise, in every workout. */
function verify(before, after, keyOf, users) {
  const fail = (m) => {
    throw new Error(`Safety check failed, nothing was changed: ${m}`);
  };
  if (stable(Object.keys(before).sort()) !== stable(Object.keys(after).sort())) fail("the list of accounts changed.");
  for (const user of users) {
    const b = before[user];
    const a = after[user];
    const nameB = new Map(b.exercises.map((e) => [e.id, keyOf(e.name)]));
    const nameA = new Map(a.exercises.map((e) => [e.id, keyOf(e.name)]));
    if (b.sessions.length !== a.sessions.length) fail(`${user}: the number of workouts changed.`);
    const byDate = new Map(a.sessions.map((s) => [s.date, s]));
    const flat = (s, names, where) =>
      s.items
        .flatMap((i) => {
          const k = names.get(i.exercise_id);
          if (k === undefined) fail(`${user}: the workout of ${s.date} uses an exercise that doesn't exist (${i.exercise_id}) ${where}.`);
          return i.sets.map((x) => `${k}|${stable(x)}`);
        })
        .sort();
    for (const s of b.sessions) {
      const t = byDate.get(s.date);
      if (!t) fail(`${user}: the workout of ${s.date} disappeared.`);
      if (countSets(s) !== countSets(t)) fail(`${user}: the number of sets on ${s.date} changed.`);
      if (stable(flat(s, nameB, "before")) !== stable(flat(t, nameA, "after"))) fail(`${user}: the sets of ${s.date} are no longer the same.`);
      if (stable([s.notes, s.date]) !== stable([t.notes, t.date])) fail(`${user}: the notes or date of ${s.date} changed.`);
    }
    const keys = a.exercises.map((e) => keyOf(e.name));
    if (new Set(keys).size !== keys.length) fail(`${user}: duplicate exercises remain.`);
    for (const t of a.templates) for (const i of t.items) if (!nameA.has(i.exercise_id)) fail(`${user}: the plan "${t.name}" uses an exercise that doesn't exist.`);
    if (a.templates.length !== 2) fail(`${user}: expected exactly two plans.`);
  }
}

/* ---------------- the report ---------------- */

function printReport(report, log = console.log) {
  for (const [user, r] of Object.entries(report.users)) {
    log(`\n== ${user} ==`);
    const lines = [
      ...r.merged.map((x) => `  merged duplicates: ${x}`),
      ...r.renamed.map((x) => `  renamed: ${x}`),
      ...r.sameDayMerges.map((x) => `  ! ${x}`),
      ...r.removed.map((x) => `  removed (never logged by anyone): ${x}`),
      ...r.added.map((x) => `  added: ${x}`),
    ];
    for (const l of lines) log(l);
    log(`  workouts rewritten: ${r.sessionsTouched} · plans replaced: ${r.templatesBefore} → 2 · workout→plan links changed: ${r.linksChanged}`);
  }
  log("\n== Never logged by any account (removed everywhere) ==");
  log(report.deletedEverywhere.length ? report.deletedEverywhere.map((n) => `  ${n}`).join("\n") : "  none");
  for (const [name, items] of Object.entries(report.templates)) log(`\n== New plan: ${name} ==\n${items.map((i, n) => `  ${n + 1}. ${i}`).join("\n")}`);
  if (report.warnings.length) log(`\n== Check these ==\n${report.warnings.map((w) => `  ${w}`).join("\n")}`);
}

/* ---------------- running it ---------------- */

function loadEnv() {
  let text = "";
  try {
    text = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2].trim();
    if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}

function parseArgs(argv) {
  const o = { apply: false, aliases: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value.`);
      return argv[++i];
    };
    if (a === "--apply") o.apply = true;
    else if (a === "--from") o.owner = val();
    else if (a === "--push-date") o.pushDate = val();
    else if (a === "--pull-date") o.pullDate = val();
    else if (a === "--alias") {
      const [from, to, ...rest] = val().split("=");
      if (!from || !to || rest.length) throw new Error('--alias needs "Old name=New name".');
      o.aliases.push([from, to]);
    } else throw new Error(`Unknown option ${a}.`);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  loadEnv();
  const site = (process.env.SYNC_URL || "").trim().replace(/\/+$/, "");
  const secret = (process.env.SYNC_SECRET || "").trim();
  if (!site || !secret) throw new Error("SYNC_URL and SYNC_SECRET must be set (in .env or the environment), the same as for `npm run sync`.");
  if (!/^https:\/\//i.test(site) && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(site)) throw new Error("SYNC_URL must start with https://.");
  const endpoint = `${site}/api/sync`;
  const auth = { Authorization: `Bearer ${secret}`, Accept: "application/json" };

  const res = await fetch(endpoint, { headers: auth, signal: AbortSignal.timeout(60_000) });
  const snap = await res.json().catch(() => null);
  if (!res.ok || !snap || snap.format !== "gym-tracker-sync") throw new Error(`The site refused the read (${res.status}): ${snap?.error ?? "no sync answer"}`);
  console.log(`Read ${Object.keys(snap.states).length} account(s) from ${site}: ${Object.keys(snap.states).join(", ")}`);

  const { states, report } = plan(snap.states, o);
  printReport(report);

  if (!o.apply) {
    console.log("\nDry run — nothing was written. Safety check passed: every logged set is still on the same exercise.");
    console.log("Run again with --apply to do it.");
    return;
  }

  const dir = process.env.CLEANUP_BACKUP_DIR || path.join(ROOT, ".data", "cleanup-backups");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = path.join(dir, `before-${stamp}.json`);
  fs.writeFileSync(backup, JSON.stringify(snap), { mode: 0o600 });
  console.log(`\nBackup of everything: ${backup}`);

  const body = JSON.stringify({ format: snap.format, version: snap.version, basedOn: snap.fingerprint, data: { accounts: snap.accounts, renames: snap.renames, states } });
  const put = await fetch(endpoint, { method: "PUT", headers: { ...auth, "Content-Type": "application/json" }, body, signal: AbortSignal.timeout(120_000) });
  const done = await put.json().catch(() => null);
  if (!put.ok) throw new Error(`The site refused the write (${put.status}), nothing was changed: ${done?.error ?? "no answer"}`);

  const again = await (await fetch(endpoint, { headers: auth, signal: AbortSignal.timeout(60_000) })).json();
  const same = Object.keys(states).every((u) => stable(again.states[u]) === stable(states[u]));
  if (!same) throw new Error("Written, but the site's copy doesn't match what was sent. Compare with the backup before doing anything else.");
  console.log(`Done: ${done.statesWritten} account(s) written, and the site's copy was read back and matches.`);
  console.log("Now run your phone sync (gymupdate) so the phone gets the same data.");
}

module.exports = { plan, verify, ALIASES };

if (require.main === module)
  main().catch((e) => {
    console.error(`\nCleanup: ${e.message}`);
    process.exitCode = 1;
  });
