-- Meta ads analytics (CRM 9). n8n pulls Justin's ad account once a day and hands everything to
-- crm_ads_ingest() in one call. Signed-in CRM users can read these tables; nobody can write them
-- except that function (called by n8n with the service key).
--
-- Money is stored in dollars (numeric) for spend, and in cents for budgets (Meta sends budgets in cents).
-- Each run re-pulls the last 28 days of numbers, because Meta keeps adjusting conversions for a few days.

create table if not exists public.meta_campaigns (
  id text primary key,
  name text,
  objective text,
  status text,
  effective_status text,
  buying_type text,
  bid_strategy text,
  daily_budget_cents bigint,
  lifetime_budget_cents bigint,
  start_time timestamptz,
  stop_time timestamptz,
  created_time timestamptz,
  updated_time timestamptz,
  raw jsonb,
  synced_at timestamptz not null default now()
);

create table if not exists public.meta_adsets (
  id text primary key,
  campaign_id text,
  name text,
  status text,
  effective_status text,
  optimization_goal text,      -- what Meta optimizes for, e.g. OFFSITE_CONVERSIONS
  conversion_event text,       -- the pixel event, e.g. SCHEDULE
  custom_conversion_id text,   -- set when the ad set optimizes on a custom conversion
  pixel_id text,
  billing_event text,
  bid_strategy text,
  destination_type text,
  daily_budget_cents bigint,
  lifetime_budget_cents bigint,
  start_time timestamptz,
  end_time timestamptz,
  audience_summary text,       -- plain-words summary of the targeting, built by n8n
  targeting jsonb,             -- full targeting as Meta sends it
  promoted_object jsonb,
  attribution_spec jsonb,
  created_time timestamptz,
  updated_time timestamptz,
  raw jsonb,
  synced_at timestamptz not null default now()
);

create table if not exists public.meta_ads (
  id text primary key,
  adset_id text,
  campaign_id text,
  name text,
  status text,
  effective_status text,
  format text,                 -- Video, Image, Carousel, Flexible (several versions) ...
  creative_id text,
  creative_name text,
  title text,                  -- headline
  body text,                   -- primary text
  description text,
  cta_type text,               -- button, e.g. APPLY_NOW
  landing_url text,            -- where the click goes
  url_tags text,               -- the utm tags added to that link
  image_url text,              -- 600px picture of the ad (video cover for video ads). Meta links expire after a few days; refreshed every run.
  video_id text,
  variants jsonb,              -- other headlines / texts Meta can rotate (flexible ads)
  preview_url text,            -- fb.me link that shows the full ad
  instagram_url text,
  facebook_post_id text,
  created_time timestamptz,
  updated_time timestamptz,
  creative jsonb,
  raw jsonb,
  synced_at timestamptz not null default now()
);

create table if not exists public.meta_custom_conversions (
  id text primary key,
  name text,
  custom_event_type text,
  rule text,
  description text,
  is_archived boolean,
  created_time timestamptz,
  synced_at timestamptz not null default now()
);

