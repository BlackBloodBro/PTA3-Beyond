'use client'

import { useState } from 'react'
import { addSpeciesEvolution, removeSpeciesEvolution, type NewSpeciesEvolution } from '../actions'

export type EvolutionEdge = {
  id: number
  fromPokedexId: number
  fromName: string
  toPokedexId: number
  toName: string
  triggerType: 'level' | 'loyalty' | 'item' | 'trade' | 'other'
  levelRequirement: number | null
  itemName: string | null
  requiredMoveName: string | null
  requiredGender: 'male' | 'female' | 'genderless' | null
}

type Option = { id: number; name: string }

const GENDER_LABEL = { male: 'Male', female: 'Female', genderless: 'Genderless' } as const

function describe(edge: Pick<EvolutionEdge, 'triggerType' | 'levelRequirement' | 'itemName' | 'requiredMoveName' | 'requiredGender'>): string {
  const method =
    edge.triggerType === 'level'
      ? `Level ${edge.levelRequirement}`
      : edge.triggerType === 'loyalty'
        ? 'Max Loyalty'
        : edge.triggerType === 'item'
          ? `Item: ${edge.itemName}`
          : edge.triggerType === 'trade'
            ? 'Trade'
            : 'Other'
  const requirement = edge.requiredMoveName ? ` · knows ${edge.requiredMoveName}` : edge.requiredGender ? ` · ${GENDER_LABEL[edge.requiredGender]} only` : ''
  return method + requirement
}

