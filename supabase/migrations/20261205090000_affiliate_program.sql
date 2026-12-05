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

-- A phone is attributed once only. We keep a SHA-256 digest, not the customer's phone number.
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

create or replace function public.dulonbet_affiliate_phone_hash(p_phone text)
returns text
language sql
immutable
strict
set search_path = pg_catalog, public, extensions
as $$
  select encode(digest(convert_to(regexp_replace(
    case
      when regexp_replace(p_phone, '[^0-9]', '', 'g') like '00229%'
        then substring(regexp_replace(p_phone, '[^0-9]', '', 'g') from 3)
      else regexp_replace(p_phone, '[^0-9]', '', 'g')
    end,
    '^0', '', 'g'
  ), 'UTF8'), 'sha256'), 'hex');
$$;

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
  where phone_hash = v_phone_hash;

  if not found then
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

  -- Backfill commissions if the transaction was already validated before attribution.
  perform public.dulonbet_affiliate_create_commission_for_reference(v_tx.reference);

  return jsonb_build_object('success', true, 'already_attributed', v_ref.source_transaction_reference <> v_tx.reference);
end;
$$;

-- Re-evaluate an existing transaction after its referral has been attached.
create or replace function public.dulonbet_affiliate_create_commission_for_reference(p_reference text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_tx public.dulonbet_transactions%rowtype;
begin
  select * into v_tx from public.dulonbet_transactions where reference = p_reference;
  if found then
    perform public.dulonbet_affiliate_create_commission_for_row(v_tx);
  end if;
end;
$$;

-- Internal row processor shared by the transaction trigger and attribution backfill.
create or replace function public.dulonbet_affiliate_create_commission_for_row(p_tx public.dulonbet_transactions)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  -- Reuse the exact same idempotent trigger logic by issuing no transaction update:
  -- commission logic is implemented inline below for the backfill case.
  if p_tx.phone is null then return; end if;
  -- Backfill is intentionally delegated to a harmless update of a dedicated status field
  -- only where the row already meets the final eligibility condition.
  if p_tx.operation_type = 'Dépôt' and p_tx.xbet_credit_status = 'credited' then
    update public.dulonbet_transactions set xbet_credit_status = 'credited'
    where reference = p_tx.reference;
  elsif p_tx.operation_type = 'Retrait' and p_tx.status = 'xbet_validated' then
    update public.dulonbet_transactions set status = 'xbet_validated'
    where reference = p_tx.reference;
  end if;
end;
$$;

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
revoke all on function public.dulonbet_affiliate_phone_hash(text) from public, anon, authenticated;
revoke all on function public.dulonbet_affiliate_create_commission() from public, anon, authenticated;
revoke all on function public.dulonbet_affiliate_create_commission_for_reference(text) from public, anon, authenticated;
revoke all on function public.dulonbet_affiliate_create_commission_for_row(public.dulonbet_transactions) from public, anon, authenticated;

grant execute on function public.dulonbet_attach_affiliate_referral(text,text) to service_role;
grant execute on function public.dulonbet_affiliate_phone_hash(text) to service_role;
