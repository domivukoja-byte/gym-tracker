/**
 * Sync this phone's data with the site, both ways:
 *
 *   npm run sync        (with the app stopped; gymupdate stops it and runs this for you)
 *
 * 1. Downloads every account's data from the site (SYNC_URL), using SYNC_SECRET as the key.
 * 2. Combines it with this phone's .data, using what both looked like after the last sync
 *    (.data/sync/last-sync.json) to tell who changed what — rules in netlify/lib/syncMerge.ts.
 * 3. Uploads the result to the site, then writes it here, so both places end up identical.
 *
 * Before anything is written, copies of both places' data go to .data/sync/backups/ (the newest
 * 10 of each). Versions that lost a conflict go to .data/sync/conflicts/. If a step fails, the
 * steps after it don't run; running the sync again finishes the job.
 */

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const MAX_UPLOAD_BYTES = 5_500_000;
const BACKUPS_KEPT = 10;

/** `.env`, if there is one; real environment variables win. */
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
    let value = m[2].trim();
    if (value.length >= 2 && ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'"))))
      value = value.slice(1, -1);
    process.env[m[1]] = value;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stop(message) {
  console.log(`Sync: ${message}`);
  process.exitCode = 1;
}

/** True while the local app (tools/netlify-dev.cjs) runs on this data: then its saves could race ours. */
async function appRunning(dataDir, port) {
  try {
    const pid = Number(fs.readFileSync(path.join(dataDir, ".server.pid"), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      process.kill(pid, 0); // throws if there is no such process of ours
      let cmd = "netlify-dev";
      try {
        cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      } catch {
        /* can't tell: assume it is the app */
      }
      if (cmd.includes("netlify-dev")) return true;
    }
  } catch {
    /* no pid file, or a stale one */
  }
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
}

function reason(e) {
  if (e && (e.name === "TimeoutError" || e.name === "AbortError")) return "it took too long";
  const code = e?.cause?.code ?? e?.code;
  return code ? String(code) : e instanceof Error ? e.message : String(e);
}

function explain(status, body) {
  const said = body && typeof body.error === "string" ? body.error : "";
  // Only the sync route marks its answers; anything else is a site without sync (an older version).
  if (status === 404 || ((status === 401 || status === 503) && !body?.sync))
    return "the site doesn't have sync yet. If you just updated, Netlify is probably still deploying the new version: try again in a few minutes. Nothing was changed.";
  if (status === 401)
    return "the site refused the key: SYNC_SECRET in .env must be exactly the same as SYNC_SECRET on Netlify (after changing it on Netlify, deploy again). Nothing was changed.";
  if (status === 503) return `${said || "the site isn't set up for sync."} (After changing environment variables on Netlify, deploy again.) Nothing was changed.`;
  if (status === 429) return "the site saw too many wrong keys; wait a minute. Nothing was changed.";
  return `the site answered ${status}${said ? `: ${said}` : ""}. Nothing was changed.`;
}

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** Keeps the newest `BACKUPS_KEPT` files ending in `suffix`. */
function prune(dir, suffix) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(suffix)).sort();
  } catch {
    return;
  }
  for (const old of names.slice(0, Math.max(0, names.length - BACKUPS_KEPT))) fs.rmSync(path.join(dir, old), { force: true });
}

