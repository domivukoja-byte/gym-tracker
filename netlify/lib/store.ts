/**
 * Document store for the API.
 *
 * On Netlify this is Blobs, configured automatically by the platform. Anywhere
 * else (plain `node`, the local test harness) `getStore()` throws
 * `MissingBlobsEnvironmentError`, so we fall back to a JSON file under
 * `.data/` — that keeps the API runnable and testable without credentials.
 *
 * The whole dataset is a single document: one user, ~10 sessions. Writes are
 * read-modify-write, so two simultaneous writers could clobber each other;
 * the SPA serialises its saves, which is enough here.
 */

import { getStore } from "@netlify/blobs";

const STORE_NAME = "gym-tracker";
const KEY = "state";
const LOCAL_FILE = ".data/state.json";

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

export async function readDoc<T>(): Promise<T | null> {
  const store = blobsStore();
  if (store) {
    const value = await store.get(KEY, { type: "json" });
    return (value as T | null) ?? null;
  }
  try {
    const { readFile } = await import("node:fs/promises");
    return JSON.parse(await readFile(LOCAL_FILE, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function writeDoc<T>(value: T): Promise<void> {
  const store = blobsStore();
  if (store) {
    await store.setJSON(KEY, value);
    return;
  }
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(".data", { recursive: true });
  await writeFile(LOCAL_FILE, JSON.stringify(value, null, 1));
}
