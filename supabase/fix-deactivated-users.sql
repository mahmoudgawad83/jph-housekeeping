-- Run once in Supabase → SQL Editor. Safe to run again. Users, roles and passwords are not changed.
create or replace function public.admin_update_user(p_user uuid, p_full_name text, p_role text, p_active boolean) returns void
language plpgsql security definer set search_path = public, auth as $$
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  if p_user = auth.uid() and (p_role <> 'admin' or not p_active) then
    raise exception 'You cannot remove your own admin access';
  end if;
  update public.profiles set full_name = p_full_name, role = p_role, active = p_active where id = p_user;
  update auth.users set banned_until = case when p_active then null else '2999-12-31'::timestamptz end
  where id = p_user;
end $$;

-- ───────────────────────── Deactivated users: clear sign-in refusal ─────────────────────────
-- 'infinity' as ban date makes the sign-in service fail with "Database error querying schema";
-- a far-future date gives the normal "user is banned" refusal instead.
update auth.users set banned_until = '2999-12-31'::timestamptz where banned_until = 'infinity'::timestamptz;
