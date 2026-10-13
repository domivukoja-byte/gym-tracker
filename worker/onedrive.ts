/**
 * OneDrive / Microsoft Graph two-way sync for the "Workouts" sheet.
 *
 * Flow: Entra ID auth-code + PKCE (public client, no secret), delegated
 * Files.ReadWrite + offline_access. Tokens live in D1, scoped by user_sub.
 *
 * Sync semantics (see planSync in sheet.ts): each date's canonical hash is
 * stored after every sync; only differences from that baseline move.
 * Conflicts (both sides changed) resolve in the app's favor and are reported.
 */
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Bindings, D1Like } from "./types";
import {
  colLetter,
  hashSession,
  mapSetsToBlock,
  numOrNull,
  parseSheet,
  planSync,
  type ParsedSheet,
  type SheetCell,
  type SheetSessionItem,
  type SheetSlot,
} from "./sheet";

const GRAPH = "https://graph.microsoft.com/v1.0";
const SCOPES = "Files.ReadWrite offline_access";
const BATCH_SIZE = 100; // statements per D1 batch

export class SyncError extends Error {
  status: ContentfulStatusCode;
  constructor(message: string, status: ContentfulStatusCode = 400) {
    super(message);
    this.status = status;
  }
}

export interface SyncResult {
  connected: boolean;
  pulled: string[];
  pushed: string[];
  conflicts: string[];
  /** Exercises created in the app from sheet headers. */
  created: string[];
  /** New exercise blocks appended to the sheet's column matrix. */
  extended: string[];
  unchanged: number;
}

export interface OdStatus {
  configured: boolean;
  connected: boolean;
  shareUrl: string | null;
  lastSyncAt: number | null;
  workbook: string | null;
}

interface OdRow {
  user_sub: string;
  share_url: string | null;
  drive_item_id: string | null;
  workbook: string | null;
  access_token: string | null;
  refresh_token: string | null;
  expires_at: number;
  hashes: string;
  last_sync_at: number;
  pending: string | null;
}

/* ---------------- small crypto / encoding helpers ---------------- */

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256b64url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return b64url(new Uint8Array(digest));
}

/** Graph sharing-URL token: "u!" + unpadded base64url of the UTF-8 URL. */
function shareToken(url: string): string {
  return "u!" + b64url(new TextEncoder().encode(url));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------------- config / row access ---------------- */

function clientConfig(env: Bindings): { tenant: string; clientId: string } {
  const tenant = env.ONEDRIVE_TENANT?.trim();
  const clientId = env.ONEDRIVE_CLIENT_ID?.trim();
  if (!tenant || !clientId)
    throw new SyncError(
      "OneDrive sync is not configured yet (server is missing the Azure app registration).",
      503,
    );
  return { tenant, clientId };
}

const authority = (env: Bindings) => {
  clientConfig(env);
  return `https://login.microsoftonline.com/${env.ONEDRIVE_TENANT!.trim()}/oauth2/v2.0`;
};

async function loadRow(db: D1Like, sub: string): Promise<OdRow | null> {
  return db.prepare("SELECT * FROM onedrive WHERE user_sub = ?").bind(sub).first<OdRow>();
}

async function upsertRow(db: D1Like, sub: string, patch: Partial<OdRow>): Promise<void> {
  const cols = Object.keys(patch);
  if (!cols.length) return;
  const all = ["user_sub", ...cols];
  const vals = cols.map((c) => (patch as Record<string, unknown>)[c]);
  const sets = cols.map((c) => `${c} = excluded.${c}`).join(", ");
  await db
    .prepare(
      `INSERT INTO onedrive (${all.join(", ")}) VALUES (${all.map(() => "?").join(", ")}) ` +
        `ON CONFLICT(user_sub) DO UPDATE SET ${sets}`,
    )
    .bind(sub, ...vals)
    .run();
}

/* ---------------- OAuth (PKCE) ---------------- */

export async function startConnect(
  db: D1Like,
  sub: string,
  env: Bindings,
  shareUrl: string,
): Promise<{ url: string }> {
  clientConfig(env);
  let parsed: URL;
  try {
    parsed = new URL(shareUrl.trim());
  } catch {
    throw new SyncError("That doesn't look like a sharing URL.");
  }
  if (parsed.protocol !== "https:") throw new SyncError("The sharing URL must be https.");

  const verifier = randomToken(32);
  const state = randomToken(24);
  const challenge = await sha256b64url(verifier);
  await upsertRow(db, sub, {
    pending: JSON.stringify({ verifier, state, shareUrl: parsed.toString(), exp: Date.now() + 10 * 60_000 }),
  });

  const { clientId } = clientConfig(env);
  const redirect = `${env.APP_ORIGIN}/api/onedrive/callback`;
  const url = new URL(`${authority(env)}/authorize`);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirect);
  url.searchParams.set("scope", SCOPES);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { url: url.toString() };
}

