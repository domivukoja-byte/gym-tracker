# Gym Tracker

Cloud workout log for resistance training — replaces `Gym.xlsx`.

- **Frontend**: React + TypeScript + Vite + Tailwind + Recharts (dashboard-first, phone-first)
- **Backend**: one Netlify Function (`netlify/functions/api.ts`) serving `/api/*`
- **Storage**: a single JSON document in Netlify Blobs — `.data/state.json` when running off Netlify
- **Sign-in**: a single-user passphrase exchanged for a signed HttpOnly session cookie
- **Data**: the workbook's 11 sessions, 23 exercises and 3 day-plan templates are seeded on
  first sign-in (`data/seed.json`, regenerated with `npm run seed`)
- **Updates**: an edited `Gym.xlsx` can be imported straight from Settings — see below

There is no third-party login provider and no other backend: the app owns its own auth,
storage and API.

## Deploying

Import the repository into Netlify — every build setting is read from `netlify.toml`
(command `npm run build`, publish `dist`).

Site configuration → Environment variables, both **secret**:

| Variable | Meaning |
| --- | --- |
| `APP_PASSPHRASE` | the sign-in passphrase — choose a long one |
| `SESSION_SECRET` | random string used to sign session cookies (`openssl rand -hex 32`) |

Until both are set, sign-in answers 503 explaining what is missing and the app stays signed
out. Nothing secret is baked into the build, and no session cookie is ever readable by
JavaScript.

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
npm test             # API suite, then the workbook-parser parity suite
npm run seed         # re-extract the seed from Gym.xlsx (Python + openpyxl)
```

### Local development

```sh
npm run build                                          # build once
APP_PASSPHRASE=dev SESSION_SECRET=dev npm run dev:netlify   # full stack on http://localhost:8899
```

`npm run dev:netlify` serves `dist/` and routes `/api/*` to the real function, using the
`.data/state.json` fallback store, so local behaviour matches production apart from Blobs
itself. For hot reload, run `npm run dev` alongside it — Vite proxies `/api` to 8899.

## Layout

- `src/` — SPA (pages: Dashboard, Log, History, Exercises, Settings)
- `netlify/functions/api.ts` — the API: routing, auth and every endpoint
- `netlify/lib/` — passphrase sessions, the store adapter and the data model
- `src/lib/workbook.ts` — reads a workbook grid into app data (pure; no spreadsheet library)
- `src/components/WorkbookImport.tsx` — the Settings import card
- `data/seed.json` — Excel history export
- `tools/` — the local stack, the API test, the parity test and the Excel extractor
- e1RM formulas live in `src/lib/fitness.ts`, transcribed exactly from the workbook's 1RM calc sheet.

`read-excel-file` is loaded on demand, so its ~52 kB is a separate chunk that only downloads
when someone opens the import card.

## Security notes

- Sessions are an expiry plus an HMAC-SHA256 signature keyed by `SESSION_SECRET`, so a cookie
  cannot be forged or extended client-side.
- Passphrases are compared through a fixed-length digest in constant time, and repeated
  failures are throttled per IP (in-memory, so best effort on serverless — pick a long
  passphrase).
- State-changing requests must be same-origin; every response is `private, no-store`.
