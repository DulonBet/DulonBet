create or replace function public.dulonbet_attach_affiliate_referral(
  p_transaction_reference text,
  p_referral_code text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_tx public.dulonbet_transactions%rowtype;
  v_affiliate public.dulonbet_affiliate_profiles%rowtype;
  v_hash text;
  v_ref public.dulonbet_affiliate_referrals%rowtype;
begin
  if p_transaction_reference is null or p_referral_code is null then
    raise exception 'Référence ou code de parrainage manquant';
  end if;

  select * into v_tx
  from public.dulonbet_transactions
  where reference = p_transaction_reference;

  if not found or v_tx.phone is null then
    raise exception 'Transaction introuvable';
  end if;

  select * into v_affiliate
  from public.dulonbet_affiliate_profiles
  where referral_code = upper(trim(p_referral_code))
    and status = 'active';

  if not found then
    raise exception 'Code affilié invalide ou inactif';
  end if;

  v_hash := public.dulonbet_affiliate_phone_hash(v_tx.phone);

  if v_affiliate.phone_e164 is not null
    and public.dulonbet_affiliate_phone_hash(v_affiliate.phone_e164) = v_hash then
    raise exception 'Auto-parrainage interdit';
  end if;

  -- Do not attribute an already-established DulonBet customer to a later referral.
  if exists (
    select 1
    from public.dulonbet_transactions older
    where older.reference <> v_tx.reference
      and older.created_at < v_tx.created_at
      and older.phone is not null
      and public.dulonbet_affiliate_phone_hash(older.phone) = v_hash
      and (
        (older.operation_type = 'Dépôt' and older.xbet_credit_status = 'credited')
        or (older.operation_type = 'Retrait' and older.status = 'xbet_validated')
      )
  ) then
    raise exception 'Ce client a déjà effectué une opération validée';
  end if;

  insert into public.dulonbet_affiliate_referrals (
    affiliate_user_id, phone_hash, phone_last4, source_transaction_reference
  ) values (
    v_affiliate.user_id, v_hash,
    right(regexp_replace(v_tx.phone, '[^0-9]', '', 'g'), 4),
    v_tx.reference
  )
  on conflict (phone_hash) do nothing;

  select * into v_ref
  from public.dulonbet_affiliate_referrals
  where phone_hash = v_hash;

  if v_ref.affiliate_user_id <> v_affiliate.user_id then
    raise exception 'Ce numéro est déjà attribué à un autre affilié';
  end if;

  if v_tx.operation_type = 'Dépôt' and v_tx.xbet_credit_status = 'credited' then
    update public.dulonbet_transactions
    set xbet_credit_status = 'credited'
    where reference = v_tx.reference;
  elsif v_tx.operation_type = 'Retrait' and v_tx.status = 'xbet_validated' then
    update public.dulonbet_transactions
    set status = 'xbet_validated'
    where reference = v_tx.reference;
  end if;

  return jsonb_build_object('success', true, 'already_attributed', v_ref.source_transaction_reference <> v_tx.reference);
end;
$$;
