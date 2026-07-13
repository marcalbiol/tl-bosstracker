# TL Boss Tracker

<p align="center">
  A shared world-boss respawn tracker for <strong>Throne and Liberty</strong>.<br>
  Track Elite territories, normal open-world bosses, and dungeon bosses from one map-driven interface.
</p>

<p align="center">
  <a href="https://tl-boss-tracker.mvrk-dev.workers.dev/"><strong>Open the live tracker</strong></a>
</p>

<p align="center">
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white">
  <img alt="Cloudflare D1" src="https://img.shields.io/badge/Persistence-Cloudflare_D1-F38020">
  <img alt="Tests" src="https://img.shields.io/badge/tests-41_passing-3da35a">
  <img alt="No framework" src="https://img.shields.io/badge/frontend-vanilla_JS-f7df1e?logo=javascript&logoColor=111">
</p>

![Tracked boss alerts panel](docs/images/alerts-panel.png)

## What it tracks

| Category | Cycle | Scope |
| --- | --- | --- |
| **Elite Bosses ★★★** | Confirmed **4 hours** | One Elite timer per territory; the next Elite may rotate to any boss location in that territory |
| **Normal Bosses** | Estimated **2–3 hours** | 30 open-world boss locations across Laslan, Stonegard, Talandre, and Nix |
| **Dungeon Bosses** | Confirmed **4 hours** | 9 dungeon timers displayed together in a dedicated tab |

Every record starts as **Unknown**. Marking a boss as defeated starts its timer, while manual kill-time entry supports reports that happened earlier.

## Main features

- Shared timers that every authorized visitor can read and update.
- Private guest sessions stored only in the current browser, with no shared API reads or writes.
- Separate Elite, Normal, and Dungeon workflows.
- Region filtering with automatic map focus.
- Toggleable approximate spawn-location overlays, visible by default on Laslan, Stonegard, and Talandre.
- Editable spawn locations: Indomitable changes are shared and audited, while Guest changes stay in that browser.
- Hover linking between map markers and timer records.
- Manual kill-time entry and per-record reset controls.
- Global **Boss alerts** panel ordered by availability.
- Optional browser notification and sound when a boss is under 10 minutes away.
- Local-first writes: changes are kept in the browser and retried after connection failures.
- Efficient synchronization: automatic refresh every 2 minutes, paused in hidden tabs, plus a manual refresh with a 15-second cooldown.
- Four-digit shared PIN with a signed, `HttpOnly`, `SameSite=Strict` session cookie.
- Persistent audit history for shared changes, including action type, before/after values, anonymous browser actor ID, timestamp, Cloudflare location metadata, Ray ID, user agent, and an irreversible HMAC of the source IP.

## Territory maps

Each territory uses its own annotated map and boss-marker coordinates.

<table>
  <tr>
    <td align="center"><strong>Laslan</strong><br><img src="assets/regions/laslan.png" alt="Laslan boss map" width="320"></td>
    <td align="center"><strong>Stonegard</strong><br><img src="assets/regions/stonegard.png" alt="Stonegard boss map" width="320"></td>
  </tr>
  <tr>
    <td align="center"><strong>Talandre</strong><br><img src="assets/regions/talandre.png" alt="Talandre boss map" width="320"></td>
    <td align="center"><strong>Nix</strong><br><img src="assets/regions/nix.png" alt="Nix boss map" width="320"></td>
  </tr>
</table>

## Architecture

```mermaid
flowchart LR
    Browser[Browser] -->|Static assets| Assets[Cloudflare Static Assets]
    Browser -->|GET / PATCH /api/state| Worker[Cloudflare Worker]
    Browser -->|POST /api/auth| Worker
    Worker -->|Validated timers + audit history| D1[(Cloudflare D1)]
    Worker -->|Signed session cookie| Browser
```

The frontend is plain HTML, CSS, and JavaScript. Static files are served without invoking the Worker. Only authentication and shared-state requests execute server code, keeping free-tier usage low.

## Project structure

