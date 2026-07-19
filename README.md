# TL Boss Tracker

TL Boss Tracker is a shared respawn tracker for *Throne and Liberty*. It covers Elite territories, normal open-world bosses, and dungeon bosses in a map-driven interface.

<p align="center">
  <a href="https://tnlbosstracker.com/"><strong>Open the live tracker</strong></a>
</p>

<p align="center">
  <img alt="Cloudflare Workers" src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white">
  <img alt="Cloudflare D1" src="https://img.shields.io/badge/Persistence-Cloudflare_D1-F38020">
  <img alt="Tests" src="https://img.shields.io/badge/tests-node--test-3da35a">
  <img alt="No framework" src="https://img.shields.io/badge/frontend-vanilla_JS-f7df1e?logo=javascript&logoColor=111">
</p>

![Tracked boss alerts panel](docs/images/alerts-panel.png)

## What it tracks

| Category | Cycle | Scope |
| --- | --- | --- |
| Elite bosses | 4 hours in Laslan and Stonegard; 6 in Talandre and Nix | One editable timer per territory, plus the last known boss location |
| Normal bosses | Estimated 75 minutes to 3 hours | 30 open-world locations across Laslan, Stonegard, Talandre, and Nix |
| Dungeon bosses | 6 hours by default | 9 editable timers in a dedicated view |

Every timer begins as Unknown. A kill can be recorded immediately or with a manual kill time.

## Features

- Discord OAuth sign-in and isolated boss-tracking sessions.
- Owner, writer, and reader roles enforced by the Worker.
- Session invite links expire after 24 hours; rotating an invite or removing a member invalidates the current link immediately.
- Private guest mode stored only in the current browser.
- Confirmed shared writes to D1. The browser cache is read-only startup paint, never an offline write queue.
- Session activity history with actor profiles and sanitized timer summaries. Network and abuse-investigation metadata is not returned by the audit API.
- Automatic visible-tab refresh, manual refresh cooldown, player-managed map overlays, timer resets, and manual kill-time entry.
- Optional 10-minute sound/browser alerts with a scope of off, all, or elite-dungeon.
- Per-session Discord incoming webhook notifications for timer changes and 10-minute/1-minute spawn warnings.

## Architecture

```mermaid
flowchart LR
    Browser[Browser] -->|Static assets| Assets[Cloudflare Static Assets]
    Browser -->|Discord OAuth and session APIs| Worker[Cloudflare Worker]
    Browser -->|GET/PATCH timer state| Worker
    Worker -->|Users, sessions, timers, sanitized audit| D1[(Cloudflare D1)]
    Worker -->|Encrypted per-session incoming webhook| Discord[Discord channel]
    Worker -->|Opaque HttpOnly auth cookie| Browser
```

Cloudflare Worker and D1 are the only application backend. `netlify.toml` and `netlify-redirect/` exist only to redirect the legacy Netlify site. The frontend is plain HTML, CSS, and JavaScript.

The shared cache is keyed by Discord user and boss session. It may paint the last confirmed state while the first request is loading, but editing stays disabled until D1 confirms current state. Failed writes are reverted and are not retried automatically.

## Map assets

Replacement regional maps belong in `assets/regions/`. Prefer the same geographic framing and aspect ratio. When a supplied crop changes, calibrate its reversible transform in `zones.js` so stored percentage coordinates, boss IDs, timers, sessions, and D1 records do not change.

A future world map requires one definitive global image plus a normalized `{ x, y, width, height }` rectangle for each region. Existing local percentage coordinates can then be converted into world coordinates inside the matching rectangle, and the region controls can focus the camera on those bounds. Do not enable that mode until the final image has been visually calibrated.

## Project structure

```text
.
├── assets/regions/          Territory maps
├── cloudflare/worker.js     Discord auth, session, timer, and audit APIs
├── migrations/              Local and production D1 schema migrations
├── netlify-redirect/        Legacy redirect only
├── app.js                   UI, shared synchronization, alerts, and interactions
├── logic.js                 Testable timer and request-sequencing logic
├── zones.js                 Regions, boss locations, and dungeons
├── index.html               Application shell
├── styles.css               Interface styles
└── *.test.js                Node test suite
```

## Run locally

Use Node.js 22 to match the locked Wrangler toolchain.

Install dependencies:

```bash
npm install
```

