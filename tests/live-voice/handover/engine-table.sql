with p as (select timestamptz '2026-12-26 01:16:00+00' as since),
rows as materialized (
  select id, intent, created_at, status, latency_ms, error::jsonb as j
  from public.ai_log, p
  where intent in ('live_voice','voice_check_call','voice_check_result')
    and created_at >= p.since and left(error, 1) = '{'
),
calls as (
  select case intent when 'live_voice' then 'companion' else 'check' end as page,
         j->>'engine' as engine,
         count(*) filter (where not j ? 'refused' and coalesce(j->>'connected','true') = 'true' and status <> 'open') as calls,
         count(*) filter (where j ? 'refused' or j->>'connected' = 'false') as not_started,
         sum((j->>'cut')::int) as cut_by_service,
         sum((j->>'usd')::numeric) filter (where latency_ms > 0 and status <> 'open') as usd,
         sum(latency_ms) filter (where latency_ms > 0 and status <> 'open') / 60000.0 as minutes
  from rows where intent <> 'voice_check_result' group by 1, 2
),
answers as (
  select case when j->>'page' = 'companion' then 'companion' else 'check' end as page,
         j->>'engine' as engine, t
  from rows, lateral jsonb_array_elements(j->'turns') t
  where intent = 'voice_check_result' and jsonb_typeof(j->'turns') = 'array'
),
speed as (
  select page, engine, count(*) as answers,
         count(*) filter (where (t->>'complete')::boolean) as complete,
         percentile_cont(0.5) within group (order by (t->>'firstSoundMs')::numeric)
           filter (where (t->>'firstSoundMs')::numeric >= 0) as median_ms,
         max((t->>'firstSoundMs')::numeric) as slowest_ms,
         max((t->>'heardMs')::numeric) as longest_ms
  from answers group by 1, 2
)
select c.page,
       case c.engine when 'direct' then 'Voice A' when 'gateway' then 'Voice B' end as voice,
       c.calls, c.not_started, s.answers, s.complete as answers_complete, c.cut_by_service,
       round((s.median_ms / 1000)::numeric, 2) as median_first_sound_s,
       round(s.slowest_ms / 1000, 2) as slowest_first_sound_s,
       round(s.longest_ms / 1000, 1) as longest_answer_s,
       round(c.minutes, 1) as minutes,
       round(c.usd / nullif(c.minutes, 0), 4) as usd_per_minute,
       round(c.usd / nullif(c.calls, 0), 4) as usd_per_conversation,
       round(30 * c.usd / nullif(c.minutes, 0), 2) as usd_30_min,
       round(6.79 - 30 * c.usd / nullif(c.minutes, 0), 2) as left_of_6_79,
       round(5.59 - 30 * c.usd / nullif(c.minutes, 0), 2) as left_of_5_59,
       round(3.54 - 30 * c.usd / nullif(c.minutes, 0), 2) as left_of_3_54,
       round(2.92 - 30 * c.usd / nullif(c.minutes, 0), 2) as left_of_2_92
from calls c left join speed s using (page, engine)
order by 1 desc, 2;