```text
.
├── assets/regions/          Territory maps
├── cloudflare/worker.js     Authentication and shared-state API
├── migrations/              D1 schema migrations
├── netlify-redirect/        Legacy Netlify redirect to Cloudflare
├── app.js                   UI, timers, sync, alerts, and interactions
├── logic.js                 Testable timer/domain logic
├── zones.js                 Regions, boss locations, and dungeons
├── index.html               Application shell
├── styles.css               Throne and Liberty-inspired interface
├── wrangler.jsonc           Cloudflare Worker, assets, and D1 bindings
└── *.test.js                Node test suite
```

## Run locally

### Requirements

- Node.js 22 or newer
- npm
- A free Cloudflare account for full API/D1 development

Install dependencies:

```bash
npm install
```

Create `.dev.vars` locally. This file is ignored by Git:

```dotenv
ACCESS_PIN=0000
SESSION_SECRET=replace-with-a-long-random-value
```

Create the local D1 schema and start the full application:

```bash
npx wrangler d1 migrations apply tl-boss-tracker --local
npx wrangler dev
```

Wrangler prints the local URL, normally `http://localhost:8787`.

`npm start` is also available as a lightweight static-file server, but it does not emulate the Worker API or D1.

## Tests

```bash
npm test
```

The suite covers timer calculations, elapsed availability, state validation, authentication, shared and guest sessions, spawn overlays, audit logging, Cloudflare Worker routes, migrations, zone data, and the rendered application shell.

## Deploy to Cloudflare Free

1. Authenticate Wrangler:

   ```bash
   npx wrangler login
   ```

2. Create a D1 database:

   ```bash
   npx wrangler d1 create tl-boss-tracker --location weur
   ```

3. Replace `database_id` in `wrangler.jsonc` with the ID returned by Wrangler.

4. Apply the production migration:

   ```bash
   npx wrangler d1 migrations apply tl-boss-tracker --remote
   ```

5. Add production secrets interactively:

   ```bash
   npx wrangler secret put ACCESS_PIN
   npx wrangler secret put SESSION_SECRET
   ```

6. Deploy:

   ```bash
   npx wrangler deploy
   ```

Static asset requests are free and do not invoke the Worker. The application polls shared state every 2 minutes only while visible, substantially reducing Worker and D1 usage.

## Security notes

- Never commit `.dev.vars`, `.env`, API tokens, private keys, PINs, or session secrets.
- `ACCESS_PIN` and `SESSION_SECRET` belong in Cloudflare Secrets.
- The shared PIN is a lightweight access gate, not individual user authentication or role-based authorization.
- Timer updates are validated server-side before D1 writes.
- Audit entries do not store raw IP addresses. They store a keyed, irreversible hash suitable for correlating repeated abuse without exposing the original address.
- Guest-session activity never reaches the shared API and therefore remains local rather than appearing in the shared audit log.
- `wrangler.jsonc` contains resource identifiers, not secret credentials. Forks should replace the D1 database ID with their own.

## Data model

D1 stores one validated JSON payload per timer ID:

```sql
CREATE TABLE timers (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

Elite records store territory and last known location. Normal and dungeon records store their respawn timestamp and interval. Browser storage provides an offline queue, while D1 remains the shared source of truth.

Shared writes also append an `audit_log` record containing the action, affected timer, before/after payloads, anonymous actor identifier, request timestamp, and abuse-investigation metadata. Audit data is intentionally not exposed in the public UI; administrators can inspect it through authenticated D1 tooling.

Inspect the latest shared changes without exposing the IP hash:

```bash
npx wrangler d1 execute tl-boss-tracker --remote --command "SELECT datetime(created_at / 1000, 'unixepoch') AS changed_at, action, record_id, actor_id, country, colo, ray_id, before_payload, after_payload FROM audit_log ORDER BY id DESC LIMIT 100;"
```

## Disclaimer

This is a community tool and is not affiliated with NCSOFT or Amazon Games. Normal-boss intervals are still presented as estimates; Elite territory and dungeon cycles are tracked as confirmed four-hour cycles based on the project's current information.
