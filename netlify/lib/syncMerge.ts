/**
 * Phone ⇄ site sync: combining the two places' data (pure — no storage access; see
 * `tools/test-sync.cjs`).
 *
 * Both places hold the same kinds of data: stored accounts (salted password hashes), renamed
 * `APP_USERS` accounts, and one workout document per account. The phone keeps what both looked
 * like after the last successful sync (the base), so for every item it can tell who changed what:
 *
 * - changed in one place only (added, edited or deleted): that change is copied to the other place;
 * - changed in both places: the newer edit wins (each item's change time, see `ChangeTimes`); for
 *   items without a time — everything from before change times existed, and the very first sync,
 *   which has no base — the phone's version wins. The losing version is returned in `conflicts`;
 * - deleted in one place but edited in the other: the edited version is kept. Whole accounts are the
 *   exception: deleting an account is deliberate, so it wins, and the other place's workouts of
 *   that account are returned in `conflicts`;
 * - the same new username created in both places (it could be two different people): the merge
 *   refuses and explains, so the caller changes nothing.
 *
 * Renames are followed: an account renamed in one place keeps what the other place logged under
 * the old name.
 */

import type { StoredRow } from "./accounts";
import type { AppState, ChangeTimes } from "./state";

export interface SyncData {
  /** Stored accounts (database row / local file): salted hashes, never a password. */
  accounts: Record<string, StoredRow>;
  /** Renamed `APP_USERS` accounts: old name -> current name. */
  renames: Record<string, string>;
  /** One workout document per account. */
  states: Record<string, AppState>;
}

export interface SyncSide extends SyncData {
  /** Usernames in that place's `APP_USERS`: configured accounts are the same person in both places. */
  envUsers: string[];
}

export type Place = "phone" | "site";

export interface Conflict {
  account: string;
  what: "workout" | "exercise" | "day plan" | "nutrition day" | "nutrition goals" | "workouts of a deleted account";
  /** The workout's date, or the exercise's / day plan's id. */
  key: string;
  kept: Place | "neither";
  why: string;
  phone: unknown;
  site: unknown;
}

export type MergeResult =
  | {
      ok: true;
      data: SyncData;
      conflicts: Conflict[];
      /** Things worth knowing that aren't conflicts (e.g. a deletion that was not carried over). */
      notes: string[];
      /** What changes on the phone / on the site, one line per account. */
      toPhone: string[];
      toSite: string[];
    }
  | { ok: false; problems: string[] };

/* ---------------- comparing ---------------- */

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

/** JSON with object keys sorted, so equal content always gives the same text. */
export const canonical = (value: unknown): string => JSON.stringify(sortKeys(value)) ?? "undefined";

const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A workout document with its lists in a fixed order, for comparing content. */
function normalDoc(doc: AppState | undefined): unknown {
  if (!doc) return undefined;
  return {
    ...doc,
    sessions: [...doc.sessions].sort((a, b) => byString(a.date, b.date)),
    exercises: [...doc.exercises].sort((a, b) => byString(a.id, b.id)),
    templates: [...doc.templates].sort((a, b) => byString(a.id, b.id)),
    // Accounts that never used nutrition have none: an absent list and an empty one are the same.
    nutrition: [...(doc.nutrition ?? [])].sort((a, b) => byString(a.date, b.date)),
    nutrition_settings: [...(doc.nutrition_settings ?? [])],
  };
}

export const sameDoc = (a: AppState | undefined, b: AppState | undefined): boolean => same(normalDoc(a), normalDoc(b));

/** Same content everywhere (list order inside a workout document doesn't matter). */
export function sameData(a: SyncData, b: SyncData): boolean {
  if (!same(a.accounts, b.accounts) || !same(a.renames, b.renames)) return false;
  const users = new Set([...Object.keys(a.states), ...Object.keys(b.states)]);
  for (const u of users) if (!sameDoc(a.states[u], b.states[u])) return false;
  return true;
}

type Outcome<T> =
  | { pick: "same" | "phone" | "site"; value: T | undefined }
  | { pick: "conflict"; phone: T | undefined; site: T | undefined };

/** Three-way decision for one item (`undefined` = doesn't exist there). */
function merge3<T>(base: T | undefined, phone: T | undefined, site: T | undefined, eq: (a: unknown, b: unknown) => boolean = same): Outcome<T> {
  if (eq(phone, site)) return { pick: "same", value: phone };
  if (eq(phone, base)) return { pick: "site", value: site }; // only the site changed it
  if (eq(site, base)) return { pick: "phone", value: phone }; // only the phone changed it
  return { pick: "conflict", phone, site };
}

