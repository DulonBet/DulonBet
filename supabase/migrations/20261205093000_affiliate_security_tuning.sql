-- Tighten access and support affiliate ledger foreign-key lookups.
revoke all on function public.dulonbet_affiliate_is_admin() from public, anon;
grant execute on function public.dulonbet_affiliate_is_admin() to authenticated;

drop policy if exists "affiliate reads own profile" on public.dulonbet_affiliate_profiles;
create policy "affiliate reads own profile" on public.dulonbet_affiliate_profiles
for select to authenticated
using (user_id = (select auth.uid()) or public.dulonbet_affiliate_is_admin());

drop policy if exists "affiliate reads own referrals" on public.dulonbet_affiliate_referrals;
create policy "affiliate reads own referrals" on public.dulonbet_affiliate_referrals
for select to authenticated
using (affiliate_user_id = (select auth.uid()) or public.dulonbet_affiliate_is_admin());

drop policy if exists "affiliate reads own commissions" on public.dulonbet_affiliate_commissions;
create policy "affiliate reads own commissions" on public.dulonbet_affiliate_commissions
for select to authenticated
using (affiliate_user_id = (select auth.uid()) or public.dulonbet_affiliate_is_admin());

drop policy if exists "affiliate reads own payout requests" on public.dulonbet_affiliate_payout_requests;
create policy "affiliate reads own payout requests" on public.dulonbet_affiliate_payout_requests
for select to authenticated
using (affiliate_user_id = (select auth.uid()) or public.dulonbet_affiliate_is_admin());

drop policy if exists "admin reads affiliate settings" on public.dulonbet_affiliate_settings;
create policy "admin reads affiliate settings" on public.dulonbet_affiliate_settings
for select to authenticated
using (public.dulonbet_affiliate_is_admin());

create index if not exists dulonbet_affiliate_commissions_referral_idx
  on public.dulonbet_affiliate_commissions(referral_id);
create index if not exists dulonbet_affiliate_commissions_payout_request_idx
  on public.dulonbet_affiliate_commissions(payout_request_id);