Copy `.dev.vars.example` to the ignored `.dev.vars` file and replace every placeholder:

```dotenv
DISCORD_CLIENT_ID=your-discord-client-id
DISCORD_CLIENT_SECRET=your-discord-client-secret
DISCORD_WEBHOOK_ENCRYPTION_KEY=base64-encoded-32-byte-key
SESSION_SECRET=replace-with-a-long-random-value
APP_ORIGIN=http://localhost:8787
```

Generate the webhook encryption key with Node.js 22:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Configure the Discord application's OAuth redirect URL as `http://localhost:8787/api/auth/discord/callback`. Then apply and verify the local database before starting Wrangler:

```bash
npx wrangler d1 migrations apply tl-boss-tracker --local
npx wrangler d1 execute tl-boss-tracker --local --command "PRAGMA foreign_key_check;"
npx wrangler dev
```

Wrangler normally serves the complete application at `http://localhost:8787`.

## Discord channel notifications

Create an incoming webhook in the target Discord channel, then open **Session → Discord notifications** as the session owner and paste its URL. The Worker verifies the webhook, encrypts its bearer URL with AES-GCM, and never returns that URL to the browser again.

The channel receives confirmed timer starts/updates, estimate changes, resets, and accepted timer suggestions. A minute cron also sends one 10-minute warning and one 1-minute warning for every active boss timer. Map overlays, location pins, member changes, and invites are intentionally excluded. Messages disable Discord mentions; each user controls delivery through their channel notification settings.

## Development workflow

Use the `dev` branch for day-to-day changes so `master` stays aligned with production.

```bash
git switch dev
npm install
npm run local
```

Before merging `dev` back into `master` for a production rollout, run:

```bash
npm run verify
```

`npm run local` reapplies local D1 migrations, runs `PRAGMA foreign_key_check;`, and then opens Wrangler on localhost. `npm run dev:setup` remains available if you want to prepare local D1 without starting the server. `npm run verify` bundles the required pre-production checks into one command: test suite plus `wrangler deploy --dry-run`.

For local stability, `npm run local` serves a generated `.local-assets/` folder instead of watching the whole repository root. Re-run the command after frontend file changes if you want Wrangler to pick up a fresh static snapshot.

## Tests and packaging

```bash
npm test
npx wrangler deploy --dry-run
```

The tests cover domain calculations, Discord authentication, session roles and membership, shared and guest state, audit sanitization, migrations, routes, and the application shell.

## Production operations

Production secrets belong in Cloudflare secret storage and must never be committed. A production environment needs the same five variables listed above with production values and an HTTPS `APP_ORIGIN`. After explicit rollout approval, configure the new key with `npx wrangler secret put DISCORD_WEBHOOK_ENCRYPTION_KEY`; do not reuse `SESSION_SECRET`.

A rollout checklist for Cloudflare, including how to create the first Discord-backed owner session and enter current timers manually, lives in [docs/cloudflare-production-rollout.md](C:/Users/marca/Desktop/boss-tracker/docs/cloudflare-production-rollout.md).

Remote D1 migrations and remote deploys are intentionally not documented as copy-paste commands: both require explicit approval from the user. Validate tests, migration integrity, and the Wrangler dry run first, then obtain that approval before changing remote state.

## Security and data model

- Discord OAuth identifies each user. Authentication uses an opaque, `HttpOnly`, `SameSite=Lax` cookie backed by a hashed token in D1.
- The Worker is authoritative for owner, writer, and reader permissions and validates every timer payload.
- Guest activity stays in browser storage and never enters the shared audit history.
- `.dev.vars`, API tokens, OAuth secrets, and session secrets must remain uncommitted. `.dev.vars.example` contains placeholders only.
- `wrangler.jsonc` contains resource identifiers, not credentials.

D1 stores Discord profiles and auth sessions in `discord_users` and `auth_sessions`. Each `boss_sessions` row owns its `session_members`, `session_timers`, and `session_audit_log` records. The audit endpoint returns only session-visible actor, action, target, timestamp, and sanitized before/after data.

## Disclaimer

This community tool is not affiliated with NCSOFT or Amazon Games. Normal-boss intervals remain estimates; dungeon timers default to six hours and remain editable; Laslan and Stonegard Elite territories use the confirmed four-hour timer, while Talandre and Nix start at six hours but remain editable until the community confirms their cycle.