async function main() {
  loadEnv();
  if (process.env.LOCAL_ACCOUNTS === undefined) process.env.LOCAL_ACCOUNTS = "1";
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(ROOT, ".data"));
  process.env.DATA_DIR = dataDir;
  const port = Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 8899;

  const site = (process.env.SYNC_URL || "").trim().replace(/\/+$/, "");
  const secret = (process.env.SYNC_SECRET || "").trim();
  if (!site || !secret) return stop("not set up yet: add SYNC_URL and SYNC_SECRET to .env (see .env.example). Skipped.");
  let url;
  try {
    url = new URL(site);
  } catch {
    return stop(`SYNC_URL isn't a web address: ${site}`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    return stop("SYNC_URL must start with https://, so the key never travels unencrypted.");
  if (secret.length < 32) return stop("SYNC_SECRET is too short: use at least 32 characters (see .env.example).");

  for (let tries = 0; await appRunning(dataDir, port); tries++) {
    if (tries >= 20) return stop(`the app is still running (port ${port}). Stop it first (gymstop) — gymupdate does that for you.`);
    await sleep(250);
  }

  // The same storage and merge code the site runs, bundled for plain node.
  const outfile = path.join(ROOT, ".tmp", "sync-lib.cjs");
  await esbuild.build({
    stdin: {
      contents: 'export * from "./netlify/lib/sync.ts"; export { mergeSync, sameData } from "./netlify/lib/syncMerge.ts";',
      resolveDir: ROOT,
      loader: "ts",
      sourcefile: "sync-entry.ts",
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile,
    logLevel: "silent",
  });
  for (const level of ["log", "warn", "info"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      if (!String(args[0]).includes("netlify blobs unavailable")) original(...args);
    };
  }
  const lib = require(outfile);
  const endpoint = `${site}/api/sync`;
  const auth = { Authorization: `Bearer ${secret}`, Accept: "application/json" };
  console.log(`Sync with ${site}`);

  /* 1. Both places' data. */
  const phone = await lib.exportSnapshot();
  let res;
  try {
    res = await fetch(endpoint, { headers: auth, signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    return stop(`couldn't reach the site (${reason(e)}). No internet? Nothing was changed.`);
  }
  const remote = await res.json().catch(() => null);
  if (!res.ok) return stop(explain(res.status, remote));
  if (!remote || remote.format !== lib.SYNC_FORMAT || typeof remote.fingerprint !== "string")
    return stop("the site's answer isn't sync data. Nothing was changed.");
  if (remote.version !== lib.SYNC_VERSION)
    return stop(
      `the phone and the site run different versions of the sync (${lib.SYNC_VERSION} here, ${remote.version} there). Run gymupdate, wait for Netlify to deploy, then sync again. Nothing was changed.`,
    );
  const siteData = lib.checkSyncData(remote);
  if (typeof siteData === "string") return stop(`the site's data looks wrong (${siteData}). Nothing was changed.`);
  const phoneData = lib.checkSyncData(phone);
  if (typeof phoneData === "string") return stop(`this phone's data looks wrong (${phoneData}). Nothing was changed.`);

  /* 2. What both looked like after the last sync. */
  const syncDir = path.join(dataDir, "sync");
  const baseFile = path.join(syncDir, "last-sync.json");
  let base = null;
  try {
    const saved = JSON.parse(fs.readFileSync(baseFile, "utf8"));
    const checked = saved && saved.site === site ? lib.checkSyncData(saved.data) : "a different site";
    if (typeof checked === "string") console.log("  (The record of the last sync doesn't fit, so this sync combines everything, like the first one.)");
    else base = checked;
  } catch (e) {
    if (e.code !== "ENOENT") console.log("  (The record of the last sync can't be read, so this sync combines everything, like the first one.)");
  }

  /* 3. Copies of both places, before anything changes. */
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backups = path.join(syncDir, "backups");
  writePrivate(path.join(backups, `${stamp}-phone.json`), phone);
  writePrivate(path.join(backups, `${stamp}-site.json`), remote);
  prune(backups, "-phone.json");
  prune(backups, "-site.json");

  /* 4. Combine. */
  const merged = lib.mergeSync(base, { ...phoneData, envUsers: phone.envUsers }, { ...siteData, envUsers: Array.isArray(remote.envUsers) ? remote.envUsers : [] });
  if (!merged.ok) {
    for (const problem of merged.problems) console.log(`  ! ${problem}`);
    return stop("stopped. Nothing was changed on the phone or the site.");
  }
  const result = lib.checkSyncData(merged.data);
  if (typeof result === "string") return stop(`stopped: the combined data looks wrong (${result}). Nothing was changed.`);

  /* 5. The site first: if that fails, the phone stays as it was. */
  if (!lib.sameData(result, siteData)) {
    const body = JSON.stringify({ format: lib.SYNC_FORMAT, version: lib.SYNC_VERSION, basedOn: remote.fingerprint, data: result });
    if (Buffer.byteLength(body) > MAX_UPLOAD_BYTES) return stop("too much data for one upload (over 5.5 MB). Nothing was changed.");
    let put;
    try {
      put = await fetch(endpoint, {
        method: "PUT",
        headers: { ...auth, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      return stop(`the upload failed (${reason(e)}). The phone wasn't changed; if the site was partly updated, the next sync finishes it.`);
    }
    const answer = await put.json().catch(() => null);
    if (!put.ok) return stop(put.status === 409 && answer?.error ? answer.error : explain(put.status, answer));
  }

  /* 6. Then the phone. */
  if (!lib.sameData(result, phoneData)) await lib.importData(result, phone);

  /* 7. Remember this sync, and keep the versions that lost a conflict. */
  writePrivate(baseFile, { site, syncedAt: new Date().toISOString(), data: result });
  let conflictFile = "";
  if (merged.conflicts.length) {
    conflictFile = path.join(syncDir, "conflicts", `${stamp}.json`);
    writePrivate(conflictFile, { site, syncedAt: new Date().toISOString(), conflicts: merged.conflicts });
  }

  /* 8. Report. */
  for (const line of merged.toPhone) console.log(`  site → phone: ${line}`);
  for (const line of merged.toSite) console.log(`  phone → site: ${line}`);
  for (const c of merged.conflicts)
    console.log(`  conflict: ${c.account}, ${c.what} ${c.key}: ${c.why}${c.kept === "neither" ? "" : ` (kept the ${c.kept}'s)`}`);
  if (conflictFile) console.log(`  The versions that weren't kept are saved in ${path.relative(ROOT, conflictFile)}`);
  for (const note of merged.notes) console.log(`  note: ${note}`);
  console.log(
    merged.toPhone.length || merged.toSite.length
      ? "Sync done: the phone and the site now have the same data."
      : "Sync done: already in sync, nothing to copy.",
  );
}

main().catch((e) => {
  stop(`failed: ${e instanceof Error ? e.message : e}`);
});
