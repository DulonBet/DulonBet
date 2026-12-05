-- Keep affiliate administration aligned with DulonBet's existing admin login.
-- A row in admin_users alone is not enough: require the existing approved admin email.

create or replace function public.dulonbet_affiliate_is_admin()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public, auth
as $$
  select exists (
    select 1
    from public.admin_users a
    join auth.users u on u.id = a.user_id
    where a.user_id = (select auth.uid())
      and lower(coalesce(u.email, '')) = 'entreprise.fpimi@gmail.com'
  );
$$;

revoke all on function public.dulonbet_affiliate_is_admin() from public, anon;
grant execute on function public.dulonbet_affiliate_is_admin() to authenticated;
