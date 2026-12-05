-- Soft-delete affiliate accounts without deleting financial history.
-- Existing referrals, commissions and payout requests remain linked and auditable.
-- This migration is isolated from all 1XBET and FeexPay functions and APIs.

alter table public.dulonbet_affiliate_profiles
  drop constraint if exists dulonbet_affiliate_profiles_status_check;

alter table public.dulonbet_affiliate_profiles
  add constraint dulonbet_affiliate_profiles_status_check
  check (status in ('pending','active','suspended','deleted'));

create or replace function public.dulonbet_admin_set_affiliate_status(
  p_user_id uuid,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  v_unsettled_commissions bigint;
  v_open_payouts bigint;
begin
  if not public.dulonbet_affiliate_is_admin() then
    raise exception 'Accès administrateur requis';
  end if;
  if p_user_id is null or p_status not in ('pending','active','suspended','deleted') then
    raise exception 'Paramètres invalides';
  end if;

  if p_status = 'deleted' then
    select count(*) into v_unsettled_commissions
    from public.dulonbet_affiliate_commissions
    where affiliate_user_id = p_user_id
      and status in ('available','requested');

    select count(*) into v_open_payouts
    from public.dulonbet_affiliate_payout_requests
    where affiliate_user_id = p_user_id
      and status in ('pending','approved');

    if v_unsettled_commissions > 0 or v_open_payouts > 0 then
      raise exception 'Suppression impossible : solde de commissions ou paiement encore à traiter.';
    end if;
  end if;

  update public.dulonbet_affiliate_profiles
  set status = p_status, updated_at = now()
  where user_id = p_user_id;

  if not found then
    raise exception 'Affilié introuvable';
  end if;

  return jsonb_build_object('success', true, 'status', p_status);
end;
$$;

revoke all on function public.dulonbet_admin_set_affiliate_status(uuid,text) from public, anon;
grant execute on function public.dulonbet_admin_set_affiliate_status(uuid,text) to authenticated;
