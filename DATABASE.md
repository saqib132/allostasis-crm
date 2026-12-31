# How this CRM is put together, and how to add things

Plain-words guide for whoever changes this next (you, or Claude Code in a later session).

## The tables (Supabase project zpxgkqltcgtdrmxemrkn)

| Table | One row per | Notes |
|---|---|---|
| `leads` | person (unique email) | Stage, email sequence state, ad source. Extra fields go in `extra` (jsonb). |
| `activities` | thing that happened to a lead | The timeline. Only ever added to. Deleted with the lead. |
| `stages` | stage | The one list of stages. The app reads it at startup. |
| `activity_types` | kind of timeline entry | Label + group for each type. New types add themselves. |
| `sequences` / `sequence_steps` | email sequence / email in it | Each sequence belongs to one stage. |
| `calendly_bookings` | Calendly booking | Raw archive with UTMs and the original payloads. |
| `crm_settings` | (single row) | Global switches, e.g. pause all sending. |
| `sequence_enrollments` | `lead_id` (deleted with the lead), `seq_id` | One row per time a lead was on a sequence: started, ended, end state and reason, last email. Filled by the `leads_track_enrollment` trigger, read by `crm_sequence_stats` for the Analytics view. Never written by the app. |
| `payments` | Stripe charge (`stripe_charge_id`, unique) | Every successful Stripe payment, written only by the Stripe workflow in n8n through `crm_record_payment` / `crm_record_refund` (service role). `lead_id` is set when the payer's email matches a lead; payments from people not in the CRM stay unlinked and the `leads_link_payments` trigger attaches them when that email shows up later (history only, stage unchanged). Deleting a lead unlinks its payments. `leads.paid_cents` is the lead's total minus refunds, kept up to date by `private.crm_recalc_paid`. |
| `lead_summaries` | `lead_id` (one per lead) | The AI summary shown at the top of a lead's panel. Written only by the `lead-summary` Edge Function, with the signed-in user's token (RLS: allowed users only). `based_on_activity_at` is the newest timeline entry it read; when a newer entry exists the panel shows "New activity since" and the next click writes a fresh one. Deleting a lead deletes its summary. |
| `meta_campaigns`, `meta_adsets`, `meta_ads`, `meta_custom_conversions` | Meta id | Justin's Meta ad account, copied once a day by n8n CRM 9: names, status, goal, budget, what each ad set optimizes for, the audience (in plain words in `audience_summary`, full in `targeting`), and each ad's picture, text, button, landing page and link tags. Rows Meta no longer lists stay, marked `NOT_LISTED`. |
| `meta_ad_daily` | `ad_id` + `date` | One row per ad per day (US Central days): spend, impressions, clicks, link clicks, landing page views, Meta's Results for the ad set's goal, every action and conversion, video watch numbers, rankings. |
| `meta_ad_breakdowns` | `ad_id` + `date` + `kind` + `k1` + `k2` | The same numbers split by age and gender (`kind = age_gender`) and by where the ad was shown (`kind = placement`). |
| `meta_sync_runs` | `id` | One row per daily Meta sync: the days it covered, how many rows, and the account (name, currency, lifetime spend). Kept 180 days. |

Calls set or moved by hand (`crm_move_call`, from the lead panel or Claude): `leads.call_set_by_hand` is true, the lead is unlinked from its old
Calendly booking, and that booking gets `moved_by_hand_at` / `moved_to`. The next Calendly booking sets the flag back to false.

Every table and column has a description in the database itself (`comment on ...`), visible in the Supabase table editor.

## Rules that keep it clean

1. **Stage moves, email changes, logging and deletes go through database functions** (`crm_set_stage`, `crm_sequence_action`, `crm_log_activity`, `crm_move_call`, `crm_delete_lead`, and the n8n ones). The app, Slack and n8n all call the same function, so the rules live in one place.
2. **Security rules** use `(select private.crm_is_allowed())` with the brackets and `select`. That makes Postgres check access once per query instead of once per row.
3. **Every sortable column has an index** shaped exactly like the app sorts: `(column asc nulls last, id asc)` and `(column desc nulls last, id desc)`.
4. **Exports walk the table by id** (`fetchAllPages` in `api.js`), never "skip N rows", so page 500 is as fast as page 1.

