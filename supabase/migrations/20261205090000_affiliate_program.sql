-- DulonBet affiliate program: isolated tables and transaction-state ledger.
-- This migration does not alter any FeexPay or 1XBET Edge Function or API contract.

create extension if not exists pgcrypto;

create table if not exists public.dulonbet_affiliate_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  referral_code text not null unique,
  display_name text,
  phone_e164 text,
  payout_phone text,
  payout_network text,
  status text not null default 'pending'
    check (status in ('pending','active','suspended')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint affiliate_referral_code_format check (referral_code ~ '^[A-Z0-9]{5,16}$')
);

create table if not exists public.dulonbet_affiliate_settings (
  id boolean primary key default true check (id),
  first_deposit_threshold_fcfa bigint not null default 5000 check (first_deposit_threshold_fcfa > 0),
  first_deposit_bonus_below_fcfa bigint not null default 50 check (first_deposit_bonus_below_fcfa >= 0),
  first_deposit_bonus_from_fcfa bigint not null default 100 check (first_deposit_bonus_from_fcfa >= 0),
  subsequent_deposit_rate numeric(7,6) not null default 0.02 check (subsequent_deposit_rate between 0 and 1),
  withdrawal_rate numeric(7,6) not null default 0.01 check (withdrawal_rate between 0 and 1),
  minimum_payout_fcfa bigint not null default 0 check (minimum_payout_fcfa >= 0),
  updated_at timestamptz not null default now()
);

insert into public.dulonbet_affiliate_settings (id)
values (true)
on conflict (id) do nothing;

-- Private pepper prevents offline brute-force recovery of low-entropy phone numbers.
create table if not exists public.dulonbet_affiliate_private_config (
  id boolean primary key default true check (id),
  phone_hash_pepper bytea not null default extensions.gen_random_bytes(32)
);
insert into public.dulonbet_affiliate_private_config (id)
values (true) on conflict (id) do nothing;
alter table public.dulonbet_affiliate_private_config enable row level security;
revoke all on public.dulonbet_affiliate_private_config from anon, authenticated;

-- A phone is attributed once only. We store a keyed digest, not the customer's phone number.
create table if not exists public.dulonbet_affiliate_referrals (
  id uuid primary key default gen_random_uuid(),
  affiliate_user_id uuid not null references public.dulonbet_affiliate_profiles(user_id),
  phone_hash text not null unique,
  phone_last4 text,
  source_transaction_reference text not null unique,
  attributed_at timestamptz not null default now(),
  first_qualified_deposit_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists dulonbet_affiliate_referrals_affiliate_idx
  on public.dulonbet_affiliate_referrals(affiliate_user_id, attributed_at desc);

create table if not exists public.dulonbet_affiliate_commissions (
  id uuid primary key default gen_random_uuid(),
  affiliate_user_id uuid not null references public.dulonbet_affiliate_profiles(user_id),
  referral_id uuid not null references public.dulonbet_affiliate_referrals(id),
  transaction_reference text not null unique,
  operation_type text not null check (operation_type in ('Dépôt','Retrait')),
  commission_type text not null check (commission_type in ('first_deposit','deposit','withdrawal')),
  transaction_amount_fcfa bigint not null check (transaction_amount_fcfa > 0),
  rate numeric(7,6) not null default 0,
  commission_fcfa bigint not null check (commission_fcfa >= 0),
  status text not null default 'available'
    check (status in ('available','requested','paid','reversed')),
  created_at timestamptz not null default now(),
  paid_at timestamptz
);

create index if not exists dulonbet_affiliate_commissions_affiliate_idx
  on public.dulonbet_affiliate_commissions(affiliate_user_id, created_at desc);
create index if not exists dulonbet_affiliate_commissions_status_idx
  on public.dulonbet_affiliate_commissions(affiliate_user_id, status);

create table if not exists public.dulonbet_affiliate_payout_requests (
  id uuid primary key default gen_random_uuid(),
  affiliate_user_id uuid not null references public.dulonbet_affiliate_profiles(user_id),
  amount_fcfa bigint not null check (amount_fcfa > 0),
  payout_phone text not null,
  payout_network text,
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','paid')),
  admin_note text,
  requested_at timestamptz not null default now(),
  processed_at timestamptz
);

create index if not exists dulonbet_affiliate_payouts_affiliate_idx
  on public.dulonbet_affiliate_payout_requests(affiliate_user_id, requested_at desc);

alter table public.dulonbet_affiliate_commissions
  add column if not exists payout_request_id uuid
  references public.dulonbet_affiliate_payout_requests(id);

create or replace function public.dulonbet_affiliate_phone_hash(p_phone text)
returns text
language plpgsql
stable
strict
security definer
set search_path = pg_catalog, public, extensions
as $func$
declare
  v_digits text;
  v_normalized text;
  v_pepper bytea;
begin
  v_digits := regexp_replace(p_phone, '[^0-9]', '', 'g');
  if v_digits like '00229%' then
    v_digits := substring(v_digits from 3);
  end if;
  if v_digits like '229%' then
    v_normalized := v_digits;
  elsif v_digits like '01%' and length(v_digits) = 10 then
    v_normalized := '229' || v_digits;
  else
    v_normalized := v_digits;
  end if;

  select phone_hash_pepper into v_pepper
  from public.dulonbet_affiliate_private_config where id = true;

  return encode(digest(v_pepper || convert_to(v_normalized, 'UTF8'), 'sha256'), 'hex');
end;
$func$;

create or replace function public.dulonbet_affiliate_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1 from public.admin_users a where a.user_id = auth.uid()
  );