// [[Feature - Let a GM set Evolutions for Homebrew Pokemon]]: one more section of the Homebrew species editor, same
// add-one-at-a-time shape as its Moves / Passives sections. Lists both directions -- what this species evolves from
// (e.g. Eevee -> a Homebrew Eeveelution) and into -- since a Homebrew species can join a global species' family.
// A method (Level / Item / Loyalty / Trade) plus at most one extra requirement (knows a Move / Gender).
export function SpeciesEvolutionsEditor({
  campaignId,
  pokedexId,
  speciesName,
  speciesOptions,
  evolutionItems,
  moves,
  initialEdges,
}: {
  campaignId: string
  pokedexId: number
  speciesName: string
  speciesOptions: Option[]
  evolutionItems: Option[]
  moves: Option[]
  initialEdges: EvolutionEdge[]
}) {
  const [edges, setEdges] = useState(initialEdges)
  const [direction, setDirection] = useState<'into' | 'from'>('into')
  const [speciesSearch, setSpeciesSearch] = useState('')
  const [other, setOther] = useState<Option | null>(null)
  const [triggerType, setTriggerType] = useState<NewSpeciesEvolution['triggerType']>('level')
  const [level, setLevel] = useState('')
  const [itemId, setItemId] = useState('')
  const [requirement, setRequirement] = useState<'none' | 'move' | 'gender'>('none')
  const [moveSearch, setMoveSearch] = useState('')
  const [move, setMove] = useState<Option | null>(null)
  const [gender, setGender] = useState<'male' | 'female' | 'genderless'>('female')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const speciesNeedle = speciesSearch.trim().toLowerCase()
  const speciesMatches = speciesNeedle && !other ? speciesOptions.filter((s) => s.name.toLowerCase().includes(speciesNeedle)).slice(0, 8) : []
  const moveNeedle = moveSearch.trim().toLowerCase()
  const moveMatches = moveNeedle && !move ? moves.filter((m) => m.name.toLowerCase().includes(moveNeedle)).slice(0, 8) : []

  const evolvesFrom = edges.filter((e) => e.toPokedexId === pokedexId)
  const evolvesInto = edges.filter((e) => e.fromPokedexId === pokedexId)

  async function handleAdd() {
    setError(null)
    if (!other) return setError('Pick the other species first.')
    const levelNumber = Number(level)
    if (triggerType === 'level' && (!level.trim() || !Number.isInteger(levelNumber) || levelNumber < 1)) return setError('Enter a level of 1 or more.')
    if (triggerType === 'item' && !itemId) return setError('Pick an evolution item.')
    if (requirement === 'move' && !move) return setError('Pick the Move it has to know.')

    const evolution: NewSpeciesEvolution = {
      fromPokedexId: direction === 'into' ? pokedexId : other.id,
      toPokedexId: direction === 'into' ? other.id : pokedexId,
      triggerType,
      levelRequirement: triggerType === 'level' ? levelNumber : null,
      itemId: triggerType === 'item' ? Number(itemId) : null,
      requiredMoveId: requirement === 'move' && move ? move.id : null,
      requiredGender: requirement === 'gender' ? gender : null,
    }
    setBusy(true)
    const result = await addSpeciesEvolution(campaignId, evolution)
    setBusy(false)
    if ('error' in result) return setError(result.error)

    setEdges((prev) => [
      ...prev,
      {
        id: result.id,
        fromPokedexId: evolution.fromPokedexId,
        fromName: direction === 'into' ? speciesName : other.name,
        toPokedexId: evolution.toPokedexId,
        toName: direction === 'into' ? other.name : speciesName,
        triggerType,
        levelRequirement: evolution.levelRequirement,
        itemName: evolutionItems.find((i) => i.id === evolution.itemId)?.name ?? null,
        requiredMoveName: requirement === 'move' ? (move?.name ?? null) : null,
        requiredGender: evolution.requiredGender,
      },
    ])
    setOther(null)
    setSpeciesSearch('')
    setLevel('')
    setRequirement('none')
    setMove(null)
    setMoveSearch('')
  }

  async function handleRemove(edgeId: number) {
    setError(null)
    setBusy(true)
    const result = await removeSpeciesEvolution(edgeId)
    setBusy(false)
    if ('error' in result) return setError(result.error)
    setEdges((prev) => prev.filter((e) => e.id !== edgeId))
  }

  function renderEdgeList(title: string, list: EvolutionEdge[], show: 'from' | 'to') {
    return (
      <div className="flex flex-col gap-1">
        <h3 className="text-xs font-semibold uppercase text-muted">{title}</h3>
        {list.length === 0 ? (
          <p className="text-muted">None.</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {list.map((e) => (
              <li key={e.id} className="flex items-center justify-between gap-2 rounded border p-2">
                <span>
                  {show === 'from' ? e.fromName : e.toName} <span className="text-xs text-muted">({describe(e)})</span>
                </span>
                <button type="button" disabled={busy} onClick={() => handleRemove(e.id)} className="shrink-0 rounded border px-2 py-1 text-xs disabled:opacity-30">
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  return (
    <section className="flex w-full max-w-sm flex-col gap-3 rounded border border-accent bg-accent/10 p-4 text-sm">
      <h2 className="font-semibold">Evolutions ({edges.length})</h2>
      {error && <p className="text-danger">{error}</p>}

      {renderEdgeList('Evolves from', evolvesFrom, 'from')}
      {renderEdgeList('Evolves into', evolvesInto, 'to')}

      <div className="flex flex-col gap-2 border-t pt-3">
        <h3 className="text-xs font-semibold uppercase text-muted">Add an evolution</h3>
        <select value={direction} onChange={(e) => setDirection(e.target.value as 'into' | 'from')} className="bg-surface-subtle rounded border px-2 py-1">
          <option value="into">{speciesName} evolves into…</option>
          <option value="from">{speciesName} evolves from…</option>
        </select>

        {other ? (
          <div className="flex items-center justify-between gap-2 rounded border p-2">
            <span>{other.name}</span>
            <button type="button" onClick={() => setOther(null)} className="rounded border px-2 py-1 text-xs">
              Change
            </button>
          </div>
        ) : (
          <>
            <input
              type="text"
              value={speciesSearch}
              onChange={(e) => setSpeciesSearch(e.target.value)}
              placeholder="Search species (global or this Campaign's)…"
              className="bg-surface-subtle rounded border px-2 py-1"
            />
            {speciesNeedle && (
              <ul className="flex flex-col gap-1">
                {speciesMatches.length === 0 ? (
                  <li className="text-muted">No matches.</li>
                ) : (
                  speciesMatches.map((s) => (
                    <li key={s.id}>
                      <button type="button" onClick={() => setOther(s)} className="w-full rounded border px-2 py-1 text-left">
                        {s.name}
                      </button>
                    </li>
                  ))
                )}
              </ul>
            )}
          </>
        )}

        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">Method</span>
          <select value={triggerType} onChange={(e) => setTriggerType(e.target.value as NewSpeciesEvolution['triggerType'])} className="bg-surface-subtle rounded border px-2 py-1">
            <option value="level">Level</option>
            <option value="item">Item</option>
            <option value="loyalty">Max Loyalty</option>
            <option value="trade">Trade</option>
          </select>
        </label>
        {triggerType === 'level' && (
          <input type="number" min={1} value={level} onChange={(e) => setLevel(e.target.value)} placeholder="Level" className="bg-surface-subtle w-24 rounded border px-2 py-1" />
        )}
        {triggerType === 'item' &&
          (evolutionItems.length === 0 ? (
            <p className="text-xs text-muted">No items are in the Evolution items category yet.</p>
          ) : (
            <select value={itemId} onChange={(e) => setItemId(e.target.value)} className="bg-surface-subtle rounded border px-2 py-1">
              <option value="">Pick an evolution item…</option>
              {evolutionItems.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </select>
          ))}
        {triggerType === 'trade' && <p className="text-xs text-muted">Trade evolutions have no automatic trigger: the GM evolves the Pokémon from its page.</p>}

        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted">Extra requirement</span>
          <select value={requirement} onChange={(e) => setRequirement(e.target.value as 'none' | 'move' | 'gender')} className="bg-surface-subtle rounded border px-2 py-1">
            <option value="none">None</option>
            <option value="move">Knows a Move</option>
            <option value="gender">Gender</option>
          </select>
        </label>
        {requirement === 'move' &&
          (move ? (
            <div className="flex items-center justify-between gap-2 rounded border p-2">
              <span>Knows {move.name}</span>
              <button type="button" onClick={() => setMove(null)} className="rounded border px-2 py-1 text-xs">
                Change
              </button>
            </div>
          ) : (
            <>
              <input type="text" value={moveSearch} onChange={(e) => setMoveSearch(e.target.value)} placeholder="Search the Move catalog…" className="bg-surface-subtle rounded border px-2 py-1" />
              {moveNeedle && (
                <ul className="flex flex-col gap-1">
                  {moveMatches.length === 0 ? (
                    <li className="text-muted">No matches.</li>
                  ) : (
                    moveMatches.map((m) => (
                      <li key={m.id}>
                        <button type="button" onClick={() => setMove(m)} className="w-full rounded border px-2 py-1 text-left">
                          {m.name}
                        </button>
                      </li>
                    ))
                  )}
                </ul>
              )}
            </>
          ))}
        {requirement === 'gender' && (
          <select value={gender} onChange={(e) => setGender(e.target.value as 'male' | 'female' | 'genderless')} className="bg-surface-subtle rounded border px-2 py-1">
            <option value="female">Female</option>
            <option value="male">Male</option>
            <option value="genderless">Genderless</option>
          </select>
        )}

        <button type="button" disabled={busy} onClick={handleAdd} className="rounded border border-accent px-3 py-1 disabled:opacity-30">
          Add evolution
        </button>
      </div>
    </section>
  )
}
