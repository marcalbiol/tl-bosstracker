# Repository guardrails

- Cloudflare Worker + D1 is the only application backend. Keep `netlify.toml` and `netlify-redirect/` only for the legacy redirect.
- Use Node.js 22 to match the locked Wrangler toolchain.
- Run `npm test` before committing.
- Apply local migrations with `npx wrangler d1 migrations apply tl-boss-tracker --local`; verify them with `npx wrangler d1 execute tl-boss-tracker --local --command "PRAGMA foreign_key_check;"`.
- Validate Worker packaging with `npx wrangler deploy --dry-run`.
- Never commit secrets. Keep local values in ignored `.dev.vars` files and placeholders only in `.dev.vars.example`.
- Work on a feature branch; do not commit changes directly to the default branch.
- Never run a remote deploy or remote D1 migration without explicit user approval.
