/**
 * Document store for the API.
 *
 * On Netlify this is Blobs, configured automatically by the platform. Anywhere
 * else (plain `node`, the local test harness) `getStore()` throws
 * `MissingBlobsEnvironmentError`, so we fall back to a JSON file under
 * `.data/` — that keeps the API runnable and testable without credentials.
 *
 * Each account owns one document, addressed by its key (`state:paketic`), so
 * signing in as someone else can never read or write your workouts. Writes are
 * read-modify-write, so the API runs one request at a time per account
 * (`withLock`, used in `functions/api.ts`).
 *
 * Local file store, safety rules (a page load once raced a save, read a
 * half-written file, took it for "no data" and replaced the real history with
 * the built-in starting data):
 * - a file that exists but can't be read or parsed is an ERROR, never "empty";
 *   only a missing file means "no data yet";
 * - writes go to a temporary file that is renamed into place, so a reader sees
 *   the old or the new document, never half of one;
 * - the first write of each day keeps a copy of the previous version in
 *   `.data/backups/` (the newest 14 are kept).
 * `DATA_DIR` (set by `npm run dev:netlify` to an absolute path) says where the
 * files live, so which folder the server was started from doesn't matter.
 */

import { getStore } from "@netlify/blobs";

const STORE_NAME = "gym-tracker";

type Blobs = ReturnType<typeof getStore>;

/** undefined = not probed yet, null = unavailable (use the file fallback). */
let blobs: Blobs | null | undefined;

function blobsStore(): Blobs | null {
  if (blobs !== undefined) return blobs;
  try {
    blobs = getStore(STORE_NAME);
  } catch (e) {
    // Not on Netlify (plain `node`, tests). On Netlify this must not happen:
    // the function filesystem is read-only, so the file fallback fails loudly.
    console.warn(
      `netlify blobs unavailable, using the local file store: ${e instanceof Error ? e.message : String(e)}`,
    );
    blobs = null;
  }
  return blobs;
}

const dataDir = (): string => (process.env.DATA_DIR || ".data").replace(/[\\/]+$/, "");

/** One file per key, so the fallback keeps accounts apart too. */
function localFile(key: string): string {
  return `${dataDir()}/${key.replace(/[^a-z0-9._-]/gi, "_")}.json`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function readDoc<T>(key: string, options: { strong?: boolean } = {}): Promise<T | null> {
  const store = blobsStore();
  if (store) {
    let value: unknown;
    try {
      // `strong`: read the latest write even if it was made moments ago elsewhere (the sync needs that).
      value = await store.get(key, { type: "json", ...(options.strong ? { consistency: "strong" as const } : {}) });
    } catch (e) {
      if (!options.strong || (e as Error)?.name !== "BlobsConsistencyError") throw e;
      console.warn(`netlify blobs: strong reads unavailable, reading ${key} normally`);
      value = await store.get(key, { type: "json" });
    }
    return (value as T | null) ?? null;
  }
  const { readFile } = await import("node:fs/promises");
  const file = localFile(key);
  for (let attempt = 0; ; attempt++) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; // genuinely no document yet
      throw e;
    }
    try {
      return JSON.parse(text) as T;
    } catch (e) {
      // Possibly caught mid-write by a writer that isn't atomic: look again before giving up.
      if (attempt >= 4)
        throw new Error(`${file} exists but can't be read (${e instanceof Error ? e.message : String(e)}); not treating it as empty`);
      await sleep(25 * (attempt + 1));
    }
  }
}

const BACKUPS_KEPT = 14;

/** Keep yesterday's version before today's first write, so a bad day can lose at most a day. */
async function backupBeforeWrite(file: string): Promise<void> {
  const { copyFile, mkdir, readdir, rm, stat } = await import("node:fs/promises");
  const exists = async (f: string) => stat(f).then(() => true, () => false);
  if (!(await exists(file))) return;
  const dir = `${dataDir()}/backups`;
  const name = file.slice(file.lastIndexOf("/") + 1).replace(/\.json$/, "");
  const day = new Date().toISOString().slice(0, 10);
  const dest = `${dir}/${name}.${day}.json`;
  if (await exists(dest)) return;
  await mkdir(dir, { recursive: true });
  await copyFile(file, dest);
  const mine = (await readdir(dir)).filter((f) => f.startsWith(`${name}.`) && f.endsWith(".json")).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - BACKUPS_KEPT))) await rm(`${dir}/${old}`, { force: true });
}

export async function writeDoc<T>(key: string, value: T): Promise<void> {
  const store = blobsStore();
  if (store) {
    await store.setJSON(key, value);
    return;
  }
  const { mkdir, rename, rm, writeFile } = await import("node:fs/promises");
  await mkdir(dataDir(), { recursive: true });
  const file = localFile(key);
  await backupBeforeWrite(file).catch(() => undefined); // a failed backup must never block a save
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 1));
    await rename(temp, file); // atomic: readers see the old or the new document, never half of one
  } catch (e) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw e;
  }
}

export async function deleteDoc(key: string): Promise<void> {
  const store = blobsStore();
  if (store) {
    await store.delete(key);
    return;
  }
  const { rm } = await import("node:fs/promises");
  await rm(localFile(key), { force: true });
}

/** Every stored key that starts with `prefix` (e.g. `state:` for every account's workouts). */
export async function listKeys(prefix: string): Promise<string[]> {
  const store = blobsStore();
  if (store) {
    const { blobs: found } = await store.list({ prefix });
    return found.map((b) => b.key).sort();
  }
  const { readdir } = await import("node:fs/promises");
  let names: string[];
  try {
    names = await readdir(dataDir());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  // Files are named after their key (see localFile); temporary `.tmp` files and backups/ are not documents.
  const filePrefix = prefix.replace(/[^a-z0-9._-]/gi, "_");
  return names
    .filter((n) => n.startsWith(filePrefix) && n.endsWith(".json") && n.length > filePrefix.length + 5)
    .map((n) => prefix + n.slice(filePrefix.length, -5))
    .sort();
}

const locks = new Map<string, Promise<unknown>>();

/** Run `fn` after everything already queued under `name`, one at a time. */
export function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(name) ?? Promise.resolve()).catch(() => undefined).then(fn);
  locks.set(name, run);
  const clear = () => {
    if (locks.get(name) === run) locks.delete(name);
  };
  run.then(clear, clear);
  return run;
}