/** Which place's edit is newer. Missing times lose; equal or no times: the phone. */
function newer(phoneTime: string | undefined, siteTime: string | undefined): Place {
  return siteTime && (!phoneTime || siteTime > phoneTime) ? "site" : "phone";
}

const later = (a: string | undefined, b: string | undefined): string | undefined => (!a ? b : !b ? a : a > b ? a : b);

const other = (p: Place): Place => (p === "phone" ? "site" : "phone");

const keysOf = (...objects: (object | undefined)[]): string[] => {
  const all = new Set<string>();
  for (const o of objects) if (o) for (const k of Object.keys(o)) all.add(k);
  return [...all].sort();
};

/* ---------------- workout documents, item by item ---------------- */

interface Kind {
  list: keyof ChangeTimes;
  what: Conflict["what"];
  one: string;
  many: string;
  key: (item: { date?: string; id?: string }) => string;
}

const KINDS: Kind[] = [
  { list: "sessions", what: "workout", one: "workout", many: "workouts", key: (x) => x.date ?? "" },
  { list: "exercises", what: "exercise", one: "exercise", many: "exercises", key: (x) => x.id ?? "" },
  { list: "templates", what: "day plan", one: "day plan", many: "day plans", key: (x) => x.id ?? "" },
  { list: "nutrition", what: "nutrition day", one: "nutrition day", many: "nutrition days", key: (x) => x.date ?? "" },
  { list: "nutrition_settings", what: "nutrition goals", one: "nutrition goals update", many: "nutrition goals updates", key: (x) => x.id ?? "" },
];

type Item = { date?: string; id?: string; name?: string };

const itemsOf = (doc: AppState | undefined, kind: Kind): Item[] => (doc ? ((doc[kind.list] ?? []) as Item[]) : []);

function indexed(items: Item[], kind: Kind): Map<string, Item> {
  return new Map(items.map((it) => [kind.key(it), it]));
}

const label = (kind: Kind, key: string, item: Item | undefined): string =>
  kind.list === "sessions"
    ? `the workout of ${key}`
    : kind.list === "nutrition"
      ? `the nutrition of ${key}`
      : kind.list === "nutrition_settings"
        ? "the nutrition goals"
        : `${kind.one} “${item?.name ?? key}”`;

