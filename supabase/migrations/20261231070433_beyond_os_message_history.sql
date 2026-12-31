-- Additive only. No changes to legacy tables, grants, jobs, or rows.
begin;
create table public.message_history (
  id uuid primary key default gen_random_uuid(),
  program text not null check (program = 'beyond-os'),
  student_id uuid not null references public.students(id) on delete cascade,
  cohort_id uuid references public.cohorts(id) on delete cascade,
  occurred_at timestamptz not null,
  kind text not null,
  detail text,
  source text not null,
  audience text not null check (audience in ('student','parent','unknown')),
  masked_phone text,
  attempt_key text not null,
  position integer not null,
  request_id text,
  group_id text,
  message_id text,
  message_ref text,
  destination_digest text,
  lookup_ids text[] not null default '{}',
  unique_group boolean not null default false,
  unique_destination boolean not null default false,
  template_id text,
  variables jsonb,
  channel text not null,
  state text not null check (state in ('pending','accepted','success','failed','duplicate','unknown')),
  provider_code text,
  fallback boolean not null default false,
  fallback_id text,
  primary_code text,
  primary_error text,
  body text,
  body_source text,
  search_text text generated always as
    (coalesce(detail, '') || ' ' || coalesce(body, '') || ' ' || coalesce(error_reason, '')) stored,
  error_reason text,
  reported_at timestamptz,
  next_check_at timestamptz,
  last_checked_at timestamptz,
  check_count integer not null default 0,
  created_at timestamptz not null default now(),
  unique(program, attempt_key, position, student_id)
);
alter table public.message_history enable row level security;
revoke all on public.message_history from public, anon, authenticated, service_role, beyond_day_api;
grant select,insert,update,delete on public.message_history to service_role;
create policy message_history_server_only on public.message_history
  for all to service_role using (program = 'beyond-os') with check (program = 'beyond-os');
create index history_timeline on public.message_history(student_id, cohort_id, occurred_at desc, id desc);
create index history_due on public.message_history(next_check_at) where next_check_at is not null;
create index history_retention on public.message_history(occurred_at);
create index history_by_message on public.message_history(message_id) where message_id is not null;
create index history_by_group on public.message_history(group_id) where group_id is not null;
commit;