async function tokenRequest(
  env: Bindings,
  params: Record<string, string>,
): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
  const { clientId } = clientConfig(env);
  const res = await fetch(`${authority(env)}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, ...params }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== "string") {
    const detail = typeof body.error_description === "string" ? body.error_description.split("\n")[0] : "";
    throw new SyncError(`Microsoft sign-in failed${detail ? `: ${detail}` : ""}.`, 502);
  }
  return body as { access_token: string; refresh_token?: string; expires_in: number };
}

export async function finishConnect(
  db: D1Like,
  sub: string,
  env: Bindings,
  params: URLSearchParams,
): Promise<void> {
  const row = await loadRow(db, sub);
  const pendingRaw = row?.pending;
  await upsertRow(db, sub, { pending: null }); // single-use
  if (!pendingRaw) throw new SyncError("Sign-in session expired; try connecting again.");
  const pending = JSON.parse(pendingRaw) as { verifier: string; state: string; shareUrl: string; exp: number };

  const err = params.get("error");
  if (err) {
    const detail = params.get("error_description");
    throw new SyncError(detail ? detail.split("&")[0] : `Microsoft returned "${err}".`);
  }
  const code = params.get("code");
  const state = params.get("state");
  if (!code || !state || state !== pending.state) throw new SyncError("Sign-in response was invalid.");
  if (Date.now() > pending.exp) throw new SyncError("Sign-in took too long; try connecting again.");

  const tok = await tokenRequest(env, {
    grant_type: "authorization_code",
    code,
    redirect_uri: `${env.APP_ORIGIN}/api/onedrive/callback`,
    code_verifier: pending.verifier,
  });
  const expiresAt = Date.now() + Math.max(60, tok.expires_in - 60) * 1000;
  await upsertRow(db, sub, {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token ?? null,
    expires_at: expiresAt,
    share_url: pending.shareUrl,
    hashes: "{}",
    last_sync_at: 0,
  });

  // Resolve the share URL to a drive item and remember which sheet to use.
  const res = await fetch(`${GRAPH}/shares/${shareToken(pending.shareUrl)}?$select=id,webUrl,name`, {
    headers: { Authorization: `Bearer ${tok.access_token}` },
  });
  const item = (await res.json().catch(() => null)) as { id?: string } | null;
  if (!res.ok || typeof item?.id !== "string")
    throw new SyncError("The sharing link couldn't be opened — check that it points to the workbook.");
  await upsertRow(db, sub, { drive_item_id: item.id });
}

/* ---------------- Graph access ---------------- */

async function refreshTokens(db: D1Like, sub: string, env: Bindings, row: OdRow): Promise<OdRow> {
  if (!row.refresh_token) throw new SyncError("OneDrive session expired; reconnect in Settings.", 401);
  const tok = await tokenRequest(env, {
    grant_type: "refresh_token",
    refresh_token: row.refresh_token,
  });
  const next: OdRow = {
    ...row,
    access_token: tok.access_token,
    refresh_token: tok.refresh_token ?? row.refresh_token,
    expires_at: Date.now() + Math.max(60, tok.expires_in - 60) * 1000,
  };
  await upsertRow(db, sub, {
    access_token: next.access_token,
    refresh_token: next.refresh_token,
    expires_at: next.expires_at,
  });
  return next;
}

async function graphFetch(
  db: D1Like,
  sub: string,
  env: Bindings,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  let row = await loadRow(db, sub);
  if (!row || (!row.access_token && !row.refresh_token))
    throw new SyncError("Not connected to OneDrive.", 401);
  if (row.expires_at - Date.now() < 60_000) row = await refreshTokens(db, sub, env, row);

  const send = (token: string) =>
    fetch(`${GRAPH}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...((init?.headers as Record<string, string>) ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });

  let res = await send(row.access_token!);
  if (res.status === 401 || res.status === 403) {
    row = await refreshTokens(db, sub, env, row);
    res = await send(row.access_token!);
  } else if (res.status === 429) {
    const wait = Math.min(Number(res.headers.get("Retry-After") ?? 1) || 1, 10);
    await sleep(wait * 1000);
    res = await send(row.access_token!);
  }
  return res;
}