$$;

create or replace function public.dulonbet_affiliate_create_commission()
returns trigger
language plpgsql
security definer
set search_path = public, extensions, public
as $$
declare
  v_phone_hash text;
  v_referral public.dulonbet_affiliate_referrals%rowtype;
  v_settings public.dulonbet_affiliate_settings%rowtype;
  v_type text;
  v_rate numeric(7,6);
  v_commission bigint;
begin
  if new.phone is null or length(regexp_replace(new.phone, '[^0-9]', '', 'g')) < 8 then
    return new;
  end if;

  v_phone_hash := public.dulonbet_affiliate_phone_hash(new.phone);

  select * into v_referral
  from public.dulonbet_affiliate_referrals
  where phone_hash = v_phone_hash
  for update;

  if not found then
    return new;
  end if;

  if not exists (
    select 1 from public.dulonbet_affiliate_profiles p
    where p.user_id = v_referral.affiliate_user_id and p.status = 'active'
  ) then
    return new;
  end if;

  select * into v_settings from public.dulonbet_affiliate_settings where id = true;

  if new.operation_type = 'Dépôt' and new.xbet_credit_status = 'credited' then
    if exists (
      select 1 from public.dulonbet_affiliate_commissions c
      where c.referral_id = v_referral.id and c.commission_type = 'first_deposit'
    ) then
      v_type := 'deposit';
      v_rate := v_settings.subsequent_deposit_rate;
      v_commission := floor(new.amount_fcfa * v_rate)::bigint;
    else
      v_type := 'first_deposit';
      v_rate := 0;
      v_commission := case
        when new.amount_fcfa >= v_settings.first_deposit_threshold_fcfa
          then v_settings.first_deposit_bonus_from_fcfa
        else v_settings.first_deposit_bonus_below_fcfa
      end;
    end if;

    insert into public.dulonbet_affiliate_commissions (
      affiliate_user_id, referral_id, transaction_reference,
      operation_type, commission_type, transaction_amount_fcfa,
      rate, commission_fcfa
    ) values (
      v_referral.affiliate_user_id, v_referral.id, new.reference,
      'Dépôt', v_type, new.amount_fcfa, v_rate, v_commission
    ) on conflict (transaction_reference) do nothing;

    if v_type = 'first_deposit' then
      update public.dulonbet_affiliate_referrals
      set first_qualified_deposit_at = coalesce(first_qualified_deposit_at, now())
      where id = v_referral.id;
    end if;

  elsif new.operation_type = 'Retrait' and new.status = 'xbet_validated' then
    v_type := 'withdrawal';
    v_rate := v_settings.withdrawal_rate;
    v_commission := floor(new.amount_fcfa * v_rate)::bigint;

    insert into public.dulonbet_affiliate_commissions (
      affiliate_user_id, referral_id, transaction_reference,
      operation_type, commission_type, transaction_amount_fcfa,
      rate, commission_fcfa
    ) values (
      v_referral.affiliate_user_id, v_referral.id, new.reference,
      'Retrait', v_type, new.amount_fcfa, v_rate, v_commission
    ) on conflict (transaction_reference) do nothing;
  end if;

  return new;
