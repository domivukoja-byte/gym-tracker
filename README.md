# Gym Tracker

Cloud workout log for resistance training — replaces `Gym.xlsx`.

- **Frontend**: React + TypeScript + Vite + Tailwind + Recharts (dashboard-first, phone-first)
- **Backend**: one Netlify Function (`netlify/functions/api.ts`) serving `/api/*`
- **Storage**: one JSON document **per account** in Netlify Blobs — `.data/state-<user>.json` when running off Netlify
- **Sign-in**: username + password accounts from the `APP_USERS` environment variable, exchanged for a signed HttpOnly session cookie
- **Data**: the workbook's 12 sessions, 23 exercises and 3 day plans (`data/seed.json`, regenerated with `npm run seed`)
- **Updates**: an edited `Gym.xlsx` can be imported straight from Settings — see below

There is no third-party login provider and no other backend: the app owns its own auth,
storage and API.

## Accounts

Accounts come from one environment variable, plus anyone who signs up in the app (stored in
Netlify Database, or `.data/accounts.json` on a local run):

```sh
APP_USERS=paketic:my-password,alex:another-long-one
```

| | |
| --- | --- |
| **Format** | `username:password` pairs, separated by commas, semicolons or newlines |
| **Usernames** | lowercase letters, digits, `.`, `_`, `-` (max 32 chars), matched case-insensitively |
| **Passwords** | may contain `:` — not `,` or `;` (put that entry on its own line instead) |
| **Owner** | the **first** account listed: it is seeded with the workbook history in `data/seed.json` |
| **Other accounts** | get the same exercise catalogue and day plans, and start with no history |
| **Changing a password** | retires the sessions that account had, and only those |
| **Removing an account** | its sessions stop working; its stored workouts stay in Blobs |
| **Backups** | the owner can download a read-only copy of any account's workouts (Settings → Backups of every account) |

Each account reads and writes its own document (`state:paketic`), so no one can reach
anyone else's workouts: the API takes the username from the **signed cookie**, never from
the request. The one exception is the owner's backup download, which can only read.

## Deploying

Import the repository into Netlify — every build setting is read from `netlify.toml`
(command `npm run build`, publish `dist`).

Site configuration → Environment variables, both **secret**:

| Variable | Meaning |
| --- | --- |
| `APP_USERS` | the sign-in accounts, e.g. `paketic:a-long-password` — format above |
| `SESSION_SECRET` | random string used to sign session cookies (`openssl rand -hex 32`) |
| `SYNC_SECRET` | optional: the key the phone's sync uses (see *Syncing the phone and the site*) |

`.env` is read by the local dev server only and is git-ignored — **Netlify uses the site's
environment variables, not the file**. From the CLI:

```sh
netlify env:set APP_USERS 'paketic:a-long-password'
netlify env:set SESSION_SECRET "$(openssl rand -hex 32)"
```

### Taking accounts made on your phone to Netlify

Accounts created in the app (and password or username changes) live in `.data/accounts.json`,
which is deliberately **not** in Git — so a site deployed from GitHub starts without them. To
carry them over:

```sh
npm run accounts:export            # prints APP_USERS with password *hashes* (owner first)
npm run accounts:export -- --data  # …and writes exports/<name>-backup.json for each account
```

1. Paste the printed value into the site's `APP_USERS` environment variable (hashed entries look
   like `name:pbkdf2$…`; people sign in with the same passwords as before). Keep it out of Git.
2. Set `SESSION_SECRET` there too (people simply sign in again).
3. Each person's workouts are separate from the account: after signing in on the new site they
   use Settings → *Import workouts* → choose their `…-backup.json` (the same file Settings →
   *JSON backup* produces). Importing replaces only the dates in the file.

Plain `name:password` entries still work; hashed and plain entries can be mixed.

### Syncing the phone and the site

The phone's local app and the site each keep their own data. `npm run sync` (run it with the
app stopped; `gymupdate` can do it for you) makes them identical again, for every account:

1. it downloads everything from the site — accounts (salted hashes only) and all workouts;
2. it combines that with the phone's `.data`;
3. it uploads the result to the site, then writes it on the phone.

Nothing goes through GitHub and no build is triggered. Set it up once:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # a new key
```

- in the phone's `.env`: `SYNC_URL=https://<your-site>.netlify.app` and `SYNC_SECRET=<the key>`;
- on Netlify: the environment variable `SYNC_SECRET` with the same key, then deploy again.

