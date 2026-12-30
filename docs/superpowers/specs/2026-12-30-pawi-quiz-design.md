# Pawi Quiz — Design Document

Date: 2026-12-30
Scope: `pawi.jakubjanarek.com` — private, logged-in, stateful quiz with leaderboard.

## Intent

Host `quiz_interactivo_examen_2026_1_teor_a_neuroanatom_a.html` (a 52-question
neuroanatomy exam quiz in Spanish) on its own subdomain, accessible only to a small
set of logged-in users, with each user's progress saved server-side across devices and
a leaderboard ranking their best exam attempts.

## Goals

- `pawi.jakubjanarek.com` serves the quiz over HTTPS.
- Access is restricted to the users allowed by the Cloudflare Access policy.
- Progress (`answers`, `blanks`, `currentIndex`, `mode`, `finished`, `theme`, `finishedAt`)
  is stored per user in Cloudflare KV, not just in browser `localStorage`.
- The quiz still works when the Network/API is unreachable (local cache fallback).
- Users can see a leaderboard of best completed **Simulacro** (exam-mode) scores.
- Leaderboard entries with unanswered questions are clearly marked as **partial**.
- Mobile-friendly layout at phone widths (tested at 390px and 320px).

## Non-goals

- No public/anonymous access.
- No multi-tenant user administration UI; users are managed by the Access policy.
- No full attempt-history archive — only the best score plus attempt count is kept.
- No separate login/password system in the app; authentication is Cloudflare Access.
- Not touching the Hugo blog Worker (`jakub-blog`); `pawi-quiz` is a separate Worker.

## Constraints

- Repo is a Hugo blog already deployed on Cloudflare Workers, with Wrangler credentials
  in the developer environment.
- Cloudflare Access org/team domain: `janarek-industries.cloudflareaccess.com` with
  One-time PIN as the identity provider (PIN emails expire in 10 minutes).
- Access application `pawi` exists for `pawi.jakubjanarek.com`, AUD
  `9c877b10d7219b216c1d091d399187592061855b08139e53c35ed877079cc8c2`.
- Access policy `Allow Pawi and Jakub` allows `pjanarek5@gmail.com`,
  `jjanarek@gmail.com`, and `gjanarek@mp.pl`.
- Cloudflare API credentials available to the agent are read/write for Workers/KV but
  not Zero Trust Access writes (creating/editing the Access app/policy is done in the
  dashboard).

## Approaches considered

### Hosting

1. **Separate Worker `pawi-quiz` with static assets + custom domain (chosen)** — isolates
   the quiz from the blog build, allows Worker/API/KV logic, and attaches cleanly to
   `pawi.jakubjanarek.com`. `workers_dev` and preview URLs are disabled so the only
   route is through the Access-protected custom domain.
2. Add routes/API to existing `jakub-blog` Worker — mixes blog build with quiz logic;
   rejected.
3. GitHub Pages / static hosting — no server-side auth or per-user state; rejected.

### Authentication

1. **Cloudflare Access in front of the Worker (chosen)** — hosted login page, email
   one-time PIN, deny-by-default Access policy. No passwords stored, no auth code to own.
   The Worker still cryptographically validates the Access JWT on every request.
2. Custom password login inside the Worker — more code to maintain (session cookie
   signing, password secret); rejected.

Auth model implemented:
- `pawi/src/access.js` verifies `Cf-Access-Jwt-Assertion` (RS256) against the team's
  JWKS at `https://<TEAM_DOMAIN>/cdn-cgi/access/certs` (cached 5 minutes; refreshes on
  unknown `kid`). Checks signature, `alg`, `kid`, `exp`, `iss`, `aud`, and presence of
  `email`.
- `ALLOWED_EMAILS` was initially implemented in the Worker but removed: the Access
  policy is the single source of truth for who can log in. The verified JWT email is
  used as the per-user data key.
- Unauthenticated requests get `401`; Access sits in front on the live hostname and
  redirects browsers to the login page before the Worker is reached.

### State storage & sync

1. **Workers KV, one JSON blob per user + localStorage cache (chosen)** — simple,
   sufficient for a small group, no database setup.
2. D1/Durable Objects — unnecessary for small single-blob state.

Design:
- KV binding `PAWI_QUIZ_STATE`, namespace id `a58557f224654e3ea4980c1aa0634eeb`.
- State key: `progress:<email>` (lowercased email from verified JWT).
- API (all behind Access + JWT verification):
  - `GET /api/state` → stored JSON or `null`.
  - `PUT /api/state` → validates JSON object (max 128 KB), stores it, and updates
    leaderboard when applicable.
  - `DELETE /api/state` → clears current progress only; leaderboard record persists.
- Browser keeps `localStorage` (`neuro_2026_1_progress`) as offline fallback. On load,
  server state is fetched; if unavailable, local state is used. If the server says
  `null`, local cache is cleared so a reset on another device isn't resurrected.
- Saves are immediate to localStorage, debounced (400 ms) to the server, flushed with
  `keepalive` on `pagehide`/`visibilitychange`.
- Save indicator: “Progreso guardado” on success, amber “Sin conexión: guardado solo aquí”
  on failure; on mobile it shows as a fixed bottom toast.

### Leaderboard