function mergeDoc(
  user: string,
  base: AppState | undefined,
  phone: AppState,
  site: AppState,
  conflicts: Conflict[],
  notes: string[],
): AppState {
  const out: AppState = {
    ...(base ?? {}),
    ...site,
    ...phone,
    seeded: !!(phone.seeded || site.seeded),
    exercises: [],
    templates: [],
    sessions: [],
  };
  const changed: ChangeTimes = {};

  for (const kind of KINDS) {
    const b = indexed(itemsOf(base, kind), kind);
    const p = indexed(itemsOf(phone, kind), kind);
    const s = indexed(itemsOf(site, kind), kind);
    const pt = phone.changed?.[kind.list] ?? {};
    const st = site.changed?.[kind.list] ?? {};
    const result = new Map<string, Item>();
    const times: Record<string, string> = {};
    const keep = (key: string, item: Item, time: string | undefined) => {
      result.set(key, item);
      if (time) times[key] = time;
    };

    for (const key of keysOf(Object.fromEntries(b), Object.fromEntries(p), Object.fromEntries(s))) {
      const o = merge3(b.get(key), p.get(key), s.get(key));
      if (o.pick !== "conflict") {
        const time = o.pick === "phone" ? pt[key] : o.pick === "site" ? st[key] : later(pt[key], st[key]);
        if (o.value) keep(key, o.value, time);
      } else if (o.phone && o.site) {
        const winner = newer(pt[key], st[key]);
        keep(key, winner === "site" ? o.site : o.phone, winner === "site" ? st[key] : pt[key]);
        const timed = pt[key] || st[key];
        conflicts.push({
          account: user,
          what: kind.what,
          key,
          kept: winner,
          why: timed
            ? `changed in both places; the ${winner}'s edit was newer`
            : `changed in both places; neither edit has a time, so the phone's version was kept`,
          phone: o.phone,
          site: o.site,
        });
      } else {
        // Deleted in one place, changed in the other: keep the changed version (deletions have no time).
        const place: Place = o.phone ? "phone" : "site";
        const item = (o.phone ?? o.site) as Item;
        keep(key, item, place === "phone" ? pt[key] : st[key]);
        notes.push(`${user}: ${label(kind, key, item)} was deleted on the ${other(place)} but changed on the ${place}, so it was kept.`);
      }
    }

    // The phone's order first, then anything only the site has; workouts by date.
    const ordered = [
      ...itemsOf(phone, kind).map((it) => kind.key(it)),
      ...itemsOf(site, kind).map((it) => kind.key(it)),
      ...itemsOf(base, kind).map((it) => kind.key(it)),
    ];
    const seen = new Set<string>();
    const list: Item[] = [];
    for (const key of ordered) {
      if (seen.has(key) || !result.has(key)) continue;
      seen.add(key);
      list.push(result.get(key)!);
    }
    if (kind.list === "sessions" || kind.list === "nutrition") list.sort((x, y) => byString(x.date ?? "", y.date ?? ""));
    (out as unknown as Record<string, Item[]>)[kind.list] = list;
    // Nutrition is optional: an account without any keeps the document without those fields.
    if (!list.length && (kind.list === "nutrition" || kind.list === "nutrition_settings")) delete out[kind.list];
    if (Object.keys(times).length) changed[kind.list] = times;
  }

  // Never leave a workout or day plan pointing at an exercise the merge removed.
  const have = new Set(out.exercises.map((e) => e.id));
  const used = new Set<string>();
  for (const sess of out.sessions) for (const it of sess.items) used.add(it.exercise_id);
  for (const t of out.templates) for (const it of t.items) used.add(it.exercise_id);
  for (const id of [...used].sort()) {
    if (have.has(id)) continue;
    const back = [phone, site, base].map((d) => d?.exercises.find((e) => e.id === id)).find(Boolean);
    if (!back) continue;
    out.exercises.push(back);
    have.add(id);
    const time = phone.changed?.exercises?.[id] ?? site.changed?.exercises?.[id];
    if (time) (changed.exercises ??= {})[id] = time;
    notes.push(`${user}: kept exercise “${back.name}”: it was deleted in one place but a workout or day plan still uses it.`);
  }

  if (Object.keys(changed).length) out.changed = changed;
  else delete out.changed;
  return out;
}

/* ---------------- renames ---------------- */

interface Move {
  /** The account's name in the base / the other place (renames-map entries: the original name). */
  old: string;
  next: string;
  /** Found through the renames map (an `APP_USERS` account) rather than a moved database row. */
  viaMap: boolean;
}

/** Accounts renamed in `place` since the last sync that `otherPlace` doesn't know about. */
function renamesIn(place: SyncSide, otherPlace: SyncSide, base: SyncData | null): Move[] {
  const moves: Move[] = [];
  for (const [old, next] of Object.entries(place.renames)) {
    if (otherPlace.renames[old] === next) continue; // known there already
    if (base && base.renames[old] === next) continue; // known at the last sync
    moves.push({ old, next, viaMap: true });
  }
  // A renamed stored account keeps its salted hash and creation time under the new name.
  if (base) {
    for (const [old, row] of Object.entries(base.accounts)) {
      if (place.accounts[old]) continue;
      for (const [next, r] of Object.entries(place.accounts)) {
        if (base.accounts[next] || next === old) continue;
        if (r.passwordHash === row.passwordHash && r.createdAt === row.createdAt) moves.push({ old, next, viaMap: false });
      }
    }
  }
  return moves;
}

/** Moves an account's row and workouts to its new name in `target`; returns a problem, or null. */
function moveAccount(target: SyncData, move: Move, where: string, by: Place): string | null {
  const from = move.viaMap ? (target.renames[move.old] ?? move.old) : move.old;
  const to = move.next;
  if (from === to) return null;
  const clash = (target.states[from] !== undefined && target.states[to] !== undefined) ||
    (target.accounts[from] !== undefined && target.accounts[to] !== undefined);
  if (clash)
    return `“${from}” was renamed to “${to}” on the ${by}, but ${where} also has a different account called “${to}”.`;
  if (target.states[from] !== undefined) {
    target.states[to] = target.states[from];
    delete target.states[from];
  }
  if (target.accounts[from] !== undefined) {
    target.accounts[to] = target.accounts[from];
    delete target.accounts[from];
  }
  return null;
}

