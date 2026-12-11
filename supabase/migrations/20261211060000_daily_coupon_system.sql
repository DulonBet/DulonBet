begin;

create table if not exists public.dulonbet_daily_coupons (
  coupon_date date primary key,
  coupon jsonb not null,
  status text not null default 'published'
    constraint dulonbet_daily_coupons_status_check check (status in ('published','empty','draft')),
  source text not null default 'api-football-1xbet',
  generated_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.dulonbet_coupon_results (
  id bigint generated always as identity primary key,
  coupon_date date not null,
  home text not null,
  away text not null,
  pick_type text not null,
  fixture_id bigint,
  home_goals integer,
  away_goals integer,
  fixture_status text,
  outcome text not null default 'pending'
    constraint dulonbet_coupon_results_outcome_check check (outcome in ('pending','won','lost','void')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint dulonbet_coupon_results_unique_match unique (coupon_date, home, away)
);

alter table public.dulonbet_coupon_results
  drop constraint if exists dulonbet_coupon_results_pick_type_check;
alter table public.dulonbet_coupon_results
  add constraint dulonbet_coupon_results_pick_type_check
  check (pick_type = any (array[
    'home_win','away_win','draw','home_or_draw','home_or_away','draw_or_away',
    'btts_yes','btts_no','over_1_5','under_1_5','over_2_5','under_2_5',
    'over_2_0','total_over_2','home_win_any_half'
  ]::text[]));

create index if not exists dulonbet_coupon_results_pending_idx
  on public.dulonbet_coupon_results (coupon_date, outcome);

alter table public.dulonbet_daily_coupons enable row level security;
alter table public.dulonbet_coupon_results enable row level security;

commit;
