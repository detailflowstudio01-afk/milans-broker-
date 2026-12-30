-- EUR Broker: tables, row-level security and the "1 owner + 3 members" limit.
-- Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
-- NOTE: written carefully but NOT yet executed by the author. Read it once before running.

-- ---------- People ----------
create table public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  email        text not null,
  display_name text,
  role         text not null check (role in ('owner', 'member')),
  -- share of each PROFITABLE trade paid to the owner (0.20 = 20%). Always 0 for the owner.
  fee_rate     numeric(5, 4) not null default 0.2000 check (fee_rate >= 0 and fee_rate <= 1),
  -- risk per trade for this person, in % of their balance. NULL = bot default (owner 20, members 5).
  -- Already ran an older version of this file? Run only:
  --   alter table public.profiles add column risk_pct numeric(5, 2) check (risk_pct is null or (risk_pct > 0 and risk_pct <= 100));
  risk_pct     numeric(5, 2) check (risk_pct is null or (risk_pct > 0 and risk_pct <= 100)),
  created_at   timestamptz not null default now()
);

-- at most one owner, ever
create unique index profiles_one_owner on public.profiles (role) where role = 'owner';

-- helper used by the security policies (security definer = it may read profiles without recursion)
create or replace function public.is_owner()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'owner');
$$;

-- First account ever created = the owner. Every later account = a member, up to 3.
-- A 4th sign-up is rejected by the database itself, so the limit cannot be bypassed from the app.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  has_owner boolean;
  member_count int;
begin
  perform pg_advisory_xact_lock(424242); -- two sign-ups at the same moment cannot both slip through
  select exists (select 1 from public.profiles where role = 'owner') into has_owner;

  if not has_owner then
    insert into public.profiles (id, email, role, fee_rate) values (new.id, new.email, 'owner', 0);
  else
    select count(*) into member_count from public.profiles where role = 'member';
    if member_count >= 3 then
      raise exception 'EUR Broker: member limit reached (3). Remove a member before adding another.';
    end if;
    insert into public.profiles (id, email, role) values (new.id, new.email, 'member');
  end if;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- Bot data (written ONLY by the bot, using the service-role key) ----------
create table public.engine_state (
  user_id    uuid primary key references public.profiles (id) on delete cascade,
  state      jsonb not null,
  updated_at timestamptz not null default now()
);

create table public.trades (
  id        text primary key,
  user_id   uuid not null references public.profiles (id) on delete cascade,
  symbol    text not null,
  direction text not null,
  status    text not null,
  opened_at timestamptz not null,
  closed_at timestamptz,
  pnl       numeric(18, 6) not null default 0,
  fee       numeric(18, 6) not null default 0,
  data      jsonb not null
);
create index trades_user_opened on public.trades (user_id, opened_at desc);

-- every money movement: deposits, and both sides of each performance fee
create table public.ledger (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  kind       text not null check (kind in ('deposit', 'fee_paid', 'fee_received', 'adjustment')),
  amount     numeric(18, 6) not null, -- + into this balance, - out of it
  trade_id   text,
  memo       text,
  created_at timestamptz not null default now()
);
create index ledger_user_time on public.ledger (user_id, created_at desc);

create table public.bot_log (
  id         bigint generated always as identity primary key,
  user_id    uuid references public.profiles (id) on delete cascade,
  symbol     text,
  level      text,
  text       text not null,
  created_at timestamptz not null default now()
);
create index bot_log_user_time on public.bot_log (user_id, created_at desc);

-- instructions for the running bot (e.g. "record this deposit"), queued by the owner
create table public.commands (
  id           bigint generated always as identity primary key,
  kind         text not null check (kind in ('deposit')),
  payload      jsonb not null,
  status       text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  result       text,
  created_by   uuid references public.profiles (id),
  created_at   timestamptz not null default now(),
  processed_at timestamptz
);

-- ---------- Row-level security ----------
-- Members see ONLY their own rows. The owner sees everything. Nobody can write from the browser:
-- there are no insert/update/delete policies, and the bot writes with the service-role key.
alter table public.profiles     enable row level security;
alter table public.engine_state enable row level security;
alter table public.trades       enable row level security;
alter table public.ledger       enable row level security;
alter table public.bot_log      enable row level security;
alter table public.commands     enable row level security;

create policy "read own profile, owner reads all" on public.profiles
  for select using (id = auth.uid() or public.is_owner());
create policy "read own state, owner reads all" on public.engine_state
  for select using (user_id = auth.uid() or public.is_owner());
create policy "read own trades, owner reads all" on public.trades
  for select using (user_id = auth.uid() or public.is_owner());
create policy "read own ledger, owner reads all" on public.ledger
  for select using (user_id = auth.uid() or public.is_owner());
create policy "read own log, owner reads all" on public.bot_log
  for select using (user_id = auth.uid() or public.is_owner());

create policy "owner reads commands" on public.commands
  for select using (public.is_owner());
create policy "owner queues commands" on public.commands
  for insert with check (public.is_owner() and created_by = auth.uid());