async function graphJson<T>(
  db: D1Like,
  sub: string,
  env: Bindings,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await graphFetch(db, sub, env, path, init);
  const body = (await res.json().catch(() => null)) as T & {
    error?: { code?: string; message?: string };
  } | null;
  if (!res.ok) {
    const msg = body?.error?.message ?? `Graph request failed (${res.status}).`;
    if (res.status === 404 && /workbook|worksheet|not found/i.test(msg))
      throw new SyncError("The sheet could not be found in the workbook.", 404);
    throw new SyncError(msg, res.status === 404 ? 404 : 502);
  }
  if (!body) throw new SyncError("Empty response from OneDrive.", 502);
  return body;
}

const rangePath = (itemId: string, sheet: string, address: string) =>
  `/me/drive/items/${itemId}/workbook/worksheets/${encodeURIComponent(sheet)}/range(address='${address}')`;

async function patchRange(
  db: D1Like,
  sub: string,
  env: Bindings,
  itemId: string,
  sheet: string,
  address: string,
  values: unknown[][],
): Promise<void> {
  await graphJson(db, sub, env, rangePath(itemId, sheet, address), {
    method: "PATCH",
    body: JSON.stringify({ values }),
  });
}

/* ---------------- D1 readers ---------------- */

interface AppExercise {
  id: string;
  name: string;
  group: string;
  warmup_slots: number;
  working_sets: number;
}

async function loadAppExercises(db: D1Like, sub: string): Promise<AppExercise[]> {
  const rows = (
    await db
      .prepare(
        "SELECT id, name, muscle_group, warmup_slots, working_sets FROM exercises WHERE user_sub = ? ORDER BY order_index, id",
      )
      .bind(sub)
      .all<{ id: string; name: string; muscle_group: string; warmup_slots: number; working_sets: number }>()
  ).results;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    group: r.muscle_group,
    warmup_slots: r.warmup_slots,
    working_sets: r.working_sets,
  }));
}

/** Sessions in sheet shape: Map<date, items with exercise names>. */
async function loadAppSessions(db: D1Like, sub: string): Promise<Map<string, SheetSessionItem[]>> {
  const rows = (
    await db
      .prepare(
        `SELECT si.date AS date, e.name AS name, st.position AS pos, st.warmup AS warmup, st.reps AS reps, st.weight AS weight
         FROM session_items si
         JOIN exercises e ON e.user_sub = si.user_sub AND e.id = si.exercise_id
         JOIN sets st ON st.user_sub = si.user_sub AND st.date = si.date AND st.exercise_id = si.exercise_id
         WHERE si.user_sub = ?
         ORDER BY si.date, si.position, st.position`,
      )
      .bind(sub)
      .all<{ date: string; name: string; pos: number; warmup: number; reps: number | null; weight: number | null }>()
  ).results;

  const out = new Map<string, SheetSessionItem[]>();
  for (const r of rows) {
    const items = out.get(r.date) ?? [];
    let item = items.find((i) => i.name === r.name);
    if (!item) {
      item = { name: r.name, group: "", sets: [] };
      items.push(item);
      out.set(r.date, items);
    }
    item.sets.push({ warmup: !!r.warmup, reps: r.reps, weight: r.weight });
  }
  return out;
}