How the two places are combined (`netlify/lib/syncMerge.ts`):

| | |
| --- | --- |
| **Changed in one place** | copied to the other — new or edited workouts, deletions, new accounts, password changes, renames |
| **Changed in both** | the newer edit wins (every workout, exercise and day plan records when it last changed); without times, the phone's version wins. The other version is saved in `.data/sync/conflicts/` |
| **Deleted in one, edited in the other** | the edited version is kept — except a deleted account, which stays deleted (its other workouts go to the conflicts folder) |
| **Same new username in both** | the sync stops and changes nothing: it could be two different people |
| **Data missing that the app can't delete** | e.g. accounts gone but their workouts still there (the database was unreachable): the sync stops instead of deleting them elsewhere |
| **First sync** | everything from both places is combined, so something deleted in only one place comes back once |

The phone remembers what both looked like after the last sync (`.data/sync/last-sync.json`);
that is how it tells a deletion from something new. Before each sync, copies of both places go
to `.data/sync/backups/` (the newest 10 of each). If the site changes during a sync, the upload
is refused and nothing is changed — run it again.

Until both are set, sign-in answers 503 explaining what is missing and the app stays signed
out. Nothing secret is baked into the build, and no session cookie is ever readable by
JavaScript.

## Logging a workout

Each set is a weight box and a reps box, labelled `kg` and `reps` above the columns. The + and −
buttons move the weight by that exercise's own step: **2 kg for dumbbells, 2.5 kg** for bars and
machines, editable per exercise (Exercises → edit → *Weight step*). Existing exercises are given the
right step automatically the first time the app opens them, dumbbells recognised by name.

The grey numbers in the boxes are suggestions — tapping the tick logs them as they stand.

### Progressive overload waves

Exercises can plan themselves instead of repeating the last session: Exercises → edit → **Progressive
overload plan** (on by default for bench, squat, the two curls, tricep pushdowns, incline and
overhead press; any exercise can have it). A wave is **six workouts**: five that climb in reps, then
a deload. The app does not guess where in the wave you are — each exercise with the plan on shows a
**Workout in wave** row of buttons (1 to 5, and *Deload*) on its card in the log. The number you pick
is saved with that day's workout; it starts on the number after the exercise's last one (1 after a
deload). Tap the chosen number again to clear it.

**Marking one workout numbers the rest.** When a workout gets a number that is new or different, every
other workout of that exercise is numbered to match: the ones before count down from it (3, 2, 1, then
6 and 5 of the wave before …), the ones after count up (5, 6, then 1 of the next wave …). Changing the
number of any workout later re-bases all of them the same way. Only days with a completed working set
of the exercise count as workouts; warm-up-only days, other exercises and the sets themselves are never
touched, and saving a day without changing its number (or just editing its sets) renumbers nothing.
If you repeat a workout on purpose (a row you didn't finish) and give it the same number again, the
numbers before it therefore shift down by one.

The targets are built from **one workout only: the latest one marked 1 before the day** (open an
older day and mark it 1 if the wave started before you used the buttons). Nothing else in the history
is read.

| Workout | Target |
| --- | --- |
| **1** | yours to set. If there was an earlier wave, the suggestion is its workout 1 with every weight one step heavier and the same reps |
| **2-5** | the workout 1 weights, the reps climbing as in the wave-1 table: `7,6 · 6,6` → `7,7 · 6,6` → `8,7 · 7,6` → `8,8 · 7,7` → `8,8 · 8,7` (+1 +2 +2 +1 reps on sets 1-4 by workout 5; sets after the fourth follow the fourth) |
| **6 (deload)** | the weight of the exercise's last deload (about 85 % of the wave's top weight when there has been none), first two sets at workout 1's first-set reps + 3, the others + 1 |

