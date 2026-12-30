# MnQ Golf League

React + Vite + Firebase (Firestore, Auth, Cloud Functions) app for the league,
shipped as a PWA on Vercel and as Capacitor iOS/Android shells. Working
agreement, source layout and the security model live in `CLAUDE.md`; native
release steps in `RELEASE.md`.

## Commands

| | |
|---|---|
| `npm run dev` | dev server — **aimed at the live league unless `.env.local` overrides it** (see `.env.example`) |
| `npm run build` / `npm run test:run` / `npx eslint .` | the three gates every commit must pass |
| `npm run rules` | deploy `firestore.rules` |
| `firebase deploy --only functions` | deploy `functions/` |

## Deploy order

1. **App** (merge to `main`; Vercel builds it).
2. **Rules** (`npm run rules`) — after running `firestore.rules.test.mjs`; see `CLAUDE.md`.
3. **Functions** (`firebase deploy --only functions`).

Work that depends on a changed rule or function does nothing until its step runs.

## Season rollover

Admin → League → **Start New Season**. It archives the schedule, results, CTPs,
attendance, teams, players and config into `league_season_archive`, clears the
per-week collections, moves `season` in the config forward, and keeps players,
teams, course, settings, members and hole scores (the handicap history).

Before the first time: deploy the rules (`npm run rules`), or the archive write
is refused and nothing happens. Everyone needs a build that reads `config.season`
first, including the installed iOS and Android apps, which bundle their own copy;
an older one keeps writing scores into the closed season.

`LEAGUE_ID` never changes. `CURRENT_SEASON` in `src/firebase.js` is only the
fallback for a config that has never been rolled over.

## Icons

Every web-facing icon lives under `public/`, which is the only directory Vite
copies to the deploy root:

- `public/favicon.ico`, `public/favicon.svg`, `public/apple-touch-icon.png` —
  at the **site root** on purpose. Browsers probe `/favicon.ico` and iOS probes
  `/apple-touch-icon.png` directly when no `<link>` tag applies.
- `public/icons/icon-*.png` — the PWA manifest icons, referenced by
  `public/manifest.webmanifest` with absolute `/icons/...` paths.
- `public/favicon/*` — notification and pull-to-refresh icons used from JS.

Note for `npx capacitor-assets generate` (source art: `assets/logo.png`): it
writes a PWA `icons/` directory at the **repo root** and rewrites the manifest
with `../icons/...` paths. Both are wrong for this project — the repo root is
not `publicDir`, so those files never ship and every manifest icon 404s. It
also emits the icons with a `.webp` extension despite their being PNG data. If
you re-run it, move the output into `public/icons/` as `.png` and restore the
absolute paths in `public/manifest.webmanifest`. Native icons (Android
`mipmap-*`, iOS `AppIcon.appiconset`) are generated separately and are
unaffected.