/* ---------------- exercise reconciliation ---------------- */

function slugify(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "exercise"
  );
}

const GROUPS = new Set(["PUSH", "PULL", "LEGS"]);

/** Create app-side exercises for sheet blocks that don't exist yet. */
async function createMissingExercises(
  db: D1Like,
  sub: string,
  sheetNames: { name: string; group: string; warmup: number; working: number }[],
): Promise<{ byName: Map<string, AppExercise>; created: string[] }> {
  const created: string[] = [];
  const existing = await loadAppExercises(db, sub);
  const byName = new Map(existing.map((e) => [e.name.trim().toLowerCase(), e]));
  const ids = new Set(existing.map((e) => e.id));
  let order =
    ((await db
      .prepare("SELECT COALESCE(MAX(order_index), -1) AS m FROM exercises WHERE user_sub = ?")
      .bind(sub)
      .first<{ m: number }>())?.m ?? -1) + 1;

  for (const s of sheetNames) {
    const key = s.name.trim().toLowerCase();
    if (byName.has(key)) continue;
    const base = slugify(s.name);
    let id = base;
    for (let i = 2; ids.has(id); i++) id = `${base}-${i}`;
    ids.add(id);
    const group = GROUPS.has(s.group) ? s.group : "PUSH";
    const warmup = Math.max(0, Math.min(6, s.warmup));
    const working = Math.max(1, Math.min(12, s.working));
    await db
      .prepare(
        "INSERT INTO exercises (user_sub, id, name, muscle_group, formula, warmup_slots, working_sets, order_index) VALUES (?,?,?,?,'brzycki',?,?,?)",
      )
      .bind(sub, id, s.name.trim().slice(0, 80), group, warmup, working, order++)
      .run();
    const made: AppExercise = { id, name: s.name.trim().slice(0, 80), group, warmup_slots: warmup, working_sets: working };
    byName.set(key, made);
    created.push(made.name);
  }
  return { byName, created };
}

/* ---------------- sheet column extension (app → sheet) ---------------- */

function slotsForNewBlock(startCol: number, warmup: number, working: number): SheetSlot[] {
  const slots: SheetSlot[] = [];
  for (let i = 0; i < warmup; i++)
    slots.push({ label: i === 0 ? "Warm up" : `Warm up ${i + 1}`, warmup: true, repsCol: startCol + i * 2, weightCol: startCol + i * 2 + 1 });
  for (let i = 0; i < working; i++)
    slots.push({ label: `Set ${i + 1}`, warmup: false, repsCol: startCol + (warmup + i) * 2, weightCol: startCol + (warmup + i) * 2 + 1 });
  return slots;
}

/** Append column blocks for app exercises the sheet doesn't have yet. */
async function extendSheetColumns(
  db: D1Like,
  sub: string,
  env: Bindings,
  itemId: string,
  sheetName: string,
  parsed: ParsedSheet,
  appExercises: AppExercise[],
  byName: Map<string, AppExercise>,
): Promise<{ blocks: Map<string, SheetSlot[]>; extended: string[] }> {
  const blocks = new Map<string, SheetSlot[]>();
  for (const ex of parsed.exercises) blocks.set(ex.name.trim().toLowerCase(), ex.slots);
  const extended: string[] = [];

  const sheetHas = new Set(parsed.exercises.map((e) => e.name.trim().toLowerCase()));
  const missing = appExercises.filter((e) => !sheetHas.has(e.name.trim().toLowerCase()));
  if (!missing.length) return { blocks, extended };

  let start = 2; // C: col A dates, col B spacer (matches the original layout)
  for (const ex of parsed.exercises) for (const s of ex.slots) start = Math.max(start, s.weightCol + 2);

  for (const ex of missing) {
    const warmup = Math.max(0, Math.min(6, ex.warmup_slots));
    const working = Math.max(1, Math.min(12, ex.working_sets));
    const width = (warmup + working) * 2;
    const end = start + width - 1;
    const slots = slotsForNewBlock(start, warmup, working);
    const header: SheetCell[][] = [
      [ex.group, ...Array(width - 1).fill("")],
      [ex.name, ...Array(width - 1).fill("")],
      // Row 3: slot label in the reps column, empty in the weight column.
      slots.flatMap((s) => [s.label, ""]),
    ];
    await patchRange(db, sub, env, itemId, sheetName, `${colLetter(start)}1:${colLetter(end)}3`, header);
    blocks.set(ex.name.trim().toLowerCase(), slots);
    byName.set(ex.name.trim().toLowerCase(), ex);
    extended.push(ex.name);
    start = end + 2;
  }
  return { blocks, extended };
}

