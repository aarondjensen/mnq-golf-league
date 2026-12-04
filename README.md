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

The season is not read from config, so a new year is a code change, done together:

1. `CURRENT_SEASON` and `LEAGUE_ID` in `src/firebase.js`.
2. `"league_2026_"` in `firestore.rules` (member doc ids) and `LEAGUE_ID` in `functions/index.js`.
3. Create the commissioner's member doc for the new `LEAGUE_ID` in the Firebase console
   (rules cannot bootstrap the first commissioner), and have players re-join.
4. Deploy in the order above, **app first**; between steps 1 and 2 the old rules still
   match the old ids, so do not leave them half-applied during play.
5. Add the new season's start date to `seasonStarts` in `src/pages/Players.jsx`.

Keeping `LEAGUE_ID` the same across years (and relying on the `season` field) would
remove steps 2–3 entirely; that is a data-model decision, not a find-and-replace.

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

