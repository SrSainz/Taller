create table public.driver_calendar_marks (
  driver_id uuid not null references public.profiles(id) on delete cascade,
  mark_date date not null,
  marked boolean not null default true,
  updated_by uuid not null default auth.uid() references auth.users(id),
  updated_at timestamptz not null default now(),
  primary key (driver_id, mark_date)
);
alter table public.driver_calendar_marks enable row level security;
revoke all on public.driver_calendar_marks from anon, authenticated;
grant select, insert, update on public.driver_calendar_marks to authenticated;
create policy calendar_marks_read on public.driver_calendar_marks for select to authenticated
  using ((select private.is_admin()) or driver_id = (select auth.uid()));
create policy calendar_marks_admin_insert on public.driver_calendar_marks for insert to authenticated
  with check ((select private.is_admin()) and updated_by = (select auth.uid()));
create policy calendar_marks_admin_update on public.driver_calendar_marks for update to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()) and updated_by = (select auth.uid()));
do $$ begin
  if exists (select 1 from pg_publication where pubname='supabase_realtime') then
    alter publication supabase_realtime add table public.driver_calendar_marks;
  end if;
end $$;
