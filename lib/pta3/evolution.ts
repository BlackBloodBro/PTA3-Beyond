import type { createClient } from '@/lib/supabase/server'
import { computeLoyaltyTier } from '@/lib/pta3/pokemonLevel'
import { loadLoyaltyTiers } from '@/lib/pta3/loyaltySettings'

type SupabaseClient = Awaited<ReturnType<typeof createClient>>

export type EvolutionTriggerType = 'level' | 'loyalty' | 'item' | 'trade' | 'other'

export type EvolutionTarget = {
  toPokedexId: number
  toName: string
  toSpriteCode: string
  triggerType: EvolutionTriggerType
  levelRequirement: number | null
  itemId: number | null
  itemName: string | null
  // [[Feature - Let a GM set Evolutions for Homebrew Pokemon]]: at most one extra requirement on top of the method.
  requiredMoveId: number | null
  requiredMoveName: string | null
  requiredGender: 'male' | 'female' | 'genderless' | null
  // Whether this Pokemon meets the gender requirement (true when there is none). The Move requirement is checked
  // client-side against the live known-Moves list instead, since that changes without a page reload.
  requiredGenderMet: boolean
}

// [[Feature - Let a GM set Evolutions for Homebrew Pokemon]]: evolution edges and chain members can belong to a
// Campaign (a GM's Homebrew evolutions). A Pokemon only ever sees the global ones plus its own Campaign's -- RLS alone
// isn't enough, since a player in two Campaigns can read both Campaigns' rows.
function campaignScopeFilter(campaignId: string | null): string {
  return campaignId ? `campaign_id.is.null,campaign_id.eq.${campaignId}` : 'campaign_id.is.null'
}

// Every outgoing evolution edge from a species, regardless of whether a given Pokemon currently
// satisfies it -- the Pokemon page decides eligibility itself (it already has the Pokemon's computed
// level and loyalty in hand). 'other'-typed edges are included too -- they're real, GM-override-only
// paths (trade evolutions, day/night-gated branches, etc.), not just automatic ones.
export async function loadEvolutionTargets(
  supabase: SupabaseClient,
  fromPokedexId: number,
  { campaignId, gender }: { campaignId: string | null; gender: string | null },
): Promise<EvolutionTarget[]> {
  const { data } = await supabase
    .from('evolution_triggers')
    .select(
      'to_pokedex_id, trigger_type, level_requirement, item_id, required_move_id, required_gender, pokedex!evolution_triggers_to_pokedex_id_fkey(name, sprite_code), items(name), required_move:moves(name)',
    )
    .eq('from_pokedex_id', fromPokedexId)
    .or(campaignScopeFilter(campaignId))

  // Cast reflects the real runtime shape (pokedex/items come back as single objects, not the arrays
  // TS infers for these embeds) -- same reverse-embed quirk documented throughout this codebase.
  const rows = ((data ?? []) as unknown) as {
    to_pokedex_id: number
    trigger_type: string
    level_requirement: number | null
    item_id: number | null
    required_move_id: number | null
    required_gender: EvolutionTarget['requiredGender']
    pokedex: { name: string; sprite_code: string } | null
    items: { name: string } | null
    required_move: { name: string } | null
  }[]

  return rows.map((row) => ({
    toPokedexId: row.to_pokedex_id,
    toName: row.pokedex!.name,
    toSpriteCode: row.pokedex!.sprite_code,
    triggerType: row.trigger_type as EvolutionTarget['triggerType'],
    levelRequirement: row.level_requirement,
    itemId: row.item_id,
    itemName: row.items?.name ?? null,
    requiredMoveId: row.required_move_id,
    requiredMoveName: row.required_move?.name ?? null,
    requiredGender: row.required_gender,
    requiredGenderMet: row.required_gender === null || row.required_gender === gender,
  }))
}

export type ChainMember = { id: number; name: string; spriteCode: string }

