# Pawi Quiz (`pawi.jakubjanarek.com`)

Private single-user version of `quiz_interactivo_examen_2026_1_teor_a_neuroanatom_a.html`,
protected by Cloudflare Access and with progress stored server-side in Workers KV.

## How it works

- `pawi-quiz` Worker (config: `pawi/wrangler.jsonc`) is attached to the custom domain
  `pawi.jakubjanarek.com` (`workers_dev` and preview URLs are disabled).
- Cloudflare Access (Zero Trust) sits in front of the hostname and logs the user in.
- Who can log in is controlled by the Access application's policy in Cloudflare Zero Trust.
- On every request the Worker verifies the `Cf-Access-Jwt-Assertion` JWT against the team's
  JWKS (`https://<TEAM_DOMAIN>/cdn-cgi/access/certs`), including issuer, audience and expiry,
  and uses the JWT's `email` to key that user's data.
- Assets in `pawi/public/` are served via the `ASSETS` binding; `/` serves the quiz HTML.
- `GET /api/state`, `PUT /api/state`, `DELETE /api/state` store one JSON blob per user in
  KV (`PAWI_QUIZ_STATE`, key `progress:<email>`). The quiz page syncs its state to this API
  and keeps `localStorage` as an offline cache.
- Leaderboard: when a user saves a finished **Simulacro** (`mode: "exam"`, `finished: true`
  with a new `finishedAt` timestamp), the Worker computes the official score server-side
  from `src/answer-key.js` and updates `leaderboard:<email>` in KV with the best score,
  attempt count and partial flag (`blank > 0`). Practice-mode finishes don't count, and
  resetting current progress keeps the leaderboard history.
- `GET /api/leaderboard` returns ranked entries (display names from `DISPLAY_NAMES` in
  `src/index.js`: Pawi, Jakub, Grzegorz) with a `partial` flag for attempts with blanks.
  The start screen shows the "Clasificación" card; the results screen has a "Ver
  clasificación" button.

## Configuration

Edit `pawi/wrangler.jsonc`:

- `vars.TEAM_DOMAIN` — already set to `janarek-industries.cloudflareaccess.com`.
- `vars.ACCESS_AUD` — Application Audience (AUD) Tag of the `pawi` Access application.

## Cloudflare Access setup (one-time, dashboard)

Zero Trust > Access controls > Applications > Add an application > Self-hosted:

1. Name: `Pawi Quiz`
2. Public hostname: subdomain `pawi`, domain `jakubjanarek.com`
3. Identity providers: **One-time PIN**
4. Policy: Action **Allow**; Include:
   - `Emails` = the same address as `ALLOWED_EMAIL` (recommended), or `Everyone`
     (the Worker still enforces `ALLOWED_EMAIL` from the JWT).
5. Session duration: e.g. `720h` (30 days)
6. After creating, copy the **Application Audience (AUD) Tag** into `vars.ACCESS_AUD`.

Then deploy:

```sh
npm run pawi:deploy
```

## Local development and tests

```sh
npm run pawi:test    # node:test unit tests for JWT verification and Worker handlers
npm run pawi:dev     # wrangler dev; localhost bypasses Access for development
```
