-- [[Feature - Let a GM set Evolutions for Homebrew Pokemon]]: a GM can add / remove evolution edges for their own
-- Homebrew species -- into or out of a global species too (a Homebrew Eeveelution), with a method (Level / Item /
-- Loyalty / Trade) and at most one extra requirement (knows a Move / Gender).

-- 1. evolution_triggers: Trade becomes its own method (was folded into 'other', which stays for conditions this app
--    can't check), one optional extra requirement, and a Campaign scope -- null = a global edge (unchanged, visible to
--    everyone), set = only that Campaign's GM and players see it. Without the scope, a Homebrew edge out of a global
--    species would show every user a dangling evolution slot pointing at a species they can't see.
alter table evolution_triggers drop constraint evolution_triggers_trigger_type_check;
alter table evolution_triggers add constraint evolution_triggers_trigger_type_check
  check (trigger_type in ('level', 'loyalty', 'item', 'trade', 'other'));

alter table evolution_triggers
  add column campaign_id uuid references campaigns(id) on delete cascade,
  add column required_move_id int references moves(id) on delete cascade,
  add column required_gender text check (required_gender in ('male', 'female', 'genderless'));

create index on evolution_triggers (campaign_id);
create index on evolution_triggers (to_pokedex_id);

-- Deleting a Homebrew species (or Homebrew item) used to fail on these FKs once it had an evolution edge; the edge
-- goes with it instead. Global species / items are only ever removed by migrations, which already handle their edges.
alter table evolution_triggers drop constraint evolution_triggers_from_pokedex_id_fkey;
alter table evolution_triggers add constraint evolution_triggers_from_pokedex_id_fkey
  foreign key (from_pokedex_id) references pokedex(id) on delete cascade;
alter table evolution_triggers drop constraint evolution_triggers_to_pokedex_id_fkey;
alter table evolution_triggers add constraint evolution_triggers_to_pokedex_id_fkey
  foreign key (to_pokedex_id) references pokedex(id) on delete cascade;
alter table evolution_triggers drop constraint evolution_triggers_item_id_fkey;
alter table evolution_triggers add constraint evolution_triggers_item_id_fkey
  foreign key (item_id) references items(id) on delete cascade;

-- 2. Read access: global rows public as before, Campaign rows for that Campaign's GM and players. No write policies:
--    every write goes through the two functions below.
drop policy "Public read access" on evolution_triggers;
create policy "Global evolutions are public-read" on evolution_triggers
  for select using (campaign_id is null);
create policy "Campaign GM and players view their campaign's evolutions" on evolution_triggers
  for select using (campaign_id is not null and (is_campaign_gm(campaign_id) or is_campaign_member(campaign_id)));

-- evolution_chains and pokedex.evolution_chain_id stay global-only and are never touched by a Homebrew evolution: they are
-- shared by every Campaign, so linking e.g. Tauros -> a Homebrew species -> Miltank through them would show Tauros and
-- Miltank as one family to everybody (and could change what a Tauros parent hatches). The app works out a family as the
-- global chain plus the Pokemon's own Campaign's edges instead (loadFamilyIds in lib/pta3/evolution.ts).

-- 3. Item evolutions accept any item -- global or the Campaign's own -- tagged into the "Evolution Stones" category, which
--    now holds more than literal stones, so it is to be renamed to "Evolution items" (per the user). The rename itself is
--    left to the NEXT release: the version live before this one looks the category up by its old name and can keep running
--    for up to a day after this migration. Until then the code and the function below accept both names.

-- 4. Writes. SECURITY DEFINER functions, so every rule is checked in one place: the caller GMs this Campaign, at least one
--    end is this Campaign's own Homebrew species and the other is global or also this Campaign's, the item is an
--    evolution item, and there is at most one extra requirement.
create or replace function gm_add_evolution(
  p_campaign_id uuid,
  p_from_pokedex_id int,
  p_to_pokedex_id int,
  p_trigger_type text,
  p_level_requirement int default null,
  p_item_id int default null,
  p_required_move_id int default null,
  p_required_gender text default null
)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from pokedex%rowtype;
  v_to pokedex%rowtype;
  v_new_id int;
begin
  if not is_campaign_gm(p_campaign_id) then
    raise exception 'Only the GM can set evolutions for this Campaign''s species';
  end if;
  if p_from_pokedex_id = p_to_pokedex_id then
    raise exception 'A species can''t evolve into itself';
  end if;

  select * into v_from from pokedex where id = p_from_pokedex_id;
  select * into v_to from pokedex where id = p_to_pokedex_id;
  if v_from.id is null or v_to.id is null then
    raise exception 'Species not found';
  end if;
  if (v_from.campaign_id is not null and v_from.campaign_id <> p_campaign_id)
     or (v_to.campaign_id is not null and v_to.campaign_id <> p_campaign_id) then
    raise exception 'Species not found';
  end if;
  if v_from.campaign_id is distinct from p_campaign_id and v_to.campaign_id is distinct from p_campaign_id then
    raise exception 'One of the two species must be one of this Campaign''s own Homebrew species';
  end if;

  if p_trigger_type not in ('level', 'loyalty', 'item', 'trade') then
    raise exception 'Unknown evolution method';
  end if;
  if p_trigger_type = 'level' and (p_level_requirement is null or p_level_requirement < 1) then
    raise exception 'A Level evolution needs a level of 1 or more';
  end if;
  if p_trigger_type <> 'level' then
    p_level_requirement := null;
  end if;
  if p_trigger_type = 'item' then
    if p_item_id is null or not exists (
      select 1 from items i
      join items_item_categories iic on iic.item_id = i.id
      join item_categories c on c.id = iic.item_category_id
      where i.id = p_item_id
        and (i.campaign_id is null or i.campaign_id = p_campaign_id)
        and c.name in ('Evolution Stones', 'Evolution items') and c.campaign_id is null
    ) then
      raise exception 'An Item evolution needs an evolution item';
    end if;
  else
    p_item_id := null;
  end if;
  if p_required_move_id is not null and not exists (
    select 1 from moves where id = p_required_move_id and (campaign_id is null or campaign_id = p_campaign_id)
  ) then
    raise exception 'Move not found';
  end if;
  if p_required_move_id is not null and p_required_gender is not null then
    raise exception 'Pick at most one extra requirement';
  end if;

  if exists (
    select 1 from evolution_triggers
    where from_pokedex_id = p_from_pokedex_id and to_pokedex_id = p_to_pokedex_id
      and (campaign_id is null or campaign_id = p_campaign_id)
  ) then
    raise exception 'That evolution already exists';
  end if;

  insert into evolution_triggers (from_pokedex_id, to_pokedex_id, trigger_type, level_requirement, item_id, campaign_id,
                                  required_move_id, required_gender)
  values (p_from_pokedex_id, p_to_pokedex_id, p_trigger_type, p_level_requirement, p_item_id, p_campaign_id,
          p_required_move_id, p_required_gender)
  returning id into v_new_id;
  return v_new_id;
end;
$$;

create or replace function gm_remove_evolution(p_trigger_id int)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_campaign uuid;
begin
  select campaign_id into v_campaign from evolution_triggers where id = p_trigger_id;
  if v_campaign is null or not is_campaign_gm(v_campaign) then
    raise exception 'Evolution not found';
  end if;
  delete from evolution_triggers where id = p_trigger_id;
end;
$$;
