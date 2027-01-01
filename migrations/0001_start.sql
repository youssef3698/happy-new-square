-- No emails, passwords or IP addresses. A player is a nickname and a secret key.
create table players (
  id text primary key,
  key_hash text not null unique,
  name text not null default '',
  ink text not null,
  last_seen text not null default (date('now'))
) without rowid;
create index players_last_seen on players (last_seen);

-- The whole card as the browser knows it, see emptyCard() in public/game.js.
create table cards (
  player_id text not null references players on delete cascade,
  year integer not null,
  card text not null,
  rev integer not null default 1,
  primary key (player_id, year)
) without rowid;

create table groups (
  id text primary key,
  name text not null,
  code text not null unique
) without rowid;

create table members (
  group_id text not null references groups on delete cascade,
  player_id text not null references players on delete cascade,
  organizer integer not null default 0,
  joined_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  primary key (group_id, player_id)
) without rowid;
create index members_player on members (player_id);

-- The size limits live here so they hold when two people join at once.
create trigger members_limit before insert on members begin
  select raise(abort, 'group_full') where (select count(*) from members where group_id = new.group_id) >= 30;
  select raise(abort, 'too_many_groups') where (select count(*) from members where player_id = new.player_id) >= 10;
end;

-- After someone leaves, in any way: an empty group goes, and the earliest member takes over if nobody organizes.
create trigger members_left after delete on members begin
  delete from groups where id = old.group_id and not exists (select 1 from members where group_id = old.group_id);
  update members set organizer = 1
    where group_id = old.group_id
      and player_id = (select player_id from members where group_id = old.group_id order by joined_at, player_id limit 1)
      and exists (select 1 from groups where id = old.group_id)
      and not exists (select 1 from members where group_id = old.group_id and organizer);
end;

create table prizes (
  group_id text not null references groups on delete cascade,
  year integer not null,
  bingo text not null default '',
  full_card text not null default '',
  primary key (group_id, year)
) without rowid;

-- What happened lately. group_id is only set for things about one group.
create table events (
  id integer primary key,
  player_id text not null references players on delete cascade,
  group_id text references groups on delete cascade,
  year integer not null,
  kind text not null,
  detail text not null default '',
  at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index events_player on events (player_id, year);
create index events_group on events (group_id);

-- Counters for abuse limits. Keys hold a keyed hash, never an address.
create table limits (
  key text primary key,
  n integer not null,
  expires_at text not null
) without rowid;

-- Cheers for a crossed-off square. Undoing the square removes them.
create table cheers (
  player_id text not null references players on delete cascade,
  year integer not null,
  pos integer not null,
  fan_id text not null references players on delete cascade,
  primary key (player_id, year, pos, fan_id)
) without rowid;
create index cheers_fan on cheers (fan_id);
