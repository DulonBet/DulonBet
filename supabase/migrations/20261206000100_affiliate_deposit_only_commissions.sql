create or replace function public.dulonbet_affiliate_create_commission()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare
  v_phone_hash text;
  v_referral public.dulonbet_affiliate_referrals%rowtype;
  v_type text;
  v_commission bigint;
begin
  if new.operation_type <> 'Dépôt'
     or new.xbet_credit_status <> 'credited'
     or new.phone is null
     or length(regexp_replace(new.phone, '[^0-9]', '', 'g')) < 8 then
    return new;
  end if;

  v_phone_hash := public.dulonbet_affiliate_phone_hash(new.phone);
  select * into v_referral
  from public.dulonbet_affiliate_referrals
  where phone_hash = v_phone_hash
  for update;

  if not found then return new; end if;

  if not exists (
    select 1 from public.dulonbet_affiliate_profiles p
    where p.user_id = v_referral.affiliate_user_id and p.status = 'active'
  ) then
    return new;
  end if;

  if exists (
    select 1 from public.dulonbet_affiliate_commissions c
    where c.referral_id = v_referral.id and c.commission_type = 'first_deposit'
  ) then
    v_type := 'deposit';
    v_commission := floor(new.amount_fcfa * 0.02)::bigint;
  else
    v_type := 'first_deposit';
    v_commission := 0;
  end if;

  insert into public.dulonbet_affiliate_commissions (
    affiliate_user_id, referral_id, transaction_reference,
    operation_type, commission_type, transaction_amount_fcfa,
    rate, commission_fcfa
  ) values (
    v_referral.affiliate_user_id, v_referral.id, new.reference,
    'Dépôt', v_type, new.amount_fcfa,
    case when v_type = 'first_deposit' then 0 else 0.02 end,
    v_commission
  ) on conflict (transaction_reference) do nothing;

  if v_type = 'first_deposit' then
    update public.dulonbet_affiliate_referrals
    set first_qualified_deposit_at = coalesce(first_qualified_deposit_at, now())
    where id = v_referral.id;
  end if;

  return new;
end;
$function$;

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
set search_path to 'pg_catalog', 'public', 'auth'
as $function$
begin
  if not public.dulonbet_affiliate_is_admin() then
    raise exception 'Accès administrateur requis';
  end if;
  if p_minimum_payout < 0 then
    raise exception 'Minimum de paiement invalide';
  end if;

  update public.dulonbet_affiliate_settings
  set first_deposit_bonus_below_fcfa = 0,
      first_deposit_bonus_from_fcfa = 0,
      subsequent_deposit_rate = 0.02,
      withdrawal_rate = 0,
      minimum_payout_fcfa = p_minimum_payout,
      updated_at = now()
  where id = true;

  return jsonb_build_object('success', true);
end;
$function$;

update public.dulonbet_affiliate_settings
set first_deposit_bonus_below_fcfa = 0,
    first_deposit_bonus_from_fcfa = 0,
    subsequent_deposit_rate = 0.02,
    withdrawal_rate = 0,
    updated_at = now()
where id = true;
