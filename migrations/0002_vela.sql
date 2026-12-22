-- Market desk: unowned rows (no accounts). No private keys, no personal data.

create table if not exists market_prints (
  id            bigserial primary key,
  coin          text not null,
  mark_px       numeric not null,
  prev_day_px   numeric,
  funding       numeric,
  open_interest numeric,
  day_ntl_vlm   numeric,
  premium       numeric,
  oracle_px     numeric,
  sz_decimals   int not null,
  max_leverage  int not null,
  asset_index   int not null,
  captured_at   timestamptz not null default now()
);
create index if not exists market_prints_coin_time_idx on market_prints (coin, captured_at desc);

create table if not exists technical_reads (
  id           bigserial primary key,
  coin         text not null,
  interval     text not null,
  bias         text not null,
  score        int not null,
  rsi          numeric,
  ema20        numeric,
  ema50        numeric,
  macd         numeric,
  macd_signal  numeric,
  atr          numeric,
  last_close   numeric,
  support      numeric,
  resistance   numeric,
  notes        text not null,
  captured_at  timestamptz not null default now()
);
create index if not exists technical_reads_coin_time_idx on technical_reads (coin, captured_at desc);

create table if not exists fundamental_reads (
  id           bigserial primary key,
  coin         text not null,
  funding_bps  numeric,
  oi_usd       numeric,
  volume_usd   numeric,
  premium_bps  numeric,
  crowding     text not null,
  score        int not null,
  notes        text not null,
  captured_at  timestamptz not null default now()
);
create index if not exists fundamental_reads_coin_time_idx on fundamental_reads (coin, captured_at desc);

create table if not exists news_items (
  id           bigserial primary key,
  headline     text not null,
  summary      text not null,
  coin         text,
  heat         int not null default 0,
  source_url   text,
  captured_at  timestamptz not null default now()
);

create table if not exists directives (
  id           bigserial primary key,
  kind         text not null,
  coin         text,
  side         text,
  price        numeric,
  trigger_rel  text,
  body         text not null,
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);

create table if not exists desk_messages (
  id          bigserial primary key,
  role        text not null,
  body        text not null,
  created_at  timestamptz not null default now()
);

create table if not exists paper_account (
  id          int primary key,
  equity      numeric not null,
  cash        numeric not null,
  updated_at  timestamptz not null default now(),
  constraint paper_account_singleton check (id = 1)
);

insert into paper_account (id, equity, cash)
values (1, 10000, 10000)
on conflict (id) do nothing;

create table if not exists paper_positions (
  id         bigserial primary key,
  coin       text not null,
  side       text not null,
  size       numeric not null,
  entry_px   numeric not null,
  stop_px    numeric not null,
  margin     numeric not null,
  opened_at  timestamptz not null default now(),
  closed_at  timestamptz,
  exit_px    numeric,
  pnl        numeric
);

create table if not exists paper_fills (
  id         bigserial primary key,
  coin       text not null,
  side       text not null,
  size       numeric not null,
  px         numeric not null,
  reason     text not null,
  created_at timestamptz not null default now()
);

create table if not exists live_events (
  id         bigserial primary key,
  address    text not null,
  coin       text not null,
  side       text not null,
  size       numeric not null,
  px         numeric not null,
  status     text not null,
  detail     text not null,
  created_at timestamptz not null default now()
);

create table if not exists desk_runs (
  id            int primary key,
  last_engine_at timestamptz,
  last_news_at   timestamptz,
  constraint desk_runs_singleton check (id = 1)
);

insert into desk_runs (id) values (1) on conflict (id) do nothing;

insert into desk_messages (role, body)
select 'desk',
  'Mesa pronta. O motor lê tendência de 1h, RSI, MACD e funding na Hyperliquid. Diga o que ele não está vendo: um veto, um viés, um nível ou um ponto cego.'
where not exists (select 1 from desk_messages);