// Every species in a Pokemon's evolution family, itself included: its global chain (pokedex.evolution_chain_id) plus
// whatever its own Campaign's Homebrew edges connect to it, in either direction. Homebrew edges are deliberately kept
// out of the shared chain column ([[Feature - Let a GM set Evolutions for Homebrew Pokemon]]) -- that column is visible to
// every Campaign, so a Homebrew link between two global species would turn them into one family for everybody.
export async function loadFamilyIds(supabase: SupabaseClient, pokedexId: number, campaignId: string | null): Promise<Set<number>> {
  const { data: campaignEdges } = campaignId
    ? await supabase.from('evolution_triggers').select('from_pokedex_id, to_pokedex_id').eq('campaign_id', campaignId)
    : { data: [] }

  const family = new Set([pokedexId])
  let frontier = [pokedexId]
  while (frontier.length > 0) {
    const found = new Set<number>()
    const { data: rows } = await supabase.from('pokedex').select('evolution_chain_id').in('id', frontier).not('evolution_chain_id', 'is', null)
    const chainIds = [...new Set((rows ?? []).map((r) => r.evolution_chain_id))]
    if (chainIds.length > 0) {
      const { data: members } = await supabase.from('pokedex').select('id').in('evolution_chain_id', chainIds).is('campaign_id', null)
      for (const m of members ?? []) found.add(m.id)
    }
    for (const edge of campaignEdges ?? []) {
      if (frontier.includes(edge.from_pokedex_id)) found.add(edge.to_pokedex_id)
      if (frontier.includes(edge.to_pokedex_id)) found.add(edge.from_pokedex_id)
    }
    frontier = [...found].filter((id) => !family.has(id))
    for (const id of frontier) family.add(id)
  }
  return family
}

// Every OTHER species in a Pokemon's evolution family (forward and backward) -- feeds the GM-override picker, which per
// Design can jump to any reachable stage in one action, including devolving. Empty when it has no relatives.
export async function loadEvolutionChainMembers(supabase: SupabaseClient, pokedexId: number, campaignId: string | null): Promise<ChainMember[]> {
  const family = await loadFamilyIds(supabase, pokedexId, campaignId)
  family.delete(pokedexId)
  if (family.size === 0) return []
  const { data } = await supabase.from('pokedex').select('id, name, sprite_code').in('id', [...family]).order('name')
  return (data ?? []).map((r) => ({ id: r.id, name: r.name, spriteCode: r.sprite_code }))
}

// Bulk level-eligibility check for list pages (PC, global Pokemon overview) -- same "load the whole
// small reference table once, compute in memory" shape as computePokemonLevelsBulk, avoiding an N+1
// query per row. A Pokemon is eligible if its level meets or exceeds the LOWEST level_requirement among
// its species' outgoing 'level' edges (equivalent to "meets at least one of its evolution options"). Each Pokemon only
// counts the global edges plus its own Campaign's; edges with an extra requirement (knows a Move / Gender) are left out
// of this quick badge -- the Pokemon page itself checks those.
export async function computeLevelEligibleEvolutionSet(
  supabase: SupabaseClient,
  pokemonList: { pokemonId: string; pokedexId: number; level: number; campaignId: string | null }[],
): Promise<Set<string>> {
  const { data: levelEdges } = await supabase
    .from('evolution_triggers')
    .select('from_pokedex_id, level_requirement, campaign_id')
    .eq('trigger_type', 'level')
    .is('required_move_id', null)
    .is('required_gender', null)

  const eligible = new Set<string>()
  for (const p of pokemonList) {
    const meets = (levelEdges ?? []).some(
      (edge) =>
        edge.from_pokedex_id === p.pokedexId &&
        (edge.campaign_id === null || edge.campaign_id === p.campaignId) &&
        edge.level_requirement !== null &&
        p.level >= edge.level_requirement,
    )
    if (meets) eligible.add(p.pokemonId)
  }
  return eligible
}

