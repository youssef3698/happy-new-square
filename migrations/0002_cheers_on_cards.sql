-- Cheers live on the card they're for, so a busy board costs no extra reads: { fan id: [squares] }
drop table cheers;
alter table cards add column cheers text not null default '{}';
-- Which progress update an event is about, so removing the update removes its note here too.
alter table events add column step integer;

-- A card is only replaced by someone who saw its latest version. Anything else in the same batch is undone too.
create trigger cards_stale before update on cards when new.rev <> old.rev + 1 begin
  select raise(abort, 'stale_card');
end;

-- Whoever leaves a group takes their cheers from its cards.
create trigger members_left_cheers after delete on members begin
  update cards set cheers = json_remove(cheers, '$."' || old.player_id || '"'), rev = rev + 1
    where player_id in (select player_id from members where group_id = old.group_id)
      and json_type(cheers, '$."' || old.player_id || '"') is not null;
end;