/* ---------------- row creation for new dates ---------------- */

function blankRow(cols: number): SheetCell[] {
  return new Array(cols).fill(null);
}

/** Ensure a date row exists in the sheet (append, or insert to keep order). */
async function ensureDateRow(
  db: D1Like,
  sub: string,
  env: Bindings,
  itemId: string,
  sheetName: string,
  parsed: ParsedSheet,
  values: SheetCell[][],
  date: string,
): Promise<void> {
  if (parsed.rowByDate.has(date)) return;

  const later = [...parsed.rowByDate.keys()].sort().find((d) => d > date);
  if (later !== undefined) {
    const at = parsed.rowByDate.get(later)!; // 0-based row that shifts down
    const lastCol = colLetter(Math.max(parsed.cols - 1, 1));
    await graphJson(db, sub, env, `${rangePath(itemId, sheetName, `A${at + 1}:${lastCol}${at + 1}`)}/insert`, {
      method: "POST",
      body: JSON.stringify({ shift: "Down" }),
    });
    for (const [d, r] of [...parsed.rowByDate]) if (r >= at) parsed.rowByDate.set(d, r + 1);
    parsed.lastDateRow = Math.max(parsed.lastDateRow, at);
    parsed.lastDateRow++;
    values.splice(at, 0, blankRow(parsed.cols));
    parsed.rowByDate.set(date, at);
    await patchRange(db, sub, env, itemId, sheetName, `A${at + 1}`, [[date]]);
  } else {
    const at = parsed.lastDateRow + 1;
    while (values.length <= at) values.push(blankRow(parsed.cols));
    parsed.lastDateRow = at;
    parsed.rowByDate.set(date, at);
    await patchRange(db, sub, env, itemId, sheetName, `A${at + 1}`, [[date]]);
  }
}

/* ---------------- pull (sheet → D1) ---------------- */

async function pullDates(
  db: D1Like,
  sub: string,
  parsed: ParsedSheet,
  byName: Map<string, AppExercise>,
  dates: string[],
): Promise<string[]> {
  for (const date of dates) {
    const items = parsed.sessionsByDate.get(date) ?? [];
    const existing = await db
      .prepare("SELECT template_id, notes FROM sessions WHERE user_sub = ? AND date = ?")
      .bind(sub, date)
      .first<{ template_id: string | null; notes: string | null }>();

    const stmts: ReturnType<D1Like["prepare"]>[] = [
      db.prepare("DELETE FROM sets WHERE user_sub = ? AND date = ?").bind(sub, date),
      db.prepare("DELETE FROM session_items WHERE user_sub = ? AND date = ?").bind(sub, date),
      db.prepare("DELETE FROM sessions WHERE user_sub = ? AND date = ?").bind(sub, date),
    ];
    if (items.length) {
      stmts.push(
        db
          .prepare("INSERT INTO sessions (user_sub, date, template_id, notes) VALUES (?,?,?,?)")
          .bind(sub, date, existing?.template_id ?? null, existing?.notes ?? null),
      );
      items.forEach((item, pos) => {
        const ex = byName.get(item.name.trim().toLowerCase());
        if (!ex) return;
        stmts.push(
          db
            .prepare("INSERT INTO session_items (user_sub, date, exercise_id, position) VALUES (?,?,?,?)")
            .bind(sub, date, ex.id, pos),
        );
        item.sets.forEach((s, idx) => {
          const reps = s.reps == null ? null : Math.max(0, Math.min(999, Math.round(Number(s.reps))));
          const weight = s.weight == null ? null : Math.max(0, Math.min(2000, Number(s.weight)));
          stmts.push(
            db
              .prepare(
                "INSERT INTO sets (user_sub, date, exercise_id, position, warmup, reps, weight) VALUES (?,?,?,?,?,?,?)",
              )
              .bind(sub, date, ex.id, idx, s.warmup ? 1 : 0, reps, weight),
          );
        });
      });
    }
    for (let i = 0; i < stmts.length; i += BATCH_SIZE)
      await db.batch(stmts.slice(i, i + BATCH_SIZE));
  }
  return dates;
}