## How to add a stage

Easiest: **Settings page > Add stage** in the CRM. It calls `crm_save_stage`, and every open screen picks it up live
(filters, Pipeline column, stage menus, and the Sequences page if emails are on for it).
Reorder with the arrows (`crm_reorder_stages`), delete with `crm_delete_stage`.

- The six built-in stages (new, booked, no_show, attended, client, not_interested) are used by the n8n automations.
  They can be renamed but not deleted.
- A stage can only be deleted once no lead is in it and it has no sequences.
- Emails can only be switched off for a stage once it has no sequences.

By hand in SQL (same result): `select public.crm_save_stage(null, 'Follow up later', 'Not now, check back in a few months.', 'soft', true);`

## Moving a lead back into a stage it was in before

If the stage's automatic sequence already sent them emails, the CRM asks: continue where they left off, start over
from email 1, or send nothing. That is `crm_set_stage(..., p_mode => 'resume' | 'restart' | 'none')`.
Slack and n8n moves pass no mode: the sequence starts only if they never had it.

## Email threads

Each email in a sequence (`sequence_steps.new_thread`) either replies in the open thread (false) or goes out as a new
email with its own subject (true). The first email that is switched on always starts a thread. After a new email,
the next replies go into that newest thread. `crm_due_sends` simply hands the sender no thread for a new email, and the
sender (n8n CRM 3) then sends it fresh and records the new thread. `subjectFor()` in `templates.js` shows the subject the lead will see.

## Dashboard

All numbers come from one database function, `crm_dashboard(from, to, timezone)`. Leads are dated by when they booked.
Meta ads are grouped from the UTM tags: `utm_campaign` = campaign, `utm_term` = ad set, `utm_content` = ad,
`utm_source` = placement (fb / ig). "Showed up" also counts leads who reached Session done or Client before
(`private.lead_showed`). To add a number, add it to that function and one tile in `views/dashboard.js`.
Revenue = `leads.paid_cents` summed over the leads who came in during the range, so each ad gets the money its leads paid
(refunds taken off). `unlinked_revenue` is payments in the range from people not in the CRM.

## Payments (Stripe)

The n8n workflow "Stripe failed + successful" posts each payment to Slack and also calls `crm_record_payment`.
A payment whose email matches a lead logs `payment_received` on the timeline and moves the lead to Client
(any amount, Saqib 12/31; stops a running sequence, starts none). Refunds (`charge.refunded`) call `crm_record_refund`,
which logs `payment_refunded` and lowers `paid_cents` but never changes the stage. The same charge sent twice is ignored.

## AI lead summary

The "Summarize" button in a lead's panel calls the Edge Function `lead-summary` (source in `supabase/functions/lead-summary/`).
It checks the caller is signed in and on the access list (`crm_access_check`), reads the lead, timeline, answers, bookings
and payments with the caller's token, and asks OpenAI for 3 short lines (Who / So far / Now). The lead's email address
and phone number are never sent. The result is saved in `lead_summaries`; clicking again returns the saved one (free) until
something new lands on the timeline. "Generate again" forces a fresh one.
Secrets: `OPENAI_API_KEY` (required) and `OPENAI_MODEL` (optional, default `gpt-6-luna`, the cheapest OpenAI text model in
Dec 2026; falls back to `gpt-4o-mini` if that model is refused). Each summary costs a fraction of a cent. Uses no n8n runs.

## Meta ads (Meta ads page)

n8n workflow CRM 9 ("Meta Ads Daily Sync") reads Justin's ad account with a read-only Meta key (n8n credential
"Meta Ads (read-only)", a system-user token with `ads_read` only) and calls `crm_ads_ingest(p)` once with everything.
`crm_ads_window()` tells it which days to read: everything since 2026-11-01 on the first run, then the last 28 days,
because Meta keeps revising conversions for a few days. Each run replaces those days, so the numbers always match
Meta. Both functions run only with the service key (n8n); signed-in CRM users can read the tables, nobody can write them.
Successful runs are not saved in n8n, because Meta puts the key inside its paging links.

