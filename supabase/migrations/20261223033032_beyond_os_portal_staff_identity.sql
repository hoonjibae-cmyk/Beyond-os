-- The identifier is app-scoped. Existing accounts stay unlinked until first use.
alter table public.app_users add column if not exists portal_subject text;
create unique index if not exists app_users_portal_subject_uidx
  on public.app_users (portal_subject) where portal_subject is not null;
notify pgrst, 'reload schema';
