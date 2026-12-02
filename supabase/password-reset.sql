-- ═══════════════════════════════════════════════════════════════════════════════
-- Password self-service: change my password, "forgot password" requests, forced change.
-- Run once in Supabase › SQL Editor (safe to run again). Changes no user or password.
-- ═══════════════════════════════════════════════════════════════════════════════

-- 1. New profile columns.
--    must_change_password: user must pick their own password at next sign-in
--    (set when an admin creates the user or sets a temporary password).
--    reset_requested_at: user asked for a reset from the login page.
alter table public.profiles add column if not exists must_change_password boolean not null default false;
alter table public.profiles add column if not exists reset_requested_at timestamptz;
alter table public.profiles alter column must_change_password set default true;  -- new users only; existing users unchanged

-- 2. "Forgot password?" on the login page (callable without signing in).
--    Never reveals whether the username exists; one request per user per 10 min; at most 30 per hour overall.
create or replace function public.request_password_reset(p_username text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_username is null or length(trim(p_username)) < 2 or length(p_username) > 60 then return; end if;
  if (select count(*) from public.profiles where reset_requested_at > now() - interval '1 hour') >= 30 then return; end if;
  update public.profiles set reset_requested_at = now()
   where username = lower(trim(p_username)) and active
     and (reset_requested_at is null or reset_requested_at < now() - interval '10 minutes');
end $$;
revoke execute on function public.request_password_reset(text) from public;
grant execute on function public.request_password_reset(text) to anon, authenticated;

-- 3. Admin sets a (temporary) password: admins only; the user must change it at next sign-in.
create or replace function public.admin_set_password(p_user uuid, p_password text) returns void
language plpgsql security definer set search_path = public, auth, extensions as $$
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  if length(p_password) < 8 then raise exception 'Password must be at least 8 characters'; end if;
  update auth.users set encrypted_password = crypt(p_password, gen_salt('bf')), updated_at = now()
  where id = p_user;
  update public.profiles set must_change_password = (p_user <> auth.uid()), reset_requested_at = null
  where id = p_user;
end $$;
revoke execute on function public.admin_set_password(uuid,text) from public, anon;
grant execute on function public.admin_set_password(uuid,text) to authenticated;

-- 4. Any signed-in user changes their own password (current password required).
create or replace function public.change_my_password(p_current text, p_new text) returns void
language plpgsql security definer set search_path = public, auth, extensions as $$
declare v_hash text;
begin
  if auth.uid() is null then raise exception 'Not allowed'; end if;
  select encrypted_password into v_hash from auth.users where id = auth.uid();
  if v_hash is null or p_current is null or crypt(p_current, v_hash) <> v_hash then raise exception 'WRONG_PASSWORD'; end if;
  if length(p_new) < 8 then raise exception 'Password must be at least 8 characters'; end if;
  if p_new = p_current then raise exception 'SAME_PASSWORD'; end if;
  update auth.users set encrypted_password = crypt(p_new, gen_salt('bf')), updated_at = now() where id = auth.uid();
  update public.profiles set must_change_password = false, reset_requested_at = null where id = auth.uid();
end $$;
revoke execute on function public.change_my_password(text,text) from public, anon;
grant execute on function public.change_my_password(text,text) to authenticated;

-- Check: should list the two new columns.
select column_name, column_default from information_schema.columns
 where table_schema = 'public' and table_name = 'profiles' and column_name in ('must_change_password', 'reset_requested_at');
