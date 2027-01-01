-- No emails, passwords or IP addresses. A player is a nickname and a secret key.
create table if not exists players (
  id uuid primary key,
  key_hash text not null unique,
  name text not null default '',
  ink text not null,
  created_at timestamptz not null default now(),
  last_seen date not null default current_date
);
create index if not exists players_last_seen on players (last_seen);

-- The whole card as the browser knows it, see emptyCard() in public/game.js.
create table if not exists cards (
  player_id uuid not null references players on delete cascade,
  year int not null,
  card jsonb not null,
  rev int not null default 1,
  primary key (player_id, year)
);

create table if not exists groups (
  id uuid primary key,
  name text not null,
  code text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists members (
  group_id uuid not null references groups on delete cascade,
  player_id uuid not null references players on delete cascade,
  organizer boolean not null default false,
  joined_at timestamptz not null default now(),
  primary key (group_id, player_id)
);
create index if not exists members_player on members (player_id);

create table if not exists prizes (
  group_id uuid not null references groups on delete cascade,
  year int not null,
  bingo text not null default '',
  full_card text not null default '',
  primary key (group_id, year)
);

-- What happened lately. group_id is only set for things about one group.
create table if not exists events (
  id bigint generated always as identity primary key,
  player_id uuid not null references players on delete cascade,
  group_id uuid references groups on delete cascade,
  year int not null,
  kind text not null,
  detail text not null default '',
  at timestamptz not null default now()
);
create index if not exists events_player on events (player_id, year, id desc);
create index if not exists events_group on events (group_id);
create index if not exists events_at on events (at);

-- Counters for abuse limits. Keys hold a keyed hash, never an address.
create table if not exists limits (
  key text primary key,
  n int not null,
  expires_at timestamptz not null
);