Reps never go above 12, and every weight is a multiple of the exercise's step. There are no primers
or tests: the next wave starts when you mark the next workout 1. If there is no workout 1 to build
from, the card says so and the log suggests your last session as usual
(`src/lib/overload.ts`, `tools/test-overload.cjs`; the number is stored as `wave_position` on the
workout's exercise).

## Nutrition

A plain calorie, macro and weight diary, per account — not a nutrition app. Open it with the **Nutrition**
button on the dashboard (it is deliberately not a tab yet). The page has the selected day (calories against
the day's goal, protein / carbs / fat against their goals), a form to type a day in (calories, protein,
carbs, fat, body weight), trends (calories against the goal, weight; 30 / 90 days or all), the recent
days, the goals, and the Cronometer import.

**The calorie goal** follows your weight, the way Cronometer's energy settings do:

- BMR is Mifflin-St Jeor — `10·kg + 6.25·cm − 5·age + 5` (men) or `− 161` (women) — so it needs your sex,
  age and height (in Goals). 74 kg, 178 cm and 23 years give Cronometer's 1743 kcal.
- Baseline activity is a share of BMR: none 0, sedentary 0.2, lightly active 0.375, moderately active 0.5,
  very active 0.9; or *custom*, a fixed number of kcal a day.
- Exercise calories (imported from Cronometer's exercises file, never listed in the app) are added to the
  goal of the day they were burned on, unless you switch that off.
- An optional adjustment (negative to cut, positive to bulk), or a **fixed** goal instead of all of the
  above (the day's exercise is still added).
- Each day is worked out from the latest weigh-in on or before it, so the goal moves as your weight does,
  and older days keep the goal they had. The macro goals are plain grams per day.

**Importing from Cronometer**: on the page, choose its exported CSV files — any of the three, in any order.
A file is recognised by its columns, not its name (`exercises (1).csv` is still the exercises file):

| File | Used for |
| --- | --- |
| daily summary | calories (`Energy (kcal)`) and `Protein`, `Carbs` (total, not net) and `Fat` in grams; every other column is ignored |
| biometrics | weigh-ins (`Weight` rows, kg or lb; the last one of a day) |
| exercises | calories burned per day (Cronometer writes them as negative numbers), summed |

Dates in the files replace what the app has for the same dates and fields (calories and macros, weight,
exercise); other days and anything you typed for other dates stay. Importing the same files again changes
nothing. The files are read in the browser, so only plain rows reach the server.

Days are stored in each account's document (`nutrition`, and `nutrition_settings` for the goals), so they
are in the JSON backup, restored by Settings → Import workouts, and merged by the phone ⇄ site sync like
workouts, by date (`netlify/lib/nutrition.ts`, `src/lib/nutrition.ts`, `src/lib/cronometer.ts`;
`tools/test-nutrition.cjs` and `tools/test-nutrition-page.cjs` test the maths, the file reader on real
exports, and what the page shows).

## Importing an updated workbook

When `Gym.xlsx` changes, Settings → **Import from Excel** brings the new rows in. Pick the
file (or drop it on the card); it is read **in the browser** — the workbook itself is never
uploaded, only the rows it contains.

Nothing is written until you confirm. First a dry run, which reports exactly what the file
would change:

| | |
| --- | --- |
| **Sessions** | the dates present in the file replace those dates in the app; every other date is untouched |
| **Notes & day plan** | carried over on a replaced date — a spreadsheet has no such fields |
| **Exercises** | matched by id, then by name; only genuinely new ones are added, and an existing one is never modified |
| **Day plans** | added only when that id is missing, so a plan you have customised always wins |

The parser (`src/lib/workbook.ts`) is pinned to the extractor that produces `data/seed.json`;
`npm test` asserts the two agree on the real workbook, cell for cell.

## Commands

```sh
npm install
npm run typecheck    # tsc --noEmit
npm run build        # dist/ — the SPA
npm test             # API suite, workbook-parser parity, logging, the phone ⇄ site sync, overload waves
npm run sync         # sync this phone's data with the site (app stopped; see above)
npm run seed         # re-extract the seed from Gym.xlsx (Python + openpyxl)
```

### Local development

```sh
cp .env.example .env      # fill in SESSION_SECRET (APP_USERS is optional locally)
npm run build             # build once
npm run dev:netlify       # full stack on http://localhost:8899
```

`npm run dev:netlify` reads `.env` (real environment variables win over the file), serves
`dist/` and routes `/api/*` to the real function, using the `.data/state_<user>.json`
fallback store — so local behaviour matches production apart from Blobs itself. For hot
reload, run `npm run dev` alongside it — Vite proxies `/api` to 8899. Set `HOST=0.0.0.0` to
reach it from other devices on your network.

**Accounts without Netlify Database.** A local run sets `LOCAL_ACCOUNTS=1`, so "Create an
account" on the sign-in screen and Settings → Change username / Change password / Delete
account all work, storing salted password hashes in `.data/accounts.json`. Renaming an
`APP_USERS` account records the old name in `.data/account-renames.json` so it stops signing
in. Back up `.data/` to keep accounts and workouts.

**Rest-timer alerts on a phone (Termux).** The timer's countdown runs from the clock, so it is
right after the screen has been off. A web page can't make a sound with the screen off, and playing
audio from it makes Android pause your music, so on Termux the local server posts the alerts as
notifications instead (one for 10 s left, one for the end of the rest, each sent 3 s early to allow for
delivery time) using Termux:API. To
turn it on: install the **Termux:API** app from the same place as Termux (F-Droid), run
`pkg install termux-api` in Termux, allow notifications for Termux:API in Android's settings, and
restart the server — it prints `rest alerts: Termux notifications`. Without it the page beeps by
itself while it is on screen. `REST_ALERTS=off` disables the notifications. See
`netlify/lib/restAlerts.ts`.

**Importing a workbook.** Settings → Import from Excel takes a file from the device or a
OneDrive / SharePoint share link (one-off, not a sync). For a link the server downloads the
file — only Microsoft hosts, https only, every redirect re-checked — and the browser parses it
and shows the usual preview. The link must allow viewing without signing in ("Anyone with the
link"); links limited to your organisation can't be fetched, so download those and choose the file.

## Layout

- `src/` — SPA (pages: Dashboard, Log, History, Exercises, Settings)
- `netlify/functions/api.ts` — the API: routing, auth and every endpoint
- `netlify/lib/accounts.ts` — the `APP_USERS` account list, stored accounts (database or local file) and password checks
- `netlify/lib/remoteWorkbook.ts` — downloads a workbook from a pasted share link
- `netlify/lib/restAlerts.ts` — rest-timer notifications for a local Termux server
- `netlify/lib/session.ts` — signed session cookies, CSRF and the sign-in throttle
- `netlify/lib/state.ts` — the data model, one document per account
- `src/lib/overload.ts` — the progressive-overload waves (pure; reads the logged history)
- `netlify/lib/store.ts` — Blobs, with a per-account file fallback for local runs
- `netlify/lib/sync.ts` / `syncMerge.ts` — the phone ⇄ site sync: reading and writing a place's data, and combining two
- `tools/sync.cjs` — `npm run sync`, the phone's side of it
- `src/lib/workbook.ts` — reads a workbook grid into app data (pure; no spreadsheet library)
- `src/components/WorkbookImport.tsx` — the Settings import card
- `data/seed.json` — Excel history export
- `.env.example` — template for local sign-in credentials
- `tools/` — the local stack, the API test, the parity test and the Excel extractor
- e1RM formulas live in `src/lib/fitness.ts`, transcribed exactly from the workbook's 1RM calc sheet.

`read-excel-file` is loaded on demand, so its ~52 kB is a separate chunk that only downloads
when someone opens the import card.

## Security notes

- A session cookie is `expiry.fingerprint.user.signature`, signed with HMAC-SHA256 keyed by
  `SESSION_SECRET` — a cookie cannot be forged, extended, or renamed to another account.
- The fingerprint is a digest of the account's current password, so changing a password in
  `APP_USERS` immediately retires the sessions it issued.
- Passwords are compared through a fixed-length digest in constant time, an unknown username
  does the same work as a wrong password, and repeated failures are throttled per client IP
  **and** per account (in-memory, so best effort on serverless — choose long passwords).
- State-changing requests must be same-origin; every response is `private, no-store`.
- Workouts are read and written under the signed-in username only, so one account can never
  address another's data. The only exception: the owner (first `APP_USERS` account) can
  *download* any account's backup at `GET /api/admin/backups[/<name>]` — every other method is
  refused, and other accounts get 403.
- `/api/sync` (the phone's sync) reads and replaces every account's data, so it only answers
  `Authorization: Bearer <SYNC_SECRET>` — never a cookie, so no signed-in browser or other
  site can use it — and is off until `SYNC_SECRET` (at least 32 characters) is set. Wrong keys
  are throttled; the key only travels over https. Keep it as secret as `SESSION_SECRET`.
