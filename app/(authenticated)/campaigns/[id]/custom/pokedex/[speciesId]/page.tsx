import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { ConfirmButton } from '@/components/ConfirmButton'
import { updateCustomSpecies, deleteCustomSpecies } from '../actions'
import { SpeciesStatBlockFields } from '../SpeciesStatBlockFields'
import { SpeciesRelationsEditor } from './SpeciesRelationsEditor'
import { SpeciesEvolutionsEditor, type EvolutionEdge } from './SpeciesEvolutionsEditor'
import { fetchAllPages } from '@/lib/supabase/fetchAllPages'
import { EVOLUTION_ITEM_CATEGORY_NAMES } from '@/lib/pta3/evolution'

export default async function EditCustomSpeciesPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; speciesId: string }>
  searchParams: Promise<{ error?: string; saved?: string }>
}) {
  const { id, speciesId: speciesIdRaw } = await params
  const { error, saved } = await searchParams
  const speciesId = Number(speciesIdRaw)
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    redirect('/login')
  }

  const { data: campaign } = await supabase.from('campaigns').select('id, name, gm_user_id').eq('id', id).single()

  if (!campaign || campaign.gm_user_id !== user.id) {
    redirect(`/campaigns/${id}`)
  }

  const { data: speciesRaw } = await supabase
    .from('pokedex')
    .select(
      'id, name, type_1_id, type_2_id, size_id, weight_id, growth_rate_id, base_hp, base_atk, base_def, base_sp_atk, base_sp_def, base_speed, catch_rate, egg_hatch_rate, description, sprite_code',
    )
    .eq('id', speciesId)
    .eq('campaign_id', id)
    .maybeSingle()

  if (!speciesRaw) {
    redirect(`/campaigns/${id}/custom/pokedex`)
  }

  const [
    { data: types },
    { data: sizes },
    { data: weights },
    { data: growthRates },
    { data: habitats },
    { data: proficiencies },
    { data: diets },
    { data: eggGroups },
    { data: habitatRows },
    { data: proficiencyRows },
    { data: dietRows },
    { data: eggGroupRows },
    { data: allMoves },
    { data: allPassives },
    { data: moveRows },
    { data: passiveRows },
  ] = await Promise.all([
    supabase.from('types').select('id, name').neq('name', 'Special/Variable').order('name'),
    supabase.from('sizes').select('id, name').order('name'),
    supabase.from('weights').select('id, name').order('name'),
    supabase.from('growth_rates').select('id, name').order('name'),
    supabase.from('habitats').select('id, name').order('name'),
    supabase.from('proficiencies').select('id, name').order('name'),
    supabase.from('diets').select('id, name').order('name'),
    supabase.from('egg_groups').select('id, name').order('name'),
    supabase.from('pokedex_habitats').select('habitat_id').eq('pokedex_id', speciesId),
    supabase.from('pokedex_proficiencies').select('proficiency_id').eq('pokedex_id', speciesId),
    supabase.from('pokedex_diets').select('diet_id').eq('pokedex_id', speciesId),
    supabase.from('pokedex_egg_groups').select('egg_group_id').eq('pokedex_id', speciesId),
    supabase.from('moves').select('id, name, range, damage_stat, types(name)').order('name'),
    supabase.from('passives').select('id, name, passive_type, category').order('name'),
    supabase.from('pokedex_moves').select('level_learned, learnable_without_exp, move:moves(id, name, range, damage_stat, types(name))').eq('pokedex_id', speciesId),
    supabase.from('pokedex_passives').select('level_learned, passive:passives(id, name, passive_type, category)').eq('pokedex_id', speciesId),
  ])

  const species = speciesRaw

  // [[Feature - Let a GM set Evolutions for Homebrew Pokemon]]: this species' evolution edges (only this Campaign's --
  // a global edge never involves a Homebrew species), the species it can evolve from / into (global or this
  // Campaign's own; the Pokedex is over 1000 rows, hence the paging), and the items in the evolution item category.
  const campaignScope = `campaign_id.is.null,campaign_id.eq.${id}`
  const [{ data: edgeRows }, { data: speciesOptionRows }, { data: evolutionItemRows }] = await Promise.all([
    supabase
      .from('evolution_triggers')
      .select(
        'id, from_pokedex_id, to_pokedex_id, trigger_type, level_requirement, required_gender, from:pokedex!evolution_triggers_from_pokedex_id_fkey(name), to:pokedex!evolution_triggers_to_pokedex_id_fkey(name), items(name), required_move:moves(name)',
      )
      .eq('campaign_id', id)
      .or(`from_pokedex_id.eq.${speciesId},to_pokedex_id.eq.${speciesId}`)
      .order('id'),
    fetchAllPages((from, to) => supabase.from('pokedex').select('id, name').or(campaignScope).neq('id', speciesId).order('name').order('id').range(from, to)),
    supabase
      .from('items')
      .select('id, name, items_item_categories!inner(item_categories!inner(name, campaign_id))')
      .or(campaignScope)
      .in('items_item_categories.item_categories.name', [...EVOLUTION_ITEM_CATEGORY_NAMES])
      .is('items_item_categories.item_categories.campaign_id', null)
      .order('name'),
  ])
  // Cast reflects the real runtime shape (the embeds come back as single objects, not the arrays TS infers).
  const evolutionEdges: EvolutionEdge[] = (
    (edgeRows ?? []) as unknown as {
      id: number
      from_pokedex_id: number
      to_pokedex_id: number
      trigger_type: EvolutionEdge['triggerType']
      level_requirement: number | null
      required_gender: EvolutionEdge['requiredGender']
      from: { name: string } | null
      to: { name: string } | null
      items: { name: string } | null
      required_move: { name: string } | null
    }[]
  ).map((e) => ({
    id: e.id,
    fromPokedexId: e.from_pokedex_id,
    fromName: e.from?.name ?? '?',
    toPokedexId: e.to_pokedex_id,
    toName: e.to?.name ?? '?',
    triggerType: e.trigger_type,
    levelRequirement: e.level_requirement,
    itemName: e.items?.name ?? null,
    requiredMoveName: e.required_move?.name ?? null,
    requiredGender: e.required_gender,
  }))

  return (
    <main className="flex min-h-screen flex-col items-center gap-6 p-24">
      <div className="w-full max-w-sm">
        <Link href={`/campaigns/${id}/custom/pokedex`} className="text-sm underline">
          ← Custom Pokédex
        </Link>
      </div>

      <div className="flex w-full max-w-sm items-center justify-between">
        <h1 className="text-2xl font-bold">{species.name}</h1>
        <div className="flex items-center gap-2">
          <Link href={`/campaigns/${id}/custom/pokedex/new?templateId=${speciesId}`} className="rounded border px-3 py-2 text-sm">
            Duplicate
          </Link>
          <form action={deleteCustomSpecies.bind(null, id, speciesId)}>
            <ConfirmButton
              confirmMessage={`Permanently delete "${species.name}"? Any Pokémon already using it will keep working, but this can't be used to create new ones anymore. This cannot be undone.`}
              className="rounded border border-danger px-3 py-2 text-sm text-danger"
            >
              Delete
            </ConfirmButton>
          </form>
        </div>
      </div>

      {error && <p className="w-full max-w-sm text-danger">{error}</p>}
      {saved && <p className="w-full max-w-sm text-success">Saved.</p>}

      {/* [[Feature - GM Custom - Pokemon]]: Save sits at the true bottom of the page, after the
          Moves/Passives editor too, matching this codebase's own convention (CampaignInfoSection,
          SellPricePercentSection, PokemonInteractive's EV editor -- Save always follows every field,
          never precedes them). The button lives outside this <form>'s own DOM subtree (after
          SpeciesRelationsEditor below), so it's tied back to the form by id via the `form` attribute
          instead of literal nesting. */}
      <form id="species-edit-form" action={updateCustomSpecies.bind(null, id, speciesId)} className="flex w-full max-w-sm flex-col gap-3">
        <SpeciesStatBlockFields
          types={types ?? []}
          sizes={sizes ?? []}
          weights={weights ?? []}
          growthRates={growthRates ?? []}
          habitats={habitats ?? []}
          proficiencies={proficiencies ?? []}
          diets={diets ?? []}
          eggGroups={eggGroups ?? []}
          initial={{
            ...species,
            habitatIds: (habitatRows ?? []).map((r) => r.habitat_id),
            proficiencyIds: (proficiencyRows ?? []).map((r) => r.proficiency_id),
            dietIds: (dietRows ?? []).map((r) => r.diet_id),
            eggGroupIds: (eggGroupRows ?? []).map((r) => r.egg_group_id),
          }}
        />
      </form>

      <SpeciesRelationsEditor
        campaignId={id}
        pokedexId={speciesId}
        allMoves={(allMoves ?? []) as unknown as { id: number; name: string; range: string; damage_stat: string; types: { name: string } | null }[]}
        allPassives={(allPassives ?? []) as unknown as { id: number; name: string; passive_type: string; category: string | null }[]}
        initialMoves={
          (moveRows ?? []) as unknown as {
            level_learned: number | null
            learnable_without_exp: boolean
            move: { id: number; name: string; range: string; damage_stat: string; types: { name: string } | null }
          }[]
        }
        initialPassives={
          (passiveRows ?? []) as unknown as { level_learned: number | null; passive: { id: number; name: string; passive_type: string; category: string | null } }[]
        }
      />

      {/* Saves itself per change, like the Moves / Passives above -- not part of the form the Save button submits. */}
      <SpeciesEvolutionsEditor
        campaignId={id}
        pokedexId={speciesId}
        speciesName={species.name}
        speciesOptions={speciesOptionRows}
        evolutionItems={(evolutionItemRows ?? []).map((i) => ({ id: i.id, name: i.name }))}
        moves={(allMoves ?? []).map((m) => ({ id: m.id, name: m.name }))}
        initialEdges={evolutionEdges}
      />

      <button type="submit" form="species-edit-form" className="w-full max-w-sm rounded bg-accent px-4 py-2 text-accent-foreground">
        Save changes
      </button>
    </main>
  )
}