/* ---------------- what changes where ---------------- */

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function describe(before: SyncData, after: SyncData, env: Set<string>, renamedTo: Set<string>): string[] {
  const lines: string[] = [];
  for (const user of keysOf(before.accounts, after.accounts, before.states, after.states)) {
    const parts: string[] = [];
    const had = before.accounts[user] !== undefined || before.states[user] !== undefined || env.has(user);
    const has = after.accounts[user] !== undefined || after.states[user] !== undefined || env.has(user);
    if (!had && has) parts.push("new account");
    else if (had && !has) parts.push("account deleted");
    else if (!renamedTo.has(user) && before.accounts[user]?.passwordHash !== after.accounts[user]?.passwordHash)
      parts.push("password updated");
    if (has)
      for (const kind of KINDS) {
        if (!had && (kind.list === "exercises" || kind.list === "templates")) continue; // a new account's built-in exercises and day plans aren't news
        const b = indexed(itemsOf(before.states[user], kind), kind);
        const a = indexed(itemsOf(after.states[user], kind), kind);
        let added = 0;
        let changedCount = 0;
        let removed = 0;
        for (const [key, item] of a) {
          if (!b.has(key)) added++;
          else if (!same(b.get(key), item)) changedCount++;
        }
        for (const key of b.keys()) if (!a.has(key)) removed++;
        if (added) parts.push(`${plural(added, kind.one, kind.many)} added`);
        if (changedCount) parts.push(`${plural(changedCount, kind.one, kind.many)} changed`);
        if (removed) parts.push(`${plural(removed, kind.one, kind.many)} deleted`);
      }
    if (parts.length) lines.push(`${user}: ${parts.join(", ")}`);
  }
  return lines;
}

/* ---------------- the merge ---------------- */

