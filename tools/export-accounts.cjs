/**
 * Prepare this machine's accounts for another deployment (e.g. Netlify):
 *
 *   npm run accounts:export             prints the APP_USERS value — password HASHES only
 *   npm run accounts:export -- --data   also writes each person's workouts to exports/<name>-backup.json
 *
 * Accounts made in the app are kept in .data/accounts.json, which is (rightly) not in Git, so they
 * won't exist on a site deployed from GitHub. Put the printed value into the site's APP_USERS
 * environment variable (Netlify → Site configuration → Environment variables) and those accounts
 * can sign in there with the same passwords. Nothing here is a plain password, but still keep the
 * value out of the repository.
 *
 * The backups are in the same format as Settings → JSON backup: after signing in on the new site,
 * Settings → Import workouts → choose the file restores that person's history.
 */

const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const withData = process.argv.includes("--data");

/** `.env`, if there is one; real environment variables win. */
function loadEnv() {
  let text = "";
  try {
    text = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || m[1] in process.env) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}

async function main() {
  loadEnv();
  if (process.env.LOCAL_ACCOUNTS === undefined) process.env.LOCAL_ACCOUNTS = "1";
  if (!process.env.DATA_DIR) process.env.DATA_DIR = path.join(ROOT, ".data");

  const outfile = path.join(ROOT, ".tmp", "export-accounts.cjs");
  await esbuild.build({
    entryPoints: [path.join(ROOT, "netlify", "lib", "accounts.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile,
    logLevel: "silent",
  });
  // The storage layer says (once) that Netlify Blobs isn't configured and it is using local files; that is expected here.
  for (const level of ["log", "warn", "info"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      if (!String(args[0]).includes("netlify blobs unavailable")) original(...args);
    };
  }
  const { exportableAccounts, ownerUsername } = require(outfile);

  const accounts = await exportableAccounts();
  if (!accounts.length) {
    console.log("No accounts found. Nothing to export (set APP_USERS in .env or create accounts in the app first).");
    return;
  }
  const owner = await ownerUsername();
  console.log(`Accounts: ${accounts.map((a) => (a.username === owner ? `${a.username} (owner)` : a.username)).join(", ")}`);
  console.log("");
  console.log("APP_USERS for the new site — password hashes only. Paste it into the site's environment variables");
  console.log("(Netlify: Site configuration → Environment variables → APP_USERS). Do not commit it to Git:");
  console.log("");
  console.log(accounts.map((a) => `${a.username}:${a.hash}`).join(","));
  console.log("");
  console.log("The first account is the owner (it starts with the built-in workout history). The site also needs its own");
  console.log("SESSION_SECRET (openssl rand -hex 32); people sign in again there.");

  if (!withData) {
    console.log("");
    console.log("Add --data to also save each person's workouts as a backup file.");
    return;
  }
  const outDir = path.join(ROOT, "exports");
  fs.mkdirSync(outDir, { recursive: true });
  console.log("");
  for (const { username } of accounts) {
    const file = path.join(process.env.DATA_DIR, `state_${username.replace(/[^a-z0-9._-]/gi, "_")}.json`);
    let state;
    try {
      state = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      console.log(`  ${username}: no workouts saved yet — skipped`);
      continue;
    }
    const backup = {
      exercises: state.exercises ?? [],
      templates: state.templates ?? [],
      sessions: state.sessions ?? [],
      nutrition: state.nutrition ?? [],
      nutrition_settings: state.nutrition_settings?.[0] ?? null,
    };
    const target = path.join(outDir, `${username}-backup.json`);
    fs.writeFileSync(target, JSON.stringify(backup, null, 1), { mode: 0o600 });
    console.log(`  ${username}: ${backup.sessions.length} sessions → exports/${username}-backup.json`);
  }
  console.log("");
  console.log("These backups hold personal workout data: they are git-ignored; send each file only to its owner.");
}

main().catch((e) => {
  console.error(`Export failed: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 1;
});