/* ---------------- push (D1 → sheet) ---------------- */

/** Write every block of a date row whose cells differ from the app's truth. */
async function pushDateRow(
  db: D1Like,
  sub: string,
  env: Bindings,
  itemId: string,
  sheetName: string,
  parsed: ParsedSheet,
  values: SheetCell[][],
  blocks: Map<string, SheetSlot[]>,
  date: string,
  appItems: SheetSessionItem[],
): Promise<void> {
  const r = parsed.rowByDate.get(date);
  if (r === undefined) return;
  const setsByName = new Map(appItems.map((i) => [i.name.trim().toLowerCase(), i.sets]));
  const curRow = values[r] ?? [];

  for (const [name, slots] of blocks) {
    if (!slots.length) continue;
    const target = mapSetsToBlock(slots, setsByName.get(name) ?? []);
    const start = slots[0].repsCol;
    const end = slots[slots.length - 1].weightCol;
    let changed = false;
    for (let i = 0; i < target.values.length; i++) {
      const v = target.values[i];
      const want = typeof v === "number" ? v : null;
      const have = numOrNull(curRow[start + i] ?? null);
      if (want !== have) {
        changed = true;
        break;
      }
    }
    if (!changed) continue;
    await patchRange(
      db,
      sub,
      env,
      itemId,
      sheetName,
      `${colLetter(start)}${r + 1}:${colLetter(end)}${r + 1}`,
      [target.values],
    );
  }
}

/* ---------------- status / disconnect / sync ---------------- */

export async function getStatus(db: D1Like, sub: string, env: Bindings): Promise<OdStatus> {
  const configured = !!(env.ONEDRIVE_CLIENT_ID && env.ONEDRIVE_TENANT);
  const row = await loadRow(db, sub);
  const connected = !!(row && (row.refresh_token || row.access_token));
  return {
    configured,
    connected,
    shareUrl: connected ? row?.share_url ?? null : null,
    lastSyncAt: connected && row?.last_sync_at ? row.last_sync_at : null,
    workbook: connected ? row?.workbook ?? null : null,
  };
}

export async function disconnect(db: D1Like, sub: string): Promise<void> {
  await db.prepare("DELETE FROM onedrive WHERE user_sub = ?").bind(sub).run();
}

