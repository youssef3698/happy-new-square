-- Lets the latest news of one person, or of one group, be read without passing over anything else.
drop index events_player;
create index events_player on events (player_id, year, group_id);
drop index events_group;
create index events_group on events (group_id, year);

-- Whoever leaves a group takes their cheers from its cards, except where they still share another group.
drop trigger members_left_cheers;
create trigger members_left_cheers after delete on members begin
  update cards set cheers = json_remove(cheers, '$."' || old.player_id || '"'), rev = rev + 1
    where player_id in (select player_id from members where group_id = old.group_id)
      and json_type(cheers, '$."' || old.player_id || '"') is not null
      and not exists (select 1 from members a join members b on b.group_id = a.group_id
        where a.player_id = old.player_id and b.player_id = cards.player_id);
end;
