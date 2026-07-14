# Cloudflare production rollout

This rollout publishes the Discord-backed session system. Existing legacy timers are not migrated; create a new session and enter timers manually.

## Timer reset

The old `timers` and `audit_log` tables may remain in D1 for backup/rollback, but the public app reads and writes only the new Discord session tables.

## Preflight

Run everything locally first:

```bash
npm test
npx wrangler deploy --dry-run
```

Confirm the production URL you want to use for `APP_ORIGIN`.

- If you will keep `https://tnl-bosstracker.mvrk-dev.workers.dev`, the current config already matches it.
- If you will use a custom domain, update `APP_ORIGIN` in [wrangler.jsonc](C:/Users/marca/Desktop/boss-tracker/wrangler.jsonc) before deploying and add the same URL to Discord.

## Production checklist

1. Create a D1 recovery point before changing schema or data.

Cloudflare documents D1 Time Travel and `wrangler d1 time-travel restore` here:

- [Time Travel and backups](https://developers.cloudflare.com/d1/reference/time-travel/)
- [Wrangler D1 commands](https://developers.cloudflare.com/workers/wrangler/commands/d1/)

2. Configure Discord OAuth in the Discord developer portal.

- Redirect URL: `https://YOUR_APP_ORIGIN/api/auth/discord/callback`
- Scope: `identify`

3. Set production secrets in Cloudflare.

Needed values:

- `DISCORD_CLIENT_ID`
- `DISCORD_CLIENT_SECRET`
- `SESSION_SECRET`
- `INITIAL_OWNER_DISCORD_ID`

Cloudflare notes that `wrangler secret put` creates and deploys a new Worker version immediately, so prefer the dashboard if you want to avoid intermediate deploys while loading secrets:

- [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

4. Apply the remote migration.

```bash
npx wrangler d1 migrations apply tl-boss-tracker --remote
```

5. Deploy the Worker.

```bash
npx wrangler deploy
```

6. Create the first session with the owner Discord account.

- Open the site.
- Log in with the Discord user from `INITIAL_OWNER_DISCORD_ID`.
- On the setup screen, click `Create personal session`.
- Enter current timers manually.

7. Smoke test the production flow.

- Owner login works.
- Timers and history are visible in the new session after manual entry.
- Invite creation works.
- A second Discord user can join.
- Reader cannot write.
- Owner can grant write, revoke write, and kick.
- Audit log shows the new actions.

## Rollback notes

- Worker code rollback: use Cloudflare Worker version rollback if the code deploy is bad.
- D1 data rollback: use D1 Time Travel restore if a migration goes wrong.