export function mergeSync(baseIn: SyncData | null, phoneIn: SyncSide, siteIn: SyncSide): MergeResult {
  const base = baseIn ? structuredClone(baseIn) : null;
  const phone = structuredClone(phoneIn);
  const site = structuredClone(siteIn);
  const problems: string[] = [];
  const notes: string[] = [];
  const conflicts: Conflict[] = [];
  const env = new Set([...phone.envUsers, ...site.envUsers]);

  /* 1. Renamed APP_USERS accounts (the map itself). */
  const renames: Record<string, string> = {};
  for (const key of keysOf(base?.renames, phone.renames, site.renames)) {
    const o = merge3(base?.renames[key], phone.renames[key], site.renames[key]);
    if (o.pick !== "conflict") {
      if (o.value !== undefined) renames[key] = o.value;
    } else if (o.phone && o.site) {
      problems.push(`“${key}” was renamed to “${o.phone}” on the phone but to “${o.site}” on the site.`);
    } else {
      renames[key] = (o.phone ?? o.site) as string; // the app never removes an entry; keep it
    }
  }

  /* 2. Follow renames, so both places (and the base) use each account's current name. */
  const phoneMoves = renamesIn(phone, site, base);
  const siteMoves = renamesIn(site, phone, base);
  for (const pm of phoneMoves)
    for (const sm of siteMoves)
      if (pm.old === sm.old && pm.next !== sm.next)
        problems.push(`“${pm.old}” was renamed to “${pm.next}” on the phone but to “${sm.next}” on the site.`);
  if (problems.length) return { ok: false, problems };
  for (const move of phoneMoves) {
    const p = moveAccount(site, move, "the site", "phone") ?? (base ? moveAccount(base, move, "the last sync", "phone") : null);
    if (p) problems.push(p);
  }
  for (const move of siteMoves) {
    const p = moveAccount(phone, move, "the phone", "site") ?? (base ? moveAccount(base, move, "the last sync", "site") : null);
    if (p) problems.push(p);
  }
  if (problems.length) return { ok: false, problems };
  const renamed = [...phoneMoves.map((m) => ({ ...m, by: "phone" as Place })), ...siteMoves.map((m) => ({ ...m, by: "site" as Place }))];

  /*
   * 2b. Things the app can't delete on their own: an account's workouts disappear only together
   * with the account, and an account record only together with its workouts. If one went
   * missing without the other, a place couldn't read its storage (e.g. the database was
   * unreachable) — treating that as deletions would delete the other place's data too.
   */
  if (base) {
    for (const [place, s] of [["phone", phone], ["site", site]] as const) {
      for (const user of Object.keys(base.states))
        if (s.states[user] === undefined && (env.has(user) || s.accounts[user] !== undefined))
          problems.push(`The workouts of “${user}” are missing on the ${place}, though the account is still there.`);
      for (const user of Object.keys(base.accounts))
        if (s.accounts[user] === undefined && s.states[user] !== undefined)
          problems.push(`The account “${user}” is missing on the ${place}, though its workouts are still there.`);
    }
    if (problems.length) {
      problems.push(
        "That looks like a storage problem (for example the site's database was unreachable), not something deleted in the app. " +
          "If it really is what you want, delete .data/sync/last-sync.json on the phone and sync again: that sync combines everything, so what's missing in one place is copied back from the other.",
      );
      return { ok: false, problems };
    }
  }

  /* 3. Stored accounts. */
  const accounts: Record<string, StoredRow> = {};
  for (const user of keysOf(base?.accounts, phone.accounts, site.accounts)) {
    const b = base?.accounts[user];
    const o = merge3(b, phone.accounts[user], site.accounts[user]);
    if (o.pick !== "conflict") {
      if (o.value) accounts[user] = o.value;
      continue;
    }
    if (o.phone && o.site) {
      if (!b && !env.has(user)) {
        problems.push(
          `There's a different account called “${user}” on the phone and on the site (each created separately — maybe two different people). ` +
            `If it's the same person, they should export a backup and delete one of the two (Settings → Delete account); if it's two people, one of them should change their username. Then sync again.`,
        );
        continue;
      }
      const winner = newer(o.phone.updatedAt, o.site.updatedAt);
      accounts[user] = winner === "site" ? o.site : o.phone;
      notes.push(`${user}: the password was changed in both places; kept the newer one (${winner}).`);
    } else {
      const deletedOn: Place = o.phone ? "site" : "phone";
      notes.push(`${user}: the account was deleted on the ${deletedOn} but changed on the ${other(deletedOn)}; it stays deleted.`);
    }
  }
  if (problems.length) return { ok: false, problems };
  const gone = (user: string): boolean => !!base?.accounts[user] && !accounts[user] && !env.has(user);

  /* 4. Workouts, per account and item by item. */
  const states: Record<string, AppState> = {};
  for (const user of keysOf(base?.states, phone.states, site.states)) {
    const b = base?.states[user];
    const p = phone.states[user];
    const s = site.states[user];
    if (gone(user)) {
      // The account was deleted: keep a copy of anything logged in the other place since the last sync.
      for (const [place, doc] of [["phone", p], ["site", s]] as const)
        if (doc && !sameDoc(doc, b))
          conflicts.push({
            account: user,
            what: "workouts of a deleted account",
            key: user,
            kept: "neither",
            why: `the account was deleted on the ${other(place)}, so its data from the ${place} was not kept`,
            phone: place === "phone" ? doc : undefined,
            site: place === "site" ? doc : undefined,
          });
      continue;
    }
    if (!p && !s) continue;
    if (!p || !s) {
      const present = (p ?? s) as AppState;
      if (b && sameDoc(present, b)) continue; // removed in one place, untouched in the other
      if (b) notes.push(`${user}: the workouts were removed on the ${p ? "site" : "phone"} but changed on the ${p ? "phone" : "site"}, so they were kept.`);
      states[user] = present;
      continue;
    }
    states[user] = sameDoc(p, s) ? p : mergeDoc(user, b, p, s, conflicts, notes);
  }

  if (!base)
    notes.unshift(
      "First sync: everything from both places was combined. Anything deleted in only one place before today is back — delete it again and from now on it stays deleted.",
    );

  const data: SyncData = { accounts, renames, states };
  const renameLine = (m: Move & { by: Place }) =>
    `${m.viaMap ? (baseIn?.renames[m.old] ?? m.old) : m.old} renamed to ${m.next} (on the ${m.by})`;
  const renamedTo = new Set(renamed.map((m) => m.next));
  return {
    ok: true,
    data,
    conflicts,
    notes,
    toPhone: [...renamed.filter((m) => m.by === "site").map(renameLine), ...describe(phone, data, new Set(phone.envUsers), renamedTo)],
    toSite: [...renamed.filter((m) => m.by === "phone").map(renameLine), ...describe(site, data, new Set(site.envUsers), renamedTo)],
  };
}