// The top loyalties tier (by sort_order) is this app's max tier -- the fixed threshold every
// 'loyalty' trigger requires, per Design (remapped from PokeAPI's min_happiness, no numeric Happiness
// stat exists in this app to check instead). Uses sort_order rather than a fragile name-'5' string
// match, per [[Add a Loyalty editor]] -- same fix already applied to sizes/weights.
export async function isMaxLoyalty(supabase: SupabaseClient, loyaltyPoints: number, campaignId?: string | null): Promise<boolean> {
  const rows = await loadLoyaltyTiers(supabase, campaignId)
  if (rows.length === 0) return false
  const maxSortOrder = Math.max(...rows.map((r) => r.sort_order))
  return computeLoyaltyTier(loyaltyPoints, rows)?.sort_order === maxSortOrder
}

export type EvolutionStoneBagItem = { trainersItemId: string; itemId: number; itemName: string; quantity: number }

// [[Feature - Add a Pokemon Breeding Check mechanic]]: a bred Egg carries the FIRST species in the
// chosen parent's evolution line, not that parent's own (possibly-evolved) species -- per the user
// (2026-09-04), correcting the base mechanic's original "the mother's own species" rule. The base form
// is whichever member of its global chain has no incoming global `evolution_triggers` edge (nothing evolves into it); a
// species with no chain at all is trivially its own base. If this Campaign's Homebrew evolutions put something before
// that base (a Homebrew baby form, or a global species a Homebrew one evolves from), the walk continues from there.
export async function resolveBaseSpeciesId(supabase: SupabaseClient, pokedexId: number, campaignId: string | null): Promise<number> {
  const visited = new Set<number>()
  let current = pokedexId
  while (!visited.has(current)) {
    visited.add(current)
    current = await resolveGlobalBaseSpeciesId(supabase, current)
    visited.add(current)
    if (!campaignId) return current
    const { data: incoming } = await supabase
      .from('evolution_triggers')
      .select('from_pokedex_id')
      .eq('campaign_id', campaignId)
      .eq('to_pokedex_id', current)
      .order('id')
    const previous = (incoming ?? []).find((e) => !visited.has(e.from_pokedex_id))
    if (!previous) return current
    current = previous.from_pokedex_id
  }
  return current
}

async function resolveGlobalBaseSpeciesId(supabase: SupabaseClient, pokedexId: number): Promise<number> {
  const { data: species } = await supabase.from('pokedex').select('evolution_chain_id').eq('id', pokedexId).maybeSingle()
  if (!species?.evolution_chain_id) return pokedexId

  const { data: members } = await supabase.from('pokedex').select('id').eq('evolution_chain_id', species.evolution_chain_id).is('campaign_id', null)
  const memberIds = (members ?? []).map((m) => m.id)
  if (memberIds.length === 0) return pokedexId

  const { data: incomingEdges } = await supabase.from('evolution_triggers').select('to_pokedex_id').in('to_pokedex_id', memberIds).is('campaign_id', null)
  const hasIncoming = new Set((incomingEdges ?? []).map((e) => e.to_pokedex_id))

  return memberIds.find((id) => !hasIncoming.has(id)) ?? pokedexId
}

// The item category holding evolution items. It is being renamed from "Evolution Stones" to "Evolution items" over two
// releases (the version live before a release keeps running for a while on the new schema): 1.5.0 accepts both names,
// the release after it renames the row, and then the old name can go.
export const EVOLUTION_ITEM_CATEGORY_NAMES = ['Evolution Stones', 'Evolution items'] as const