1. **Server-computed best Simulacro score (chosen)** — Worker holds the answer key
   (`src/answer-key.js`, mirrors the quiz's 52 answers) and computes scores from saved
   state; client can't forge scores; records persist across progress resets.
2. Client-submitted score — simpler but trusts client-computed values; rejected.
3. Rank current saved states only — resets erase scores, no history; rejected.

Design:
- Trigger: `PUT /api/state` where saved state has `finished: true`, `mode: "exam"`, and
  a non-empty `finishedAt`. `finishedAt` is set by the quiz on `finishExam()` and cleared
  on new attempts; Worker only counts a new attempt when `finishedAt` differs from the
  previous saved state, so review/extra saves don't double-count. Practice (`instant`)
  finishes never count.
- Scoring: +0.1 per correct, −0.033 per wrong, 0 for blank/unanswered; max 5.20;
  equivalent /6.00 = score52 / 5.20 × 6. Rounded to 3 decimals.
- Partial: `partial = (blank > 0)`, stored with the best score. Partial entries show an
  amber `Parcial · N en blanco` badge and amber score on the board.
- Record key `leaderboard:<email>` stores `{ best: { correct, wrong, blank, total,
  score52, score60, partial, at }, attempts, lastAt }`. New best if higher score52, or
  equal score52 with fewer blanks. Attempts increment on each distinct finished attempt.
- `GET /api/leaderboard` lists `leaderboard:*`, returns entries sorted by score desc,
  then fewer blanks, then name; each entry includes rank, display name, `isMe`, scores,
  counts, `partial`, `attempts`, `lastAt` (no raw emails exposed).
- Display names map in `src/index.js`: `pjanarek5@gmail.com` → Pawi,
  `jjanarek@gmail.com` → Jakub, `gjanarek@mp.pl` → Grzegorz; unknown emails fall back
  to the local part.
- UI: “🏆 Clasificación — mejores simulacros” card on the start screen; results screen
  has “🏆 Ver clasificación”. Loaded on page start and refreshed after finishing.

### Quiz page changes

- Same single HTML file (`pawi/public/quiz_interactivo_examen_2026_1_teor_a_neuroanatom_a.html`):
  replaced localStorage-only load/save with server sync + local cache as above.
- Added `finishedAt` to state/normalize/backup import/reset paths.
- Added leaderboard card/markup, rendering, loading, and results button.
- Updated copy: “Autoguardado en tu cuenta”.

### Mobile responsiveness

- Header: non-sticky on mobile (sticky from `sm` up), compact icon-only action buttons,
  shortened mode toggle labels (“Práctica” / “Simulacro”), fixed mode toggle visibility
  bug, 102px header height at 320px width.
- Save indicator becomes a fixed bottom toast on mobile; header's `backdrop-filter` is
  disabled on mobile so the fixed toast positions relative to the viewport.
- Start screen: wrapping badge, `text-2xl` title on mobile, reduced card padding.
- Quiz: full-width “Finalizar y corregir examen” on mobile, tighter question/option
  padding, 2-column nav row (Anterior / Siguiente) with full-width “Dejar en blanco”
  below, 8-column quick navigator on mobile, 13 tablet, 18 desktop (fixed invalid
  `grid-cols-13`/`grid-cols-18` classes with arbitrary repeat() values), larger touch
  targets.
- Results: action buttons stack full-width on mobile.
- Modals: `max-h-[90vh] overflow-y-auto`.

## Files

- `pawi/wrangler.jsonc` — Worker config: name `pawi-quiz`, `src/index.js`, assets from
  `pawi/public` bound as `ASSETS` (`html_handling: none`), KV binding
  `PAWI_QUIZ_STATE`, vars `TEAM_DOMAIN` and `ACCESS_AUD`, custom domain
  `pawi.jakubjanarek.com`, `workers_dev: false`, `preview_urls: false`.
- `pawi/src/index.js` — request handler, auth check, state API, leaderboard logic.
- `pawi/src/access.js` — Access JWT verification + JWKS caching.
- `pawi/src/answer-key.js` — 52-item answer key and scoring constants.
- `pawi/public/quiz_interactivo_examen_2026_1_teor_a_neuroanatom_a.html` — quiz UI.
- `pawi/test/access.test.mjs`, `pawi/test/worker.test.mjs` — node:test suite.
- `pawi/README.md` — setup/ops notes.
- Root `package.json`: scripts `pawi:test`, `pawi:dev`, `pawi:deploy`.
- `.gitignore`: `public/` changed to `/public/` so `pawi/public/` is tracked while root
  Hugo output stays ignored.

## Deployment

```sh
npm run pawi:test
npm run pawi:deploy   # wrangler deploy -c pawi/wrangler.jsonc
```

Live worker version verified; unauthenticated `https://pawi.jakubjanarek.com/` returns
`302` to the Access login on `janarek-industries.cloudflareaccess.com`.

## Testing

- `node --test pawi/test/*.test.mjs` — 16 tests:
  - Access JWT: valid, expired, wrong audience, wrong issuer, tampered signature,
    JWKS caching.
  - Worker: unauthenticated 401, any valid Access JWT accepted, state GET/PUT/DELETE
    round-trip per email isolation, invalid PUT payloads, `/` serving quiz asset,
    localhost dev bypass.
  - Leaderboard: score computation (+0.1/−0.033/blank), ranking order, display names,
    partial flag, attempt counting per `finishedAt`, best retention, practice exclusion,
    reset retaining leaderboard.
- Mobile emulation checks at 390×844 and 320×568 (and desktop) via headless Chrome:
  no horizontal overflow on start, quiz, results, modals, leaderboard; screenshots saved
  outside the repo.

## Known notes / follow-ups

- The answer key is duplicated in `pawi/src/answer-key.js`; if quiz questions/answers
  ever change, update both the HTML and this file (or generate one from the other).
- `DISPLAY_NAMES` in `pawi/src/index.js` needs a new entry for any newly allowed user;
  otherwise the email local part is displayed.
- The Access app currently still has a dummy private destination `127.0.0.1/32` from a
  dashboard bug workaround during creation; harmless, can be removed in the dashboard.
- Access app/policy writes require Zero Trust API permissions not held by current
  tooling; user management stays in the Cloudflare dashboard.
