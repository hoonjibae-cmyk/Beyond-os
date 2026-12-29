-- Internal planner review and in-app coach delivery, separate from report data.
create table public.planner_coach_accounts (
  mentor_id uuid primary key references public.mentoring_mentors(id) on delete cascade,
  mentor_name text not null,
  user_id uuid not null references public.app_users(id) on delete cascade,
  updated_at timestamptz not null default now()
);
create index planner_coach_accounts_user_idx on public.planner_coach_accounts(user_id);

create table public.planner_reviews (
  planner_id uuid primary key references public.planner_photos(id) on delete cascade,
  file_path text not null,
  revision uuid not null default gen_random_uuid(),
  rating text check (rating in ('O','X')),
  score smallint check (score between 0 and 100),
  director_note text not null default '' check (char_length(director_note) <= 1500),
  reviewer_name text not null,
  updated_at timestamptz not null default now(),
  mentor_id uuid references public.mentoring_mentors(id) on delete set null,
  coach_id uuid references public.app_users(id) on delete set null,
  coaching_note text not null default '' check (char_length(coaching_note) <= 1500),
  notice_id uuid,
  acknowledged_at timestamptz,
  check ((coaching_note = '') = (notice_id is null))
);
create index planner_reviews_mentor_idx on public.planner_reviews(mentor_id);
create index planner_reviews_inbox_idx on public.planner_reviews(coach_id, acknowledged_at, updated_at desc);

alter table public.planner_reviews enable row level security;
revoke all on public.planner_reviews from public, anon, authenticated, service_role, beyond_day_api;
grant select, insert, update, delete on public.planner_reviews to service_role;
create policy planner_server_only on public.planner_reviews for all to service_role
  using (true) with check (true);

alter table public.planner_coach_accounts enable row level security;
revoke all on public.planner_coach_accounts from public, anon, authenticated, service_role, beyond_day_api;
grant select, insert, update, delete on public.planner_coach_accounts to service_role;
create policy planner_server_only on public.planner_coach_accounts for all to service_role
  using (true) with check (true);

notify pgrst, 'reload schema';

-- Member IDs belong to a specific mentor/account pair. Do not infer Slack recipients from a name.
alter table public.planner_coach_accounts add column slack_member_id text
  check (slack_member_id ~ '^[UW][A-Z0-9]{8,14}$');
alter table public.planner_reviews add column slack_status text
  check (slack_status in ('unlinked','sending','sent','failed')),
  add column slack_attempted_at timestamptz;
notify pgrst, 'reload schema';