export async function runSync(env: Bindings, db: D1Like, sub: string): Promise<SyncResult> {
  const empty: SyncResult = {
    connected: false,
    pulled: [],
    pushed: [],
    conflicts: [],
    created: [],
    extended: [],
    unchanged: 0,
  };
  let row = await loadRow(db, sub);
  if (!row || (!row.access_token && !row.refresh_token)) return empty;

  // 1. Drive item + worksheet name.
  let itemId = row.drive_item_id;
  if (!itemId) {
    if (!row.share_url) throw new SyncError("Reconnect OneDrive in Settings.", 401);
    const res = await graphJson<{ id: string }>(
      db,
      sub,
      env,
      `/shares/${shareToken(row.share_url)}?$select=id,webUrl,name`,
    );
    itemId = res.id;
    await upsertRow(db, sub, { drive_item_id: itemId });
    row = { ...row, drive_item_id: itemId };
  }

  // 2. Read + parse the Workouts sheet (discover its name if unknown).
  const readSheet = async (name: string) =>
    graphJson<{ address: string; values: SheetCell[][] }>(
      db,
      sub,
      env,
      `/me/drive/items/${itemId}/workbook/worksheets/${encodeURIComponent(name)}/usedRange(valuesOnly=true)`,
    );
  let sheetName = row.workbook ?? "Workouts";
  let used: { address: string; values: SheetCell[][] };
  try {
    used = await readSheet(sheetName);
    if (!row.workbook) await upsertRow(db, sub, { workbook: sheetName });
  } catch {
    const list = await graphJson<{ value: { name: string }[] }>(
      db,
      sub,
      env,
      `/me/drive/items/${itemId}/workbook/worksheets?$select=name`,
    );
    const found =
      list.value.find((s) => /workout/i.test(s.name))?.name ?? list.value[0]?.name ?? null;
    if (!found) throw new SyncError("No worksheets found in the workbook.", 404);
    sheetName = found;
    used = await readSheet(sheetName);
    await upsertRow(db, sub, { workbook: sheetName });
    row = { ...row, workbook: sheetName };
  }
  if (!Array.isArray(used.values)) throw new SyncError("The Workouts sheet is empty.", 404);
  const values = used.values;
  const parsed = parseSheet(values);

  // 3. Both sides in memory.
  const appMap = await loadAppSessions(db, sub);
  const lastHashes = (JSON.parse(row.hashes || "{}") as Record<string, string>) ?? {};
  const plan = planSync(parsed.sessionsByDate, appMap, lastHashes);

  const pushes = plan.filter((p) => p.action === "push");
  const pulls = plan.filter((p) => p.action === "pull");
  const conflicts = plan.filter((p) => p.conflict).map((p) => p.date);

  // 4. Reconcile exercises in both directions:
  //    sheet blocks missing in the app → created; app exercises missing in the
  //    sheet → new column blocks appended (headers + data).
  const { byName, created } = await createMissingExercises(
    db,
    sub,
    parsed.exercises.map((e) => ({
      name: e.name,
      group: e.group,
      warmup: e.slots.filter((s) => s.warmup).length,
      working: e.slots.filter((s) => !s.warmup).length,
    })),
  );
  const appExercises = await loadAppExercises(db, sub);
  const { blocks, extended } = await extendSheetColumns(
    db,
    sub,
    env,
    itemId,
    sheetName,
    parsed,
    appExercises,
    byName,
  );

  // 5. Pulls (sheet → D1), then row creation + pushes (D1 → sheet).
  const pulled = await pullDates(db, sub, parsed, byName, pulls.map((p) => p.date));

  const pushed: string[] = [];
  if (pushes.length) {
    for (const p of pushes) await ensureDateRow(db, sub, env, itemId, sheetName, parsed, values, p.date);
    for (const p of pushes) {
      await pushDateRow(db, sub, env, itemId, sheetName, parsed, values, blocks, p.date, appMap.get(p.date) ?? []);
      pushed.push(p.date);
    }
  }

  // 6. Record the winning hash per date as the next baseline.
  const newHashes: Record<string, string> = {};
  for (const p of plan) {
    const sh = hashSession(parsed.sessionsByDate.get(p.date) ?? []);
    const ah = hashSession(appMap.get(p.date) ?? []);
    const winning = p.action === "push" ? ah : sh;
    if (winning) newHashes[p.date] = winning;
    else delete newHashes[p.date];
  }
  await upsertRow(db, sub, { hashes: JSON.stringify(newHashes), last_sync_at: Date.now() });

  return {
    connected: true,
    pulled,
    pushed,
    conflicts,
    created,
    extended,
    unchanged: plan.filter((p) => p.action === "noop").length,
  };
}