end;
$$;

drop trigger if exists dulonbet_affiliate_commission_after_transaction
  on public.dulonbet_transactions;
create trigger dulonbet_affiliate_commission_after_transaction
after insert or update of status, xbet_credit_status, amount_fcfa, phone
on public.dulonbet_transactions
for each row execute function public.dulonbet_affiliate_create_commission();

-- Attach a referral to the phone used in an already-created DulonBet transaction.
-- Only the service-role Edge Function may call this RPC after validating the referral code.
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

  -- Re-fire the isolated ledger trigger for a transaction that completed before attribution.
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


-- Self-service affiliate application. The profile remains pending until an admin activates it.
create or replace function public.dulonbet_affiliate_apply(p_display_name text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, auth, extensions
as $func$
declare
  v_uid uuid := auth.uid();
  v_phone text;
  v_phone_confirmed_at timestamptz;
  v_code text;
  v_profile public.dulonbet_affiliate_profiles%rowtype;
begin
  if v_uid is null then raise exception 'Connexion requise'; end if;
  select phone, phone_confirmed_at into v_phone, v_phone_confirmed_at
  from auth.users where id = v_uid;
  if v_phone is null or v_phone_confirmed_at is null
     or length(regexp_replace(v_phone, '[^0-9]', '', 'g')) < 8 then
    raise exception 'Un numéro de téléphone vérifié est nécessaire';
  end if;

  select * into v_profile from public.dulonbet_affiliate_profiles where user_id = v_uid;
  if found then
    return jsonb_build_object('success', true, 'status', v_profile.status, 'referral_code', v_profile.referral_code);
  end if;

  loop
    v_code := upper(substr(encode(extensions.gen_random_bytes(8), 'hex'), 1, 8));
    exit when not exists (
      select 1 from public.dulonbet_affiliate_profiles where referral_code = v_code
    );
  end loop;

  insert into public.dulonbet_affiliate_profiles(user_id, referral_code, display_name, phone_e164)
  values (v_uid, v_code, nullif(trim(p_display_name), ''), v_phone);

  return jsonb_build_object('success', true, 'status', 'pending', 'referral_code', v_code);
end;
$func$;

-- One request reserves the affiliate's entire currently available balance atomically.
create or replace function public.dulonbet_affiliate_request_payout()
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $func$
declare
  v_uid uuid := auth.uid();
  v_profile public.dulonbet_affiliate_profiles%rowtype;
  v_settings public.dulonbet_affiliate_settings%rowtype;
  v_amount bigint;
  v_commission_ids uuid[];
  v_request_id uuid;
begin
  if v_uid is null then raise exception 'Connexion requise'; end if;

  select * into v_profile
  from public.dulonbet_affiliate_profiles
  where user_id = v_uid
  for update;

  if not found or v_profile.status <> 'active' then
    raise exception 'Compte affilié non actif';
  end if;
  if v_profile.payout_phone is null or trim(v_profile.payout_phone) = '' then
    raise exception 'Ajoute d’abord ton numéro de paiement';
  end if;

  select * into v_settings from public.dulonbet_affiliate_settings where id = true;
  select coalesce(sum(selected.commission_fcfa), 0)::bigint,
         coalesce(array_agg(selected.id), array[]::uuid[])
  into v_amount, v_commission_ids
  from (
    select id, commission_fcfa
    from public.dulonbet_affiliate_commissions
    where affiliate_user_id = v_uid and status = 'available'
    for update
  ) as selected;

  if v_amount <= 0 then raise exception 'Aucun gain disponible'; end if;
  if v_amount < v_settings.minimum_payout_fcfa then
    raise exception 'Le solde disponible est inférieur au minimum de retrait';
  end if;

  insert into public.dulonbet_affiliate_payout_requests(
    affiliate_user_id, amount_fcfa, payout_phone, payout_network
  ) values (v_uid, v_amount, v_profile.payout_phone, v_profile.payout_network)
  returning id into v_request_id;

  update public.dulonbet_affiliate_commissions
  set status = 'requested', payout_request_id = v_request_id
  where id = any(v_commission_ids) and status = 'available';

  return jsonb_build_object('success', true, 'request_id', v_request_id, 'amount_fcfa', v_amount);
end;
$func$;

create or replace function public.dulonbet_admin_process_affiliate_payout(
  p_request_id uuid,
  p_status text,
  p_admin_note text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_request public.dulonbet_affiliate_payout_requests%rowtype;
begin
  if not public.dulonbet_affiliate_is_admin() then raise exception 'Accès administrateur requis'; end if;
  if p_status not in ('approved','rejected','paid') then raise exception 'Statut invalide'; end if;

  select * into v_request from public.dulonbet_affiliate_payout_requests
  where id = p_request_id for update;
  if not found then raise exception 'Demande introuvable'; end if;
  if v_request.status in ('paid','rejected') then
    raise exception 'Cette demande a déjà été clôturée';
  end if;

  update public.dulonbet_affiliate_payout_requests
  set status = p_status, admin_note = p_admin_note,
      processed_at = case when p_status in ('paid','rejected') then now() else processed_at end
  where id = p_request_id;

  if p_status = 'paid' then
    update public.dulonbet_affiliate_commissions
    set status = 'paid', paid_at = now()
    where payout_request_id = p_request_id and status = 'requested';
  elsif p_status = 'rejected' then
    update public.dulonbet_affiliate_commissions
    set status = 'available', payout_request_id = null
    where payout_request_id = p_request_id and status = 'requested';
  end if;

  return jsonb_build_object('success', true, 'status', p_status);
end;
$func$;


create or replace function public.dulonbet_affiliate_update_payout_details(
  p_payout_phone text,
  p_payout_network text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'Connexion requise'; end if;
  if p_payout_phone is null or length(regexp_replace(p_payout_phone, '[^0-9]', '', 'g')) < 8 then
    raise exception 'Numéro de paiement invalide';
  end if;
  if p_payout_network not in ('MTN','Moov','Celtiis') then
    raise exception 'Réseau de paiement invalide';
  end if;

  update public.dulonbet_affiliate_profiles
  set payout_phone = trim(p_payout_phone),
      payout_network = p_payout_network,
      updated_at = now()
  where user_id = v_uid;

  if not found then raise exception 'Profil affilié introuvable'; end if;
  return jsonb_build_object('success', true);
end;
$func$;

create or replace function public.dulonbet_admin_set_affiliate_status(
  p_user_id uuid,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
begin
  if not public.dulonbet_affiliate_is_admin() then raise exception 'Accès administrateur requis'; end if;
  if p_status not in ('active','suspended','pending') then raise exception 'Statut invalide'; end if;
  update public.dulonbet_affiliate_profiles
  set status = p_status, updated_at = now()
  where user_id = p_user_id;
  if not found then raise exception 'Affilié introuvable'; end if;
  return jsonb_build_object('success', true, 'status', p_status);
end;
$func$;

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
set search_path = public
as $func$
begin
  if not public.dulonbet_affiliate_is_admin() then raise exception 'Accès administrateur requis'; end if;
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
$func$;

-- Prevent clients and affiliates from writing financial records directly.
alter table public.dulonbet_affiliate_profiles enable row level security;
alter table public.dulonbet_affiliate_settings enable row level security;
alter table public.dulonbet_affiliate_referrals enable row level security;
alter table public.dulonbet_affiliate_commissions enable row level security;
alter table public.dulonbet_affiliate_payout_requests enable row level security;

drop policy if exists "affiliate reads own profile" on public.dulonbet_affiliate_profiles;
create policy "affiliate reads own profile" on public.dulonbet_affiliate_profiles
for select to authenticated
using (user_id = auth.uid() or public.dulonbet_affiliate_is_admin());

drop policy if exists "affiliate reads own referrals" on public.dulonbet_affiliate_referrals;
create policy "affiliate reads own referrals" on public.dulonbet_affiliate_referrals
for select to authenticated
using (affiliate_user_id = auth.uid() or public.dulonbet_affiliate_is_admin());

drop policy if exists "affiliate reads own commissions" on public.dulonbet_affiliate_commissions;
create policy "affiliate reads own commissions" on public.dulonbet_affiliate_commissions
for select to authenticated
using (affiliate_user_id = auth.uid() or public.dulonbet_affiliate_is_admin());

drop policy if exists "affiliate reads own payout requests" on public.dulonbet_affiliate_payout_requests;
create policy "affiliate reads own payout requests" on public.dulonbet_affiliate_payout_requests
for select to authenticated
using (affiliate_user_id = auth.uid() or public.dulonbet_affiliate_is_admin());

drop policy if exists "admin reads affiliate settings" on public.dulonbet_affiliate_settings;
create policy "admin reads affiliate settings" on public.dulonbet_affiliate_settings
for select to authenticated
using (public.dulonbet_affiliate_is_admin());

revoke all on public.dulonbet_affiliate_profiles from anon, authenticated;
revoke all on public.dulonbet_affiliate_settings from anon, authenticated;
revoke all on public.dulonbet_affiliate_referrals from anon, authenticated;
revoke all on public.dulonbet_affiliate_commissions from anon, authenticated;
revoke all on public.dulonbet_affiliate_payout_requests from anon, authenticated;

grant select on public.dulonbet_affiliate_profiles to authenticated;
grant select on public.dulonbet_affiliate_referrals to authenticated;
grant select on public.dulonbet_affiliate_commissions to authenticated;
grant select on public.dulonbet_affiliate_payout_requests to authenticated;
grant select on public.dulonbet_affiliate_settings to authenticated;

revoke all on function public.dulonbet_attach_affiliate_referral(text,text) from public, anon, authenticated;
revoke all on function public.dulonbet_affiliate_apply(text) from public, anon;
revoke all on function public.dulonbet_affiliate_request_payout() from public, anon;
revoke all on function public.dulonbet_admin_process_affiliate_payout(uuid,text,text) from public, anon;
revoke all on function public.dulonbet_affiliate_update_payout_details(text,text) from public, anon;
revoke all on function public.dulonbet_admin_set_affiliate_status(uuid,text) from public, anon;
revoke all on function public.dulonbet_admin_update_affiliate_settings(bigint,bigint,bigint,numeric,numeric,bigint) from public, anon;
revoke all on function public.dulonbet_affiliate_phone_hash(text) from public, anon, authenticated;
revoke all on function public.dulonbet_affiliate_create_commission() from public, anon, authenticated;

grant execute on function public.dulonbet_attach_affiliate_referral(text,text) to service_role;
grant execute on function public.dulonbet_affiliate_apply(text) to authenticated;
grant execute on function public.dulonbet_affiliate_request_payout() to authenticated;
grant execute on function public.dulonbet_admin_process_affiliate_payout(uuid,text,text) to authenticated;
grant execute on function public.dulonbet_affiliate_update_payout_details(text,text) to authenticated;
grant execute on function public.dulonbet_admin_set_affiliate_status(uuid,text) to authenticated;
grant execute on function public.dulonbet_admin_update_affiliate_settings(bigint,bigint,bigint,numeric,numeric,bigint) to authenticated;
grant execute on function public.dulonbet_affiliate_phone_hash(text) to service_role;
