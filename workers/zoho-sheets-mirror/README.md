# zoho-sheets-mirror

Cloudflare Worker that writes the LSQ live-sheet rows into their Zoho copies (moved from the Supabase edge function
`zoho-sheets`, 9 Dec 2026). Free plan. See the header of `src/index.js` for the flow.

- Deploy: Cloudflare Workers Builds, linked to this repo with root directory `workers/zoho-sheets-mirror`, deploy command
  `npx wrangler deploy`. Every push to main redeploys.
- Database: D1 `zoho_mirror` (`schema.sql`); the two buffer queues are the `zoho_inbox` tables of D1 `lsq_inbox_2` (stage) and
  `lsq_inbox` (irrelevant), filled by the Workers lsq-webhook-buffer-2 / lsq-webhook-buffer.
- Keys only in the D1 table `auth` (Zoho refresh token, client id / secret, `lsq_key`, `admin_key`). Never in the repo.
- Health: `GET /health`. Offline check: `node test.mjs`.
- Switch on: state `started` = true (the cron does nothing until then).
