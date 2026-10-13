# Gym Tracker

Cloud workout log for resistance training — replaces `Gym.xlsx`.

- **Frontend**: React + TypeScript + Vite + Tailwind + Recharts (dashboard-first, phone-first)
- **Backend**: Cloudflare Worker (Hono) + D1 (SQL) on Freebuff Sites, `Sign in with Freebuff`
- **Data**: your 9 Excel sessions, 23 exercises and day-plan templates are seeded into D1 on
  first sign-in (`data/seed.json`, regenerated with `npm run seed`).

## Commands

```sh
npm install
npm run typecheck      # tsc --noEmit
npm run build          # builds dist/ (SPA) + worker.js (bundled API)
npm run worker:dev     # local workerd server on http://localhost:8787 (uses .dev.vars)
python tools/extract_gym.py   # re-extract seed from Gym.xlsx
```

Local dev auth uses the development Freebuff client (`sites_enable_auth` output in `.dev.vars`);
the deployed site uses the injected production client. No secrets in code.

## Layout

- `src/` — SPA (pages: Dashboard, Log, History, Exercises, Settings)
- `worker/` — API (`index.ts` routes + auth wrap, `db.ts` schema migration + seed)
- `data/seed.json` — Excel history export
- `deploy-manifest.json` — Sites deploy manifest
- e1RM formulas live in `src/lib/fitness.ts`, transcribed exactly from the workbook's 1RM calc sheet.