-- One row per ad per day (Justin's ad account time zone, US Central).
create table if not exists public.meta_ad_daily (
  ad_id text not null,
  date date not null,
  spend numeric(12,2) not null default 0,
  impressions integer not null default 0,
  reach integer not null default 0,           -- people reached that day (does not add up across days)
  frequency numeric,
  clicks integer not null default 0,          -- all clicks (likes, profile, link...)
  link_clicks integer not null default 0,
  outbound_clicks integer not null default 0,
  landing_page_views integer not null default 0,
  ctr numeric,
  link_ctr numeric,
  cpc numeric,
  cpm numeric,
  results numeric,                            -- Meta's "Results" for the event the ad set optimizes on
  result_type text,                           -- e.g. conversions:schedule_website
  actions jsonb,
  action_values jsonb,
  conversions jsonb,
  cost_per_action_type jsonb,
  video jsonb,                                -- plays, 25/50/75/95/100% watched, thruplays, avg watch time
  quality_ranking text,
  engagement_rate_ranking text,
  conversion_rate_ranking text,
  synced_at timestamptz not null default now(),
  primary key (ad_id, date)
);
create index if not exists meta_ad_daily_date on public.meta_ad_daily (date);

-- Same numbers split by age + gender, and by placement (Facebook feed, Instagram reels, ...).
create table if not exists public.meta_ad_breakdowns (
  ad_id text not null,
  date date not null,
  kind text not null check (kind in ('age_gender', 'placement')),
  k1 text not null,            -- age, or platform (facebook / instagram ...)
  k2 text not null,            -- gender, or position (feed / reels / story ...)
  spend numeric(12,2) not null default 0,
  impressions integer not null default 0,
  reach integer not null default 0,
  clicks integer not null default 0,
  link_clicks integer not null default 0,
  actions jsonb,
  conversions jsonb,
  synced_at timestamptz not null default now(),
  primary key (ad_id, date, kind, k1, k2)
);
create index if not exists meta_ad_breakdowns_date on public.meta_ad_breakdowns (date);

create table if not exists public.meta_sync_runs (
  id bigserial primary key,
  at timestamptz not null default now(),
  since date,
  until date,
  account jsonb,               -- name, currency, time zone, lifetime spend
  counts jsonb
);

-- RLS: signed-in CRM users read; writes only through crm_ads_ingest().
do $$
declare t text;
begin
  foreach t in array array['meta_campaigns','meta_adsets','meta_ads','meta_custom_conversions','meta_ad_daily','meta_ad_breakdowns','meta_sync_runs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('revoke insert, update, delete, truncate on public.%I from authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('drop policy if exists "allowed users read" on public.%I', t);
    execute format('create policy "allowed users read" on public.%I for select to authenticated using (private.crm_is_allowed())', t);
  end loop;
end $$;
revoke usage, select on sequence public.meta_sync_runs_id_seq from anon, authenticated;

-- Which days n8n should pull: everything since the account started on the first run, then the last 28 days.
create or replace function public.crm_ads_window()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'since', case when exists (select 1 from public.meta_ad_daily)
                  then ((now() at time zone 'America/Chicago')::date - 27)::text
                  else '2026-11-01' end,
    'until', (now() at time zone 'America/Chicago')::date::text);
$$;

-- Saves one day's pull. p = { since, until, account, campaigns[], adsets[], ads[], custom_conversions[],
-- daily[], breakdowns[] }, every row already shaped like its table by n8n.
create or replace function public.crm_ads_ingest(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_since date := (p->>'since')::date; v_until date := (p->>'until')::date; v_counts jsonb;
begin
  if v_since is null or v_until is null then raise exception 'since and until are required'; end if;

  insert into public.meta_campaigns as t (id, name, objective, status, effective_status, buying_type, bid_strategy,
      daily_budget_cents, lifetime_budget_cents, start_time, stop_time, created_time, updated_time, raw, synced_at)
  select id, name, objective, status, effective_status, buying_type, bid_strategy,
      daily_budget_cents, lifetime_budget_cents, start_time, stop_time, created_time, updated_time, raw, now()
  from jsonb_populate_recordset(null::public.meta_campaigns, coalesce(p->'campaigns', '[]'))
  on conflict (id) do update set name = excluded.name, objective = excluded.objective, status = excluded.status,
      effective_status = excluded.effective_status, buying_type = excluded.buying_type, bid_strategy = excluded.bid_strategy,
      daily_budget_cents = excluded.daily_budget_cents, lifetime_budget_cents = excluded.lifetime_budget_cents,
      start_time = excluded.start_time, stop_time = excluded.stop_time, created_time = excluded.created_time,
      updated_time = excluded.updated_time, raw = excluded.raw, synced_at = now();

  insert into public.meta_adsets as t (id, campaign_id, name, status, effective_status, optimization_goal, conversion_event,
      custom_conversion_id, pixel_id, billing_event, bid_strategy, destination_type, daily_budget_cents, lifetime_budget_cents,
      start_time, end_time, audience_summary, targeting, promoted_object, attribution_spec, created_time, updated_time, raw, synced_at)
  select id, campaign_id, name, status, effective_status, optimization_goal, conversion_event,
      custom_conversion_id, pixel_id, billing_event, bid_strategy, destination_type, daily_budget_cents, lifetime_budget_cents,
      start_time, end_time, audience_summary, targeting, promoted_object, attribution_spec, created_time, updated_time, raw, now()
  from jsonb_populate_recordset(null::public.meta_adsets, coalesce(p->'adsets', '[]'))
  on conflict (id) do update set campaign_id = excluded.campaign_id, name = excluded.name, status = excluded.status,
      effective_status = excluded.effective_status, optimization_goal = excluded.optimization_goal,
      conversion_event = excluded.conversion_event, custom_conversion_id = excluded.custom_conversion_id,
      pixel_id = excluded.pixel_id, billing_event = excluded.billing_event, bid_strategy = excluded.bid_strategy,
      destination_type = excluded.destination_type, daily_budget_cents = excluded.daily_budget_cents,
      lifetime_budget_cents = excluded.lifetime_budget_cents, start_time = excluded.start_time, end_time = excluded.end_time,
      audience_summary = excluded.audience_summary, targeting = excluded.targeting, promoted_object = excluded.promoted_object,
      attribution_spec = excluded.attribution_spec, created_time = excluded.created_time, updated_time = excluded.updated_time,
      raw = excluded.raw, synced_at = now();

  insert into public.meta_ads as t (id, adset_id, campaign_id, name, status, effective_status, format, creative_id, creative_name,
      title, body, description, cta_type, landing_url, url_tags, image_url, video_id, variants, preview_url, instagram_url,
      facebook_post_id, created_time, updated_time, creative, raw, synced_at)
  select id, adset_id, campaign_id, name, status, effective_status, format, creative_id, creative_name,
      title, body, description, cta_type, landing_url, url_tags, image_url, video_id, variants, preview_url, instagram_url,
      facebook_post_id, created_time, updated_time, creative, raw, now()
  from jsonb_populate_recordset(null::public.meta_ads, coalesce(p->'ads', '[]'))
  on conflict (id) do update set adset_id = excluded.adset_id, campaign_id = excluded.campaign_id, name = excluded.name,
      status = excluded.status, effective_status = excluded.effective_status, format = excluded.format,
      creative_id = excluded.creative_id, creative_name = excluded.creative_name, title = excluded.title, body = excluded.body,
      description = excluded.description, cta_type = excluded.cta_type, landing_url = excluded.landing_url,
      url_tags = excluded.url_tags, image_url = excluded.image_url, video_id = excluded.video_id, variants = excluded.variants,
      preview_url = excluded.preview_url, instagram_url = excluded.instagram_url, facebook_post_id = excluded.facebook_post_id,
      created_time = excluded.created_time, updated_time = excluded.updated_time, creative = excluded.creative,
      raw = excluded.raw, synced_at = now();

  insert into public.meta_custom_conversions as t (id, name, custom_event_type, rule, description, is_archived, created_time, synced_at)
  select id, name, custom_event_type, rule, description, is_archived, created_time, now()
  from jsonb_populate_recordset(null::public.meta_custom_conversions, coalesce(p->'custom_conversions', '[]'))
  on conflict (id) do update set name = excluded.name, custom_event_type = excluded.custom_event_type, rule = excluded.rule,
      description = excluded.description, is_archived = excluded.is_archived, created_time = excluded.created_time, synced_at = now();

  -- Ads Meta no longer lists (deleted or archived) can still have numbers in the window.
  -- Keep a name for them, but never overwrite a row we already have.
  insert into public.meta_campaigns (id, name, status)
  select x->>'id', x->>'name', 'NOT_LISTED' from jsonb_array_elements(coalesce(p->'campaign_stubs', '[]')) x
  where x->>'id' is not null on conflict (id) do nothing;
  insert into public.meta_adsets (id, campaign_id, name, status)
  select x->>'id', x->>'campaign_id', x->>'name', 'NOT_LISTED' from jsonb_array_elements(coalesce(p->'adset_stubs', '[]')) x
  where x->>'id' is not null on conflict (id) do nothing;
  insert into public.meta_ads (id, adset_id, campaign_id, name, status)
  select x->>'id', x->>'adset_id', x->>'campaign_id', x->>'name', 'NOT_LISTED' from jsonb_array_elements(coalesce(p->'ad_stubs', '[]')) x
  where x->>'id' is not null on conflict (id) do nothing;

  -- Numbers: replace the whole window, so days Meta revised (or zeroed) are exactly what Meta says now.
  delete from public.meta_ad_daily where date between v_since and v_until;
  insert into public.meta_ad_daily (ad_id, date, spend, impressions, reach, frequency, clicks, link_clicks, outbound_clicks,
      landing_page_views, ctr, link_ctr, cpc, cpm, results, result_type, actions, action_values, conversions,
      cost_per_action_type, video, quality_ranking, engagement_rate_ranking, conversion_rate_ranking, synced_at)
  select ad_id, date, coalesce(spend, 0), coalesce(impressions, 0), coalesce(reach, 0), frequency, coalesce(clicks, 0),
      coalesce(link_clicks, 0), coalesce(outbound_clicks, 0), coalesce(landing_page_views, 0), ctr, link_ctr, cpc, cpm,
      results, result_type, actions, action_values, conversions, cost_per_action_type, video, quality_ranking,
      engagement_rate_ranking, conversion_rate_ranking, now()
  from jsonb_populate_recordset(null::public.meta_ad_daily, coalesce(p->'daily', '[]'))
  where ad_id is not null and date between v_since and v_until
  on conflict (ad_id, date) do nothing;

  delete from public.meta_ad_breakdowns where date between v_since and v_until;
  insert into public.meta_ad_breakdowns (ad_id, date, kind, k1, k2, spend, impressions, reach, clicks, link_clicks, actions, conversions, synced_at)
  select ad_id, date, kind, coalesce(k1, 'unknown'), coalesce(k2, 'unknown'), coalesce(spend, 0), coalesce(impressions, 0),
      coalesce(reach, 0), coalesce(clicks, 0), coalesce(link_clicks, 0), actions, conversions, now()
  from jsonb_populate_recordset(null::public.meta_ad_breakdowns, coalesce(p->'breakdowns', '[]'))
  where ad_id is not null and date between v_since and v_until and kind in ('age_gender', 'placement')
  on conflict (ad_id, date, kind, k1, k2) do nothing;

  v_counts := jsonb_build_object(
    'campaigns', jsonb_array_length(coalesce(p->'campaigns', '[]')),
    'adsets', jsonb_array_length(coalesce(p->'adsets', '[]')),
    'ads', jsonb_array_length(coalesce(p->'ads', '[]')),
    'daily_rows', jsonb_array_length(coalesce(p->'daily', '[]')),
    'breakdown_rows', jsonb_array_length(coalesce(p->'breakdowns', '[]')));
  insert into public.meta_sync_runs (since, until, account, counts) values (v_since, v_until, p->'account', v_counts);
  delete from public.meta_sync_runs where at < now() - interval '180 days';
  return v_counts;
end $$;

revoke all on function public.crm_ads_window() from public, anon, authenticated;
revoke all on function public.crm_ads_ingest(jsonb) from public, anon, authenticated;
grant execute on function public.crm_ads_window() to service_role;
grant execute on function public.crm_ads_ingest(jsonb) to service_role;