// This Trainer's Bag rows for any item in the evolution item category (see above; widened from plain stones by
// [[Feature - Let a GM set Evolutions for Homebrew Pokemon]], since a GM's own Homebrew items can be tagged into it
// too) -- lets the Pokemon page show "Evolve using {item}" only for items the Trainer actually has, and gives the client
// the real trainers_items row id evolvePokemon needs to consume one.
export async function loadEvolutionStoneBagItems(supabase: SupabaseClient, trainerId: string): Promise<EvolutionStoneBagItem[]> {
  const { data } = await supabase
    .from('trainers_items')
    .select('id, item_id, quantity, items!inner(name, items_item_categories!inner(item_categories!inner(name)))')
    .eq('trainer_id', trainerId)
    .in('items.items_item_categories.item_categories.name', [...EVOLUTION_ITEM_CATEGORY_NAMES])

  // Cast reflects the real runtime shape (items comes back as a single object, not the array TS
  // infers) -- same reverse-embed quirk documented throughout this codebase.
  const rows = ((data ?? []) as unknown) as { id: string; item_id: number; quantity: number; items: { name: string } | null }[]
  return rows.map((r) => ({ trainersItemId: r.id, itemId: r.item_id, itemName: r.items?.name ?? 'Evolution item', quantity: r.quantity }))
}

export type PassiveLossPreview = { passiveId: number; name: string }

// Passives currently learned that the target species doesn't offer -- per Design, these get deleted
// automatically on evolve, but the Trainer/GM must be warned by name first so they can pick a
// replacement if the new species offers one.
export async function previewPassiveLoss(supabase: SupabaseClient, pokemonId: string, toPokedexId: number): Promise<PassiveLossPreview[]> {
  const [{ data: learned }, { data: offered }] = await Promise.all([
    supabase.from('pokemon_passives').select('passive_id, passives(name)').eq('pokemon_id', pokemonId),
    supabase.from('pokedex_passives').select('passive_id').eq('pokedex_id', toPokedexId),
  ])

  // Cast reflects the real runtime shape (passives comes back as a single object, not the array TS
  // infers) -- same reverse-embed quirk documented throughout this codebase.
  const learnedRows = ((learned ?? []) as unknown) as { passive_id: number; passives: { name: string } | null }[]
  const offeredIds = new Set((offered ?? []).map((r) => r.passive_id))
  return learnedRows.filter((r) => !offeredIds.has(r.passive_id)).map((r) => ({ passiveId: r.passive_id, name: r.passives!.name }))
}

// Shifts a GM's custom Size/Weight override by the tier-delta between the old and new species'
// *defaults*, per Design. Returns null (no change) if there's no override set, or if Variable is
// involved anywhere in the calculation (skipped entirely, not guessed at). Clamps at the extreme tier
// if the shift would overrun it. Symmetric -- works the same whether delta is positive (evolving
// forward) or negative (GM devolving).
export async function shiftSizeOrWeightOverride(
  supabase: SupabaseClient,
  table: 'sizes' | 'weights',
  currentOverrideId: number | null,
  fromDefaultId: number | null,
  toDefaultId: number | null,
): Promise<number | null> {
  if (currentOverrideId === null) return null

  const { data: rows } = await supabase.from(table).select('id, sort_order')
  const sortOrderById = new Map((rows ?? []).map((r) => [r.id, r.sort_order]))

  const overrideOrder = sortOrderById.get(currentOverrideId)
  const fromOrder = fromDefaultId !== null ? sortOrderById.get(fromDefaultId) : undefined
  const toOrder = toDefaultId !== null ? sortOrderById.get(toDefaultId) : undefined

  // Variable (or any id with no sort_order) involved anywhere -- skip the shift, leave override as-is.
  if (overrideOrder == null || fromOrder == null || toOrder == null) return currentOverrideId

  const delta = toOrder - fromOrder
  if (delta === 0) return currentOverrideId

  const orders = [...sortOrderById.values()].filter((v): v is number => v !== null)
  const minOrder = Math.min(...orders)
  const maxOrder = Math.max(...orders)
  const shiftedOrder = Math.min(maxOrder, Math.max(minOrder, overrideOrder + delta))

  const shiftedId = [...sortOrderById.entries()].find(([, order]) => order === shiftedOrder)?.[0]
  return shiftedId ?? currentOverrideId
}
