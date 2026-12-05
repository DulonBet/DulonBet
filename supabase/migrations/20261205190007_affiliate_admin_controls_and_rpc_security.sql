-- Administrative controls and RPC security for DulonBet affiliate program.
-- Does not modify FeexPay or 1XBET APIs or transaction functions.

create or replace function public.dulonbet_admin_set_affiliate_status(
  p_user_id uuid,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.dulonbet_affiliate_is_admin() then
    raise exception 'Accès administrateur requis';
  end if;
  if p_user_id is null or p_status not in ('pending','active','suspended') then
    raise exception 'Paramètres invalides';
  end if;
  update public.dulonbet_affiliate_profiles
  set status = p_status, updated_at = now()
  where user_id = p_user_id;
  if not found then raise exception 'Affilié introuvable'; end if;
  return jsonb_build_object('success', true, 'status', p_status);
end;
$$;

create or replace function public.dulonbet_admin_process_affiliate_payout(
  p_request_id uuid,
  p_status text,
  p_admin_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  v_request public.dulonbet_affiliate_payout_requests%rowtype;
begin
  if not public.dulonbet_affiliate_is_admin() then
    raise exception 'Accès administrateur requis';
  end if;
  if p_request_id is null or p_status not in ('approved','paid','rejected') then
    raise exception 'Paramètres invalides';
  end if;
  select * into v_request
  from public.dulonbet_affiliate_payout_requests
  where id = p_request_id
  for update;
  if not found then raise exception 'Demande de paiement introuvable'; end if;
  if v_request.status in ('paid','rejected') then
    if v_request.status = p_status then
      return jsonb_build_object('success', true, 'status', v_request.status, 'already_processed', true);
    end if;
    raise exception 'Cette demande a déjà été clôturée';
  end if;
  if p_status = 'approved' then
    update public.dulonbet_affiliate_payout_requests
    set status = 'approved', admin_note = nullif(trim(p_admin_note), '')
    where id = p_request_id;
  elsif p_status = 'paid' then
    update public.dulonbet_affiliate_payout_requests
    set status = 'paid', admin_note = nullif(trim(p_admin_note), ''), processed_at = now()
    where id = p_request_id;
    update public.dulonbet_affiliate_commissions
    set status = 'paid', paid_at = now()
    where payout_request_id = p_request_id and status = 'requested';
  elsif p_status = 'rejected' then
    update public.dulonbet_affiliate_payout_requests
    set status = 'rejected', admin_note = nullif(trim(p_admin_note), ''), processed_at = now()
    where id = p_request_id;
    update public.dulonbet_affiliate_commissions
    set status = 'available', payout_request_id = null
    where payout_request_id = p_request_id and status = 'requested';
  end if;
  return jsonb_build_object('success', true, 'status', p_status);
end;
$$;

create or replace function public.dulonbet_admin_update_affiliate_settings(
  p_threshold bigint,
  p_bonus_below bigint,
  p_bonus_from bigint,
  p_deposit_rate numeric,
  p_withdrawal_rate numeric,
  p_minimum_payout bigint
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
begin
  if not public.dulonbet_affiliate_is_admin() then
    raise exception 'Accès administrateur requis';
  end if;
  if p_threshold <= 0 or p_bonus_below < 0 or p_bonus_from < 0
     or p_deposit_rate < 0 or p_deposit_rate > 1
     or p_withdrawal_rate < 0 or p_withdrawal_rate > 1
     or p_minimum_payout < 0 then
    raise exception 'Paramètres de commission invalides';
  end if;
  update public.dulonbet_affiliate_settings
  set first_deposit_threshold_fcfa = p_threshold,
      first_deposit_bonus_below_fcfa = p_bonus_below,
      first_deposit_bonus_from_fcfa = p_bonus_from,
      subsequent_deposit_rate = p_deposit_rate,
      withdrawal_rate = p_withdrawal_rate,
      minimum_payout_fcfa = p_minimum_payout,
      updated_at = now()
  where id = true;
  return jsonb_build_object('success', true);
end;
$$;

revoke all on function public.dulonbet_affiliate_phone_hash(text) from public, anon, authenticated;
revoke all on function public.dulonbet_affiliate_create_commission() from public, anon, authenticated;
revoke all on function public.dulonbet_attach_affiliate_referral(text,text) from public, anon, authenticated;
grant execute on function public.dulonbet_attach_affiliate_referral(text,text) to service_role;

revoke all on function public.dulonbet_affiliate_apply(text) from public, anon;
revoke all on function public.dulonbet_affiliate_is_admin() from public, anon;
revoke all on function public.dulonbet_affiliate_request_payout() from public, anon;
revoke all on function public.dulonbet_affiliate_update_payout_details(text,text) from public, anon;
grant execute on function public.dulonbet_affiliate_apply(text) to authenticated;
grant execute on function public.dulonbet_affiliate_is_admin() to authenticated;
grant execute on function public.dulonbet_affiliate_request_payout() to authenticated;
grant execute on function public.dulonbet_affiliate_update_payout_details(text,text) to authenticated;

revoke all on function public.dulonbet_admin_set_affiliate_status(uuid,text) from public, anon;
revoke all on function public.dulonbet_admin_process_affiliate_payout(uuid,text,text) from public, anon;
revoke all on function public.dulonbet_admin_update_affiliate_settings(bigint,bigint,bigint,numeric,numeric,bigint) from public, anon;
grant execute on function public.dulonbet_admin_set_affiliate_status(uuid,text) to authenticated;
grant execute on function public.dulonbet_admin_process_affiliate_payout(uuid,text,text) to authenticated;
grant execute on function public.dulonbet_admin_update_affiliate_settings(bigint,bigint,bigint,numeric,numeric,bigint) to authenticated;
