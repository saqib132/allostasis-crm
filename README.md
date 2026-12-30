# Allostasis follow-up CRM

A small CRM built for a coaching practice to follow up with people who book a consultation, especially people who miss their call (no-shows).

It tracks each lead through stages (New, Upcoming, No-show, Session done, Client and so on), sends timed follow-up email sequences, logs replies from the practice's Outlook inbox, and shows a dashboard of who replied, rebooked and showed up.

## How it fits together

| Part | Runs on | In this repo |
|---|---|---|
| Website (plain HTML, CSS and JavaScript, no build step) | Vercel | the root folder, `views/` |
| Database, login and access rules | Supabase (Postgres) | described in `DATABASE.md` |
| MCP server, so an AI assistant can read and update the CRM | Supabase Edge Function | `mcp/index.ts` |
| Automations: Calendly sync, sequence sender, Outlook reply watcher, Slack alerts | n8n | not yet |
| Plain-language guide to how every rule works | | `docs/` |

The database checks for new work every 5 minutes (pg_cron) and wakes the n8n automations only when something is due, which keeps automation runs low.

## Notes

- `config.js` holds the Supabase project URL and its publishable key. That key is meant to be public: it is visible to anyone using the site, and row level security only lets signed-in, approved users read data.
- No lead data, secret keys or webhook addresses are stored in this repo. Local secrets live in `.env.local`, which git ignores.
- `.vercelignore` keeps the docs, MCP server and repo files off the live site.

## Deploying and rolling back

The live site deploys from GitHub (Vercel is connected to this repo).

- **Going live:** merging into `main` deploys to production. Work happens on other branches first; each pushed branch gets a private preview link (Vercel login required).
- **Undo the last release (seconds, no rebuild):** Vercel dashboard > allostasis-crm > Deployments > the previous production deployment > Instant Rollback. Works from any browser, including a phone.
  From a terminal in this folder: `npx vercel rollback`.
- **Go back further:** on GitHub, revert the commit or merged pull request that caused the problem. Vercel deploys the result automatically.
- **After a rollback:** Vercel stops auto-deploying until a deployment is promoted again (dashboard > Deployments > Promote, or `npx vercel promote <url>`).
