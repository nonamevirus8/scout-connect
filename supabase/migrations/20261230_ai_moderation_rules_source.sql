-- Scout Connect free AI moderation (2026-12-30) — ADDITIVE, staging first.
-- moderation_events.source gains 'rules' (rule-filter layer) alongside
-- 'ai' (Workers AI llama-guard), 'report', 'admin'. No data is touched;
-- run after 20261230_circle_ai_admin.sql. DO NOT run on production
-- without explicit approval + backup.
alter table public.moderation_events
  drop constraint if exists moderation_events_source_check;
alter table public.moderation_events
  add constraint moderation_events_source_check
  check (source in ('ai','rules','report','admin'));
create index if not exists moderation_events_member_time
  on public.moderation_events(member_id, created_at desc);
