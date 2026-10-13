# Gym Tracker

Cloud workout log for resistance training — replaces `Gym.xlsx`.

- **Frontend**: React + TypeScript + Vite + Tailwind + Recharts (dashboard-first, phone-first)
- **Data**: your 9 Excel sessions, 23 exercises and day-plan templates are seeded on first
  sign-in (`data/seed.json`, regenerated with `npm run seed`).

The app signs in with a single-user passphrase. There is no third-party login provider and
no Freebuff dependency in the shipped app.

## Deployment A — Netlify (current)

Static SPA in `dist/` plus one Netlify Function at `netlify/functions/api.ts`
(`config.path = "/api/*"`). Storage is a single JSON document in **Netlify Blobs**; off
Netlify the API falls back to `.data/state.json` so it runs and tests locally.
Sign-in is a single-user **passphrase** exchanged for a signed HttpOnly session cookie.

Site configuration → Environment variables (both **secret**):

| Variable | Meaning |
| --- | --- |
| `APP_PASSPHRASE` | the sign-in passphrase — choose a long one |
| `SESSION_SECRET` | random string used to sign session cookies (`openssl rand -hex 32`) |

Build/deploy settings live in `netlify.toml` (command `npm run build:web`, publish `dist`).
Until both variables are set, sign-in returns 503 with an explanatory message and the app
stays signed out.

## Deployment B — Cloudflare Worker on Freebuff Sites (legacy, retired)

- **Backend**: Cloudflare Worker (Hono) + D1 (SQL), `Sign in with Freebuff`
- `worker/` holds the routes, D1 schema/seed (`worker/db.ts`) and the OneDrive sync
- Deployed from this workspace via the Sites tool; `deploy-manifest.json` is its manifest

This variant is no longer served by the SPA — release builds offer the passphrase form only,
so it now stands alone and is kept for reference (and for its OneDrive/Excel two-way sync).
The Netlify endpoints for that sync exist but report `configured: false`, so Settings shows
its "not enabled yet" state. A deployment already running an older build keeps working.

## Commands

```sh
npm install
npm run typecheck               # tsc --noEmit (src, worker and netlify)
npm run build:web               # dist/ only — the Netlify build
npm run build                   # dist/ + worker.js — the Worker build
npm run worker:dev              # local workerd server on http://localhost:8787 (.dev.vars)
node tools/test-netlify-api.cjs # end-to-end API test (bundles the function like Netlify)
python tools/extract_gym.py     # re-extract seed from Gym.xlsx
```

Local dev auth for the Worker uses the development Freebuff client (`sites_enable_auth`
output in `.dev.vars`); the deployed Worker uses the injected production client. No secrets
in code.

## Layout

- `src/` — SPA (pages: Dashboard, Log, History, Exercises, Settings)
- `netlify/functions/api.ts` — the Netlify API (routing + auth + all endpoints)
- `netlify/lib/` — passphrase sessions, the store adapter and the data model
- `worker/` — the legacy Worker API and OneDrive sync
- `data/seed.json` — Excel history export
- e1RM formulas live in `src/lib/fitness.ts`, transcribed exactly from the workbook's 1RM calc sheet.