The Meta ads page (`views/campaigns.js`, not `ads.js`, and no CSS class starting with `ad-`, because ad blockers hide those)
shows campaign > ad set > ad with Meta numbers next to CRM numbers. Leads are matched to an ad by the link tags:
`utm_campaign` = campaign name, `utm_term` = ad set name, `utm_content` = ad name (the same rows the Dashboard counts).
Renaming an ad in Meta splits its leads between the old and new name. Ad pictures load straight from Meta's image
servers (`*.fbcdn.net` is allowed in the page's image rule); Meta's picture links expire after a few days and are
refreshed by every sync. One sync is 1 n8n run a day.

## How to add a field to leads

**Quick, for something you are still trying out:** put it in `extra`, no schema change.
`update public.leads set extra = extra || '{"referral_code": "ABC"}' where id = '...';`

**Proper, once it matters:**
1. `alter table public.leads add column referral_code text;` plus `comment on column ...` saying what it is.
2. If the list or export should show it, add it to `LIST_COLUMNS` in `api.js`, and one line to `EXPORT_COLUMNS` in `views/leads.js`.
3. If you want to sort by it, add the two indexes from rule 3 and add it to `COLS` in `views/leads.js`.
4. To show it in the lead panel, add one `['Label', lead.referral_code]` row in `drawer.js`.

## How to add a kind of activity

Insert it with a new `type`. It registers itself in `activity_types` with a guessed label. Then set a proper label and group:
`update public.activity_types set label = 'WhatsApp sent', category = 'manual' where key = 'whatsapp_sent';`
For custom wording in the timeline (with names, steps etc.), add a line to `activityText` in `ui.js`.

## Front end: where things live (one place each)

| File | What it owns |
|---|---|
| `api.js` | Every database call. Sorting (`sorted`), paging, export loop (`fetchAllPages`). |
| `stages.js` | The stage list and `stageLabel()`, loaded from the `stages` table. |
| `ui.js` | Formatting, escaping (`esc`), modals, timeline wording, sending-window maths. |
| `actions.js` | Stage moves, start/pause/resume/stop, delete, with their confirm boxes. |
| `schedule.js` | What emails will go out and when, and the options to continue or start one. |
| `templates.js` | `{{first_name}}` / `{{booking_link}}` filling, which booking link to use, and email thread subjects. |
| `csv.js` | The one CSV writer (quoting, Excel formula guard, download). |
| `config.js` | Supabase URL and publishable key, booking page links. |
| `views/*.js` | One file per page (dashboard, leads, pipeline, activity, emails, settings, campaigns = the Meta ads page). They only use the shared files above. |

If you find yourself copying a function into a second file, move it into one of the shared files instead and import it.

## Scheduling (n8n run budget)

Justin's n8n plan has 2,500 runs a month and the CRM must stay under 1,500. So no CRM workflow uses an n8n
Schedule trigger. Instead Supabase pg_cron job `crm-tick` runs `private.crm_tick()` every 5 minutes (free) and
calls an n8n webhook only when there is work:

- `sender` (CRM 3): `private.crm_due_rows()` has a row (the same query `crm_due_sends` uses).
- `attendance` (CRM 5): `crm_attendance_due()` has a row.
- `noshow` (CRM 2): a booked call needs a Calendly check, backing off via `leads.calendly_checked_at`.

Webhook URLs live in `private.n8n_hooks`, every wake is logged in `private.n8n_wakes`, and `private.n8n_wake()`
refuses past 60 wakes a day or 700 in 30 days (sets `crm_settings.wake_limit_hit`). The CRM's "sending works"
check uses `scheduler_last_run_at`, `sender_stuck` and `wake_limit_hit`. New scheduled work = add a check to
`crm_tick` and a webhook-triggered workflow, never a Schedule trigger.
