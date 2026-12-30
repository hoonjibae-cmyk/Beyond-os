-- A staff note belongs to the current roster entry, never to a seat or a future roster.
create table public.student_enrollment_plans (
  enrollment_id uuid primary key references public.cohort_students(id) on delete cascade,
  label text not null check (char_length(btrim(label)) between 1 and 40),
  revision uuid not null default gen_random_uuid(),
  updated_at timestamptz not null default now(),
  updated_by text not null
);
alter table public.student_enrollment_plans enable row level security;
revoke all on public.student_enrollment_plans from public, anon, authenticated, service_role, beyond_day_api;
grant select, insert, update, delete on public.student_enrollment_plans to service_role;
create policy enrollment_plan_staff on public.student_enrollment_plans for all to service_role
  using (true) with check (true);

-- This private lookup is the sole cross-program read. The caller can supply only
-- an existing local student UUID. Neither role receives grants on the other tables.
create schema beyond_os_enrollment_private;
revoke all on schema beyond_os_enrollment_private from public, anon, authenticated, service_role, beyond_day_api;
grant usage on schema beyond_os_enrollment_private to service_role;

create function beyond_os_enrollment_private.matched_programs(p_student_id uuid)
returns table (label text, start_date date)
language sql stable security definer set search_path = ''
as $lookup$
  with local_keys as (
    select id, regexp_replace(btrim(name), '[[:space:]]+', '', 'g') as key_name,
           regexp_replace(regexp_replace(student_phone, '[^0-9]', '', 'g'), '^82(1[0-9])', '0\1') as mobile
    from public.students
  ), other_keys as (
    select id, regexp_replace(btrim(name), '[[:space:]]+', '', 'g') as key_name,
           regexp_replace(regexp_replace(student_phone, '[^0-9]', '', 'g'), '^82(1[0-9])', '0\1') as mobile
    from beyond_day.students
  ), paired as (
    select a.id as local_id, b.id as other_id, count(*) over (partition by a.key_name, a.mobile) as matches
    from local_keys a join other_keys b using (key_name, mobile)
    where a.key_name <> '' and a.mobile ~ '^01[016789][0-9]{7,8}$'
      and a.mobile !~ '0{7}$'
  )
  select distinct '비욘드-데이'::text, c.start_date::date
  from paired p
  join beyond_day.cohort_students r on r.student_id=p.other_id and r.is_active
  join beyond_day.cohorts c on c.id=r.cohort_id and c.is_active
  where p.local_id=p_student_id and p.matches=1
    and c.start_date > (now() at time zone 'Asia/Seoul')::date
    and c.end_date >= c.start_date
    and exists (
      select 1 from public.cohort_students r0
      join public.cohorts c0 on c0.id=r0.cohort_id and c0.is_active
      where r0.student_id=p.local_id and r0.is_active and c0.end_date < c.start_date
    );
$lookup$;
revoke all on function beyond_os_enrollment_private.matched_programs(uuid) from public, anon, authenticated, service_role, beyond_day_api;
grant execute on function beyond_os_enrollment_private.matched_programs(uuid) to service_role;

-- Keep the Data API entry point in the app's own schema and run the local
-- roster lookup with the existing server role. Only the source IDs are local.
create function public.student_enrollment_context(p_student_id uuid)
returns table (enrollment_id uuid, cohort_id uuid, label text, start_date date, end_date date,
               manual_label text, revision uuid, changed_at timestamptz, changed_by text)
language sql stable security invoker set search_path = ''
as $context$
  select r.id, c.id, c.name::text, c.start_date::date, c.end_date::date,
         m.label, m.revision, m.updated_at, m.updated_by
  from public.cohort_students r
  join public.cohorts c on c.id=r.cohort_id
  left join public.student_enrollment_plans m on m.enrollment_id=r.id
  where r.student_id=p_student_id and r.is_active and c.is_active and c.end_date >= c.start_date
  union all
  select null::uuid, null::uuid, matched.label, matched.start_date, null::date,
         null::text, null::uuid, null::timestamptz, null::text
  from beyond_os_enrollment_private.matched_programs(p_student_id) as matched;
$context$;
revoke all on function public.student_enrollment_context(uuid) from public, anon, authenticated, service_role, beyond_day_api;
grant execute on function public.student_enrollment_context(uuid) to service_role;
notify pgrst, 'reload schema';
