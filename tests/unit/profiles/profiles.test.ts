import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasSizeName, sizeCandidates, snakeKey, variantsToward } from '@main/core/checks/balance'
import { createCheckEstimates } from '@main/core/checks/datapackage'
import type { MeasureInput, MeasureLane, MeasurePriority } from '@main/core/checks/measure'
import type { Logger } from '@main/core/logger'
import {
  aim,
  createProfiles,
  heuristicProfiles,
  KEPT_VERSION,
  type Profiles,
  type ProfilesDeps,
} from '@main/core/profiles/profiles'
import type { TaskHandle } from '@main/core/tasks'
import { loadedWorldVersion } from '@main/core/worlds/world-version'
import { loadYaml11 } from '@main/core/yaml/load'
import { parseTemplate } from '@main/core/yaml/template-parser'
import { validatePlayerDocs, type ValidationContext } from '@main/core/yaml/validate'
import registerCheckHandlers from '@main/ipc/checks'
import registerProfileHandlers from '@main/ipc/profiles'
import { createIpcRegistry } from '@main/ipc/registry'
import { createProfilesService } from '@main/services/profiles.service'
import type { ServiceContainer } from '@main/services/registry'
import { AppError } from '@shared/errors'
import { PROFILE_IDS as ALL_PROFILE_IDS } from '@shared/profiles'
import type {
  GameProfile,
  GameProfiles,
  GameSchema,
  OptionSchema,
  PlayerMeasure,
  ProfileId,
  TaskDone,
  WorldInfo,
} from '@shared/types'
import { createTestContext, type TestCore } from '../../helpers/core'

const TEMPLATES = fileURLToPath(new URL('../../fixtures/templates/', import.meta.url))
const schemaOf = (game: string): GameSchema =>
  parseTemplate(readFileSync(join(TEMPLATES, `${game}.yaml`), 'utf8'))

const HK = 'Hollow Knight'
const ASH = 'A Short Hike'
const OOT = 'Ocarina of Time'
const SDV = 'Stardew Valley'
const WITNESS = 'The Witness'
const GAMES = [HK, ASH, OOT, SDV, WITNESS]
const PROFILE_IDS: ProfileId[] = ['discovery', 'standard', 'complete']

/** The common options of Hollow Knight, which no profile touches (death link is off by default). */
const HK_COMMON = [
  'progression_balancing',
  'accessibility',
  'DeathLink',
  'local_items',
  'non_local_items',
  'start_inventory',
  'start_hints',
  'start_location_hints',
  'exclude_locations',
  'priority_locations',
  'item_links',
  'plando_items',
]

const optionsOf = (schema: GameSchema): OptionSchema[] => schema.groups.flatMap((group) => group.options)

function profileOf(profiles: GameProfiles, id: ProfileId): GameProfile {
  const profile = profiles.profiles.find((p) => p.id === id)
  if (!profile) throw new Error(`no ${id} profile`)
  return profile
}

/** Option → the value a profile gives it. */
const changesOf = (profiles: GameProfiles, id: ProfileId): Record<string, unknown> =>
  Object.fromEntries(profileOf(profiles, id).changes.map((change) => [change.key, change.to]))

/** `schema` with the default of `key` replaced. */
function withDefault(schema: GameSchema, key: string, value: unknown): GameSchema {
  return {
    ...schema,
    groups: schema.groups.map((group) => ({
      ...group,
      options: group.options.map((option) => (option.key === key ? { ...option, default: value } : option)),
    })),
  }
}

/** `schema` with only the options of `keys`. */
function onlyOptions(schema: GameSchema, keys: string[]): GameSchema {
  return {
    ...schema,
    groups: schema.groups.map((group) => ({
      ...group,
      options: group.options.filter((option) => keys.includes(option.key)),
    })),
  }
}

/** The section of the game of one player YAML, as Archipelago reads it. */
function sectionOf(yamlText: string, game: string): Record<string, unknown> {
  const doc = loadYaml11(yamlText).docs[0] as Record<string, unknown>
  return doc[game] as Record<string, unknown>
}

type Effect = [key: string, value: unknown, delta: number]

/** A fake measurer: `base` checks, plus `delta` for each option the document sets to `value`. */
function fakeMeasurer(base: number, effects: Effect[] = []) {
  const calls: MeasureInput[] = []
  return {
    calls,
    measureDoc: (input: MeasureInput): Promise<PlayerMeasure> => {
      calls.push(input)
      const section = sectionOf(input.yamlText, input.game)
      const checks = effects.reduce(
        (count, [key, value, delta]) => (section[key] === value ? count + delta : count),
        base,
      )
      return Promise.resolve({ checks, range: null, error: null })
    },
  }
}

/** The priority a measure waits with now (the measurer's default: foreground). */
const priorityOf = (priority: MeasurePriority | MeasureLane | undefined): MeasurePriority =>
  priority === undefined ? 'foreground' : typeof priority === 'string' ? priority : priority.priority()

function taskHandle(): { handle: TaskHandle; stages: string[] } {
  const stages: string[] = []
  return {
    stages,
    handle: {
      id: 't',
      signal: new AbortController().signal,
      progress: (stage) => void stages.push(stage),
      log: () => undefined,
    },
  }
}

let root: string
let core: TestCore
let schemas: Map<string, GameSchema>
let version: string | null

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'goat profiles é-'))
  core = createTestContext(root)
  schemas = new Map(GAMES.map((game) => [game, schemaOf(game)]))
  version = '1.0.0'
})

afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

function schema(game: string): GameSchema {
  const found = schemas.get(game)
  if (!found) throw new Error(`no schema ${game}`)
  return found
}

function profilesWith(measurer: ProfilesDeps['measurer']): Profiles {
  return createProfiles(core.ctx, {
    templates: {
      getSchema: (game) => {
        const found = schemas.get(game)
        return found ? Promise.resolve(found) : Promise.reject(new AppError('NOT_FOUND', { game }))
      },
    },
    measurer,
    worldVersion: () => Promise.resolve(version),
  })
}

describe('heuristic profiles', () => {
  it('Standard is the defaults with death_link off', async () => {
    // Death link is off by default: Standard changes nothing.
    const oot = heuristicProfiles(schema(OOT))
    expect(oot.measured).toBe(false)
    expect(profileOf(oot, 'standard')).toEqual({ id: 'standard', changes: [], checks: null, range: null })

    // On by default, it is turned off in all three profiles, however the world spells it.
    const linkOn = withDefault(schema(OOT), 'death_link', true)
    const linked = heuristicProfiles(linkOn)
    expect(profileOf(linked, 'standard').changes).toEqual([{ key: 'death_link', from: true, to: false }])
    for (const id of PROFILE_IDS) {
      expect(profileOf(linked, id).changes, id).toContainEqual({ key: 'death_link', from: true, to: false })
    }
    expect(
      profileOf(heuristicProfiles(withDefault(schema(HK), 'DeathLink', true)), 'standard').changes,
    ).toEqual([{ key: 'DeathLink', from: true, to: false }])

    // Its YAML holds every option at its default, death link off.
    schemas.set(OOT, linkOn)
    const section = sectionOf(await profilesWith(fakeMeasurer(100)).yamlFor(OOT, 'standard', 'Link'), OOT)
    for (const option of optionsOf(linkOn)) {
      expect(section[option.key], option.key).toEqual(option.key === 'death_link' ? false : option.default)
    }
  })

  it('Découverte on Hollow Knight turns size options toward fewer checks and keeps common options', () => {
    const hk = schema(HK)
    const profiles = heuristicProfiles(hk)
    const discovery = profileOf(profiles, 'discovery')
    expect(discovery.checks).toBeNull()
    expect(changesOf(profiles, 'discovery')).toMatchObject({
      RandomizeSkills: false,
      RandomizeCharms: false,
      RandomizeMaskShards: false,
      RandomizeStags: false,
      CostSanityGeoWeight: 0,
    })
    // Each change is one step toward fewer checks, from its default, of an option whose name tells
    // the size.
    const size = new Map(sizeCandidates(hk).map((option) => [option.key, option]))
    for (const change of discovery.changes) {
      const option = size.get(change.key)
      if (!option) throw new Error(`${change.key} is not a size option`)
      expect(hasSizeName(change.key), change.key).toBe(true)
      expect(change.from, change.key).toEqual(option.default)
      expect([change.to], change.key).toEqual(variantsToward(option, option.default, 'fewer'))
    }
    // The numeric ranges that do not say what they count stay: the grubs to hunt, prices, slots.
    for (const key of ['GrubHuntGoal', 'MaximumGeoPrice', 'SlyShopSlots']) {
      expect(changesOf(profiles, 'discovery'), key).not.toHaveProperty(key)
    }
    // What is off already stays so, and no common option moves.
    expect(changesOf(profiles, 'discovery')).not.toHaveProperty('RandomizeGrubs')
    for (const key of HK_COMMON) expect(changesOf(profiles, 'discovery'), key).not.toHaveProperty(key)
  })

  it('Découverte picks the easiest recognised difficulty choice and zeroes traps', () => {
    // Stardew Valley: its trap difficulty is a difficulty whose easiest known choice is `easy`.
    expect(profileOf(heuristicProfiles(schema(SDV)), 'discovery').changes).toContainEqual({
      key: 'trap_difficulty',
      from: 'medium',
      to: 'easy',
    })
    // Ocarina of Time: the ice traps go off; its logic rules have no choice known to be easy.
    const oot = changesOf(heuristicProfiles(schema(OOT)), 'discovery')
    expect(oot.junk_ice_traps).toBe('off')
    expect(oot).not.toHaveProperty('logic_rules')
    // The Witness: a trap percentage goes to 0.
    expect(changesOf(heuristicProfiles(schema(WITNESS)), 'discovery').trap_percentage).toBe(0)
  })

  it('Complet turns size options toward more checks and keeps the default difficulty', () => {
    const hk = schema(HK)
    const profiles = heuristicProfiles(hk)
    expect(changesOf(profiles, 'complete')).toMatchObject({
      RandomizeGrubs: true,
      RandomizeMaps: true,
      Goal: 'hollowknight',
      CostSanity: 'on',
    })
    const size = new Map(sizeCandidates(hk).map((option) => [option.key, option]))
    for (const change of profileOf(profiles, 'complete').changes) {
      const option = size.get(change.key)
      if (!option) throw new Error(`${change.key} is not a size option`)
      expect(hasSizeName(change.key), change.key).toBe(true)
      expect([change.to], change.key).toEqual(variantsToward(option, option.default, 'more'))
    }
    // No price goes up, no starting geo is given.
    for (const key of ['MinimumGrubPrice', 'MaximumGeoPrice', 'StartingGeo']) {
      expect(changesOf(profiles, 'complete'), key).not.toHaveProperty(key)
    }
    // Difficulty and traps stay at their defaults.
    expect(changesOf(heuristicProfiles(schema(SDV)), 'complete')).not.toHaveProperty('trap_difficulty')
    const oot = changesOf(heuristicProfiles(schema(OOT)), 'complete')
    expect(oot).not.toHaveProperty('logic_rules')
    expect(oot).not.toHaveProperty('junk_ice_traps')
    expect(changesOf(heuristicProfiles(schema(WITNESS)), 'complete')).not.toHaveProperty('trap_percentage')
  })

  it('leaves the caps, multipliers and prices of Timespinner and Stardew Valley as they are', () => {
    const untouched: Record<string, string[]> = {
      Timespinner: [
        'hp_cap',
        'aura_cap',
        'level_cap',
        'extra_earrings_xp',
        'shop_multiplier',
        'fixed_drop_rate',
      ],
      [SDV]: [
        'starting_money',
        'profit_margin',
        'experience_multiplier',
        'friendship_multiplier',
        'movement_buff_number',
        'multiple_day_sleep_cost',
        'joja_start_price',
        'joja_end_price',
        'joja_purchases_for_membership',
      ],
    }
    for (const [game, keys] of Object.entries(untouched)) {
      const profiles = heuristicProfiles(game === SDV ? schema(SDV) : schemaOf(game))
      for (const id of ['discovery', 'complete'] as const) {
        for (const key of keys)
          expect(changesOf(profiles, id), `${game} ${id} ${key}`).not.toHaveProperty(key)
      }
    }
    // Their options named after the size are turned still.
    expect(changesOf(heuristicProfiles(schemaOf('Timespinner')), 'complete')).toMatchObject({
      lore_checks: true,
    })
    expect(changesOf(heuristicProfiles(schema(SDV)), 'discovery')).toMatchObject({ quest_locations: 0 })
  })

  it('a profile equal to Standard is left out', async () => {
    // Every size option of this game is at its most already: Complet would be Standard.
    // Unmeasured, Éclair stays besides Découverte, whose size it shares until measures tell them apart.
    const most = onlyOptions(schema(HK), ['progression_balancing', 'accessibility', 'RandomizeDreamers'])
    const heuristic = heuristicProfiles(most)
    expect(heuristic.profiles.map((profile) => profile.id)).toEqual(['flash', 'discovery', 'standard'])
    expect(heuristic.equals).toMatchObject({ long: 'standard', complete: 'standard', quick: 'discovery' })

    // Measured: nothing raises the checks of A Short Hike, so Complet goes.
    const refined = await profilesWith(fakeMeasurer(100, [['goal', 'races', -45]])).refine(
      ASH,
      taskHandle().handle,
    )
    expect(refined.profiles.map((profile) => profile.id)).toEqual(['discovery', 'standard'])
    expect(profileOf(refined, 'discovery')).toMatchObject({
      changes: [{ key: 'goal', from: 'help_everyone', to: 'races' }],
      checks: 55,
    })
    // Éclair cannot go under Découverte: it is Découverte. Every other one is Standard.
    expect(refined.equals).toEqual({
      flash: 'discovery',
      quick: 'discovery',
      long: 'standard',
      complete: 'standard',
      marathon: 'standard',
      easy: 'standard',
      hard: 'standard',
      zen: 'standard',
      chaos: 'standard',
      deathlink: 'standard',
    })
  })
})

describe('refined profiles', () => {
  it('refine keeps only changes whose measured effect goes the right way and aims at 50–60 % of Standard for Découverte', async () => {
    const measurer = fakeMeasurer(100, [
      // Alone it would leave 40 %: passed over.
      ['golden_feathers', 0, -60],
      ['goal', 'races', -30],
      ['sticks', 1, -7],
      ['toy_shovels', 1, -4],
      // Not needed once at 59 %.
      ['silver_feathers', 0, -2],
      // No effect, or the wrong way.
      ['buckets', 0, 0],
      ['cost_multiplier', 25, 5],
      ['goal', 'fishmonger', 10],
      ['silver_feathers', 20, 18],
      ['cost_multiplier', 200, -5],
    ])
    const changed = vi.fn()
    core.ctx.bus.on('checks:changed', changed)
    const { handle, stages } = taskHandle()

    expect(await profilesWith(measurer).refine(ASH, handle)).toEqual({
      game: ASH,
      measured: true,
      profiles: [
        {
          // 100 - 60 - 7 - 4: in 20–30 %.
          id: 'flash',
          changes: [
            { key: 'golden_feathers', from: 20, to: 0 },
            { key: 'sticks', from: 8, to: 1 },
            { key: 'toy_shovels', from: 5, to: 1 },
          ],
          checks: 29,
          range: null,
        },
        {
          id: 'discovery',
          changes: [
            { key: 'goal', from: 'help_everyone', to: 'races' },
            { key: 'sticks', from: 8, to: 1 },
            { key: 'toy_shovels', from: 5, to: 1 },
          ],
          checks: 59,
          range: null,
        },
        { id: 'standard', changes: [], checks: 100, range: null },
        {
          id: 'complete',
          changes: [
            { key: 'goal', from: 'help_everyone', to: 'fishmonger' },
            { key: 'silver_feathers', from: 2, to: 20 },
          ],
          checks: 128,
          range: null,
        },
      ],
      // Long cannot reach 140 %: it is Complet, everything there is.
      equals: expect.objectContaining({
        long: 'complete',
        quick: 'discovery',
        marathon: 'complete',
      }) as unknown,
    })
    // Standard, the ten single changes of its seven size options, then the three profiles: each
    // player alone, outside any session, within the caller's task.
    expect(measurer.calls).toHaveLength(14)
    for (const call of measurer.calls) {
      expect(call).toMatchObject({ sessionId: null, game: ASH, task: handle, priority: 'background' })
    }
    // Its numeric ranges entered the profiles only once measured: the heuristic ones leave them.
    const heuristic = heuristicProfiles(schema(ASH))
    expect(changesOf(heuristic, 'discovery')).toEqual({ goal: 'races' })
    expect(changesOf(heuristic, 'complete')).toEqual({ goal: 'fishmonger' })
    expect(stages[0]).toBe('prepare')
    expect(stages).toContain('generate')
    expect(stages.at(-1)).toBe('done')
    // The cards' counts changed.
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('measures Standard, the first twelve size options and the profiles that differ from it', async () => {
    const hk = schema(HK)
    const measurer = fakeMeasurer(200)
    const refined = await profilesWith(measurer).refine(HK, taskHandle().handle)

    // Nothing moves the count: every size profile is Standard; Death Link alone differs, with
    // Standard's count (death link changes no location): nothing more to measure.
    expect(refined).toMatchObject({
      game: HK,
      measured: true,
      profiles: [
        { id: 'standard', changes: [], checks: 200, range: null },
        { id: 'deathlink', changes: [{ key: 'DeathLink', from: false, to: true }], checks: 200 },
      ],
    })
    expect(measurer.calls).toHaveLength(13)
    const defaults = new Map(optionsOf(hk).map((option) => [option.key, option.default]))
    const changedKeys = measurer.calls.slice(1).map((call) => {
      const section = sectionOf(call.yamlText, HK)
      return Object.keys(section).filter(
        (key) => JSON.stringify(section[key]) !== JSON.stringify(defaults.get(key)),
      )
    })
    expect(changedKeys.flat()).toEqual(
      sizeCandidates(hk)
        .slice(0, 12)
        .map((option) => option.key),
    )
  })

  it('a failed measure of Standard fails the refinement; a failed variant is only left out', async () => {
    const failing = (fails: (input: MeasureInput) => boolean) => {
      const measurer = fakeMeasurer(100, [['goal', 'races', -45]])
      return {
        measureDoc: (input: MeasureInput): Promise<PlayerMeasure> =>
          fails(input)
            ? Promise.resolve({
                checks: null,
                range: null,
                error: { code: 'AP_ROM_MISSING', params: { game: ASH } },
              })
            : measurer.measureDoc(input),
      }
    }
    await expect(profilesWith(failing(() => true)).refine(ASH, taskHandle().handle)).rejects.toMatchObject({
      code: 'AP_ROM_MISSING',
      params: { game: ASH },
    })
    // Nothing was kept: the heuristic profiles are still the answer.
    expect((await profilesWith(fakeMeasurer(100)).get(ASH)).measured).toBe(false)

    const refined = await profilesWith(
      failing((input) => sectionOf(input.yamlText, ASH).goal === 'races'),
    ).refine(ASH, taskHandle().handle)
    expect(refined.measured).toBe(true)
    expect(refined.profiles.map((profile) => profile.id)).toEqual(['standard'])
    expect(refined.equals).toMatchObject({ discovery: 'standard', flash: 'standard' })
  })

  it('keeps the range of a profile whose YAML rolls dice', async () => {
    const measurer = {
      measureDoc: (): Promise<PlayerMeasure> =>
        Promise.resolve({ checks: 120, range: [110, 130], error: null }),
    }
    const refined = await profilesWith(measurer).refine(SDV, taskHandle().handle)
    expect(profileOf(refined, 'standard')).toMatchObject({ checks: 120, range: [110, 130] })
  })

  it('the cache is reused until the world version or the schema changes', async () => {
    const measurer = fakeMeasurer(100, [['goal', 'races', -45]])
    const profiles = profilesWith(measurer)
    expect(await profiles.get(ASH)).toEqual(heuristicProfiles(schema(ASH)))

    const refined = await profiles.refine(ASH, taskHandle().handle)
    const measured = measurer.calls.length
    expect(await profiles.get(ASH)).toEqual(refined)
    expect(await profiles.refine(ASH, taskHandle().handle)).toEqual(refined)
    expect(measurer.calls).toHaveLength(measured)
    // Kept on disk for the next run, by the file-safe name of the game.
    expect(readdirSync(join(core.platform.paths.dataRoot, 'profiles'))).toEqual([`${ASH}.json`])
    expect(await profilesWith(measurer).get(ASH)).toEqual(refined)

    // Another version of the world: the heuristic profiles again, until it is refined anew.
    version = '1.1.0'
    expect(await profiles.get(ASH)).toEqual(heuristicProfiles(schema(ASH)))
    expect(await profiles.refine(ASH, taskHandle().handle)).toEqual(refined)
    expect(measurer.calls.length).toBeGreaterThan(measured)

    // Another option schema (the templates were generated again): the same.
    schemas.set(ASH, withDefault(schema(ASH), 'cost_multiplier', 150))
    expect(await profiles.get(ASH)).toEqual(heuristicProfiles(schema(ASH)))
  })

  it('a custom world without world_version keeps its refinement until its file is updated', async () => {
    const world = join(root, 'ash.apworld')
    writeFileSync(world, 'v1')
    utimesSync(world, 1_700_000_000, 1_700_000_000)
    const installed: ValidationContext['installedGames'] = new Map([
      [ASH, { worldVersion: null, file: world }],
    ])
    // The service's own: the version of the world Archipelago loads, its file's for this one.
    const profiles = createProfiles(core.ctx, {
      templates: { getSchema: (game) => Promise.resolve(schema(game)) },
      measurer: fakeMeasurer(100, [['goal', 'races', -45]]),
      worldVersion: (game) => loadedWorldVersion(installed, game, '0.6.8'),
    })
    const refined = await profiles.refine(ASH, taskHandle().handle)
    expect(await profiles.get(ASH)).toEqual(refined)
    expect((await profiles.cachedCounts([ASH])).get(ASH)).toMatchObject({ standard: 100 })

    // Updated (the catalog always offers it, its version being unknown): measured anew before it counts.
    writeFileSync(world, 'version 2')
    utimesSync(world, 1_700_000_100, 1_700_000_100)
    expect(await profiles.get(ASH)).toEqual(heuristicProfiles(schema(ASH)))
    expect((await profiles.cachedCounts([ASH])).get(ASH)).toBeNull()
  })

  it('a game without schema is CHECKS_NO_SCHEMA', async () => {
    const profiles = profilesWith(fakeMeasurer(100))
    const noSchema = { code: 'CHECKS_NO_SCHEMA', params: { game: 'Nowhere' } }
    await expect(profiles.get('Nowhere')).rejects.toMatchObject(noSchema)
    await expect(profiles.refine('Nowhere', taskHandle().handle)).rejects.toMatchObject(noSchema)
    await expect(profiles.yamlFor('Nowhere', 'standard', 'Tristan')).rejects.toMatchObject(noSchema)

    // Any other failure to get the schema stays what it is.
    const offline = createProfiles(core.ctx, {
      templates: { getSchema: () => Promise.reject(new AppError('NETWORK_OFFLINE')) },
      measurer: fakeMeasurer(100),
      worldVersion: () => Promise.resolve(null),
    })
    await expect(offline.get(HK)).rejects.toMatchObject({ code: 'NETWORK_OFFLINE' })
  })
})

describe('the twelve profiles', () => {
  /** Every real 0.6.8 template of the fixtures, by game. */
  const fixtures = (): Map<string, GameSchema> =>
    new Map(
      readdirSync(TEMPLATES)
        .filter((file) => file.endsWith('.yaml'))
        .map((file) => {
          const parsed = parseTemplate(readFileSync(join(TEMPLATES, file), 'utf8'))
          return [parsed.game, parsed] as const
        }),
    )

  /** The profile `id` gives: itself, else the one it was left out for. */
  function given(profiles: GameProfiles, id: ProfileId): GameProfile {
    const found = profiles.profiles.find((one) => one.id === id)
    if (found) return found
    const twin = profiles.equals?.[id]
    if (twin === undefined) throw new Error(`${id} is neither kept nor left out`)
    return profileOf(profiles, twin)
  }
  const givenChanges = (profiles: GameProfiles, id: ProfileId): Record<string, unknown> =>
    Object.fromEntries(given(profiles, id).changes.map((change) => [change.key, change.to]))

  it('every profile is kept or left out for one that is kept, Standard always kept', () => {
    for (const [game, gameSchema] of fixtures()) {
      const profiles = heuristicProfiles(gameSchema)
      const kept = profiles.profiles.map((profile) => profile.id)
      expect(kept, game).toContain('standard')
      // In the order they show.
      expect(kept, game).toEqual(ALL_PROFILE_IDS.filter((id) => kept.includes(id)))
      for (const id of ALL_PROFILE_IDS) {
        const twin = profiles.equals?.[id]
        if (kept.includes(id)) expect(twin, `${game} ${id}`).toBeUndefined()
        else expect(kept, `${game} ${id} → ${twin}`).toContain(twin)
      }
    }
  })

  it('Difficile takes the hardest known choices and never turns on a glitch, a trick or no logic', () => {
    const all = fixtures()
    const of = (game: string): Record<string, unknown> =>
      givenChanges(heuristicProfiles(all.get(game) as GameSchema), 'hard')
    expect(of('A Link to the Past')).toEqual({
      item_pool: 'expert',
      item_functionality: 'expert',
      enemy_health: 'expert',
    })
    expect(of('Kingdom Hearts 2')).toEqual({ FightLogic: 'hard' })
    // Ocarina of Time's logic is glitchless already, and its harder choices are glitched or no logic.
    expect(heuristicProfiles(schema(OOT)).equals?.hard).toBe('standard')
    for (const [game, gameSchema] of all) {
      for (const change of given(heuristicProfiles(gameSchema), 'hard').changes) {
        expect(change.key, game).not.toMatch(/glitch|trick/i)
        expect(String(change.to), `${game} ${change.key}`).not.toMatch(/glitch|trick|no_logic|out_of_logic/)
        // Nor a trap: traps are a style.
        expect(change.key, game).not.toMatch(/trap/i)
      }
    }
  })

  it('Difficile leaves any logic alone but a combat logic, and moves the difficulties named so', () => {
    // Named as the worlds that have them, outside the fixtures: their harder logic is tricks.
    const base = optionsOf(schema(ASH)).find(
      (one) => one.key === 'golden_feather_progression',
    ) as OptionSchema
    const choice = (key: string, choices: string[], value: string): OptionSchema => ({
      ...base,
      key,
      choices,
      default: value,
    })
    const synthetic: GameSchema = {
      ...schema(ASH),
      game: 'Synthetic',
      groups: [
        {
          name: 'Logic',
          options: [
            // A Hat in Time, Celeste.
            choice('logic_difficulty', ['normal', 'moderate', 'hard', 'expert'], 'normal'),
            // The Messenger.
            choice('logic_level', ['normal', 'hard', 'challenging'], 'normal'),
            choice('LogicDifficulty', ['normal', 'hard'], 'normal'),
            choice('combat_logic', ['easy', 'normal', 'hard'], 'normal'),
            choice('boss_difficulty', ['easy', 'normal', 'hard'], 'normal'),
            choice('enemy_health', ['easy', 'normal', 'hard'], 'normal'),
          ],
        },
      ],
    }
    const hard = changesOf(heuristicProfiles(synthetic), 'hard')
    expect(hard).toEqual({ combat_logic: 'hard', boss_difficulty: 'hard', enemy_health: 'hard' })
    for (const key of ['logic_difficulty', 'logic_level', 'LogicDifficulty']) {
      expect(hard, key).not.toHaveProperty(key)
    }
    expect(changesOf(heuristicProfiles(synthetic), 'marathon')).not.toHaveProperty('logic_difficulty')
  })

  it('Facile takes the easiest known choices and turns the traps off; Zen only turns the traps off', () => {
    const all = fixtures()
    const alttp = heuristicProfiles(all.get('A Link to the Past') as GameSchema)
    expect(givenChanges(alttp, 'easy')).toEqual({
      item_pool: 'easy',
      item_functionality: 'easy',
      enemy_health: 'easy',
      glitch_boots: false,
      beemizer_trap_chance: 0,
    })
    expect(givenChanges(alttp, 'zen')).toEqual({ beemizer_trap_chance: 0 })
    // Stardew Valley's traps go to `no_traps` (Découverte keeps its easy trap difficulty, as always).
    const sdv = heuristicProfiles(schema(SDV))
    expect(givenChanges(sdv, 'easy')).toEqual({ trap_difficulty: 'no_traps' })
    expect(givenChanges(sdv, 'zen')).toEqual({ trap_difficulty: 'no_traps' })
    expect(givenChanges(sdv, 'discovery')).toMatchObject({ trap_difficulty: 'easy' })
    // Without a difficulty option, Facile is Zen.
    const witness = heuristicProfiles(schema(WITNESS))
    expect(givenChanges(witness, 'zen')).toEqual({ trap_percentage: 0 })
    expect(witness.equals?.easy).toBe('zen')
    expect(givenChanges(heuristicProfiles(schema(OOT)), 'easy')).toEqual({ junk_ice_traps: 'off' })
    // Neither changes the size: only difficulty and trap options.
    for (const [game, gameSchema] of all) {
      const profiles = heuristicProfiles(gameSchema)
      for (const change of given(profiles, 'easy').changes) {
        expect(snakeKey(change.key), `${game} easy`).toMatch(
          /difficulty|^logic|glitch|trick|trap|fight_logic|^enemy_|^item_(?:pool|functionality)$/,
        )
      }
      for (const change of given(profiles, 'zen').changes) expect(change.key, game).toMatch(/trap/i)
    }
  })

  it('Chaos raises the traps: shares to their most, counts halfway there, never how hard they hit', () => {
    const all = fixtures()
    const chaos = (game: string): Record<string, unknown> =>
      givenChanges(heuristicProfiles(all.get(game) as GameSchema), 'chaos')
    expect(chaos(OOT)).toEqual({ junk_ice_traps: 'onslaught' })
    expect(chaos('TUNIC')).toEqual({ fool_traps: 'onslaught' })
    expect(chaos(SDV)).toEqual({ trap_difficulty: 'nightmare' })
    expect(chaos(WITNESS)).toEqual({ trap_percentage: 100 })
    expect(chaos('Timespinner')).toEqual({ trap_chance: 100 })
    // Factorio: each count of traps halfway from its default (0) to its most (25, 10); the increase of
    // an evolution trap is how hard it hits: it stays at 10.
    expect(chaos('Factorio')).toEqual({
      attack_traps: 13,
      evolution_traps: 5,
      teleport_traps: 13,
      grenade_traps: 13,
      cluster_grenade_traps: 13,
      artillery_traps: 13,
      atomic_rocket_traps: 13,
      atomic_cliff_remover_traps: 13,
      inventory_spill_traps: 13,
    })
    // Jak and Daxter: halfway (50 of 100 cells, 1000 of 2000 bundles), the duration of a trap stays.
    expect(chaos('Jak and Daxter: The Precursor Legacy')).toEqual({
      filler_power_cells_replaced_with_traps: 50,
      filler_orb_bundles_replaced_with_traps: 1000,
    })
    // A share goes to its most.
    expect(chaos('A Link to the Past')).toEqual({ beemizer_trap_chance: 100 })
    // A choice of what the traps look like is not an amount: it stays.
    expect(chaos(OOT)).not.toHaveProperty('ice_trap_appearance')
    for (const [game, gameSchema] of all) {
      const options = new Map(optionsOf(gameSchema).map((option) => [option.key, option]))
      for (const change of given(heuristicProfiles(gameSchema), 'chaos').changes) {
        expect(change.key, game).toMatch(/trap/i)
        expect(snakeKey(change.key), game).not.toMatch(
          /_(?:increase|duration|strength|intensity|damage)|link/,
        )
        const option = options.get(change.key)
        if (option?.range && /percentage|chance|rate/.test(change.key)) {
          expect(change.to, `${game} ${change.key}`).toBe(option.range.max)
        }
      }
    }
    // A trap link (traps shared with the other players, like death link) stays as it is.
    const linked: GameSchema = {
      ...schema(ASH),
      groups: [
        {
          name: 'Traps',
          options: [
            {
              ...optionsOf(schema(WITNESS)).find((one) => one.key === 'death_link'),
              key: 'trap_link',
            } as OptionSchema,
          ],
        },
      ],
    }
    expect(heuristicProfiles(linked).equals?.chaos).toBe('standard')
    // A Short Hike has no trap: Chaos is Standard.
    expect(heuristicProfiles(schema(ASH)).equals?.chaos).toBe('standard')
  })

  it('Death Link is the only profile that turns death link on; every other one keeps it off', async () => {
    const all = fixtures()
    for (const [game, gameSchema] of all) schemas.set(game, gameSchema)
    const profiles = profilesWith(fakeMeasurer(100))
    for (const [game, gameSchema] of all) {
      const key = optionsOf(gameSchema).find(
        (option) => option.key.replace(/_/g, '').toLowerCase() === 'deathlink',
      )?.key
      for (const id of ALL_PROFILE_IDS) {
        const section = sectionOf(await profiles.yamlFor(game, id, 'Tristan'), game)
        if (key === undefined) continue
        expect(section[key], `${game} ${id}`).toBe(id === 'deathlink')
      }
    }
    expect(changesOf(heuristicProfiles(schema(HK)), 'deathlink')).toEqual({ DeathLink: true })
    // On by default, it is off everywhere but there.
    const linked = heuristicProfiles(withDefault(schema(OOT), 'death_link', true))
    expect(profileOf(linked, 'deathlink').changes).toEqual([])
    for (const profile of linked.profiles) {
      if (profile.id !== 'deathlink') {
        expect(profile.changes, profile.id).toContainEqual({ key: 'death_link', from: true, to: false })
      }
    }
  })

  it('Soirée rapide is Découverte with Facile, Marathon is Complet with Difficile', () => {
    const sdv = heuristicProfiles(schema(SDV))
    // Stardew Valley: the size of Découverte, its traps off rather than easy.
    expect(givenChanges(sdv, 'quick')).toEqual({
      ...givenChanges(sdv, 'discovery'),
      trap_difficulty: 'no_traps',
    })
    const kh2 = heuristicProfiles(fixtures().get('Kingdom Hearts 2') as GameSchema)
    expect(givenChanges(kh2, 'marathon')).toEqual({ ...givenChanges(kh2, 'complete'), FightLogic: 'hard' })
    // When they add nothing, they are left out for the profile they equal.
    const hk = heuristicProfiles(schema(HK))
    expect(hk.equals).toMatchObject({ quick: 'discovery', marathon: 'complete' })
  })

  it('every profile of every real template is a YAML Archipelago accepts', async () => {
    const all = fixtures()
    for (const [game, gameSchema] of all) schemas.set(game, gameSchema)
    const profiles = profilesWith(fakeMeasurer(100))
    for (const [game, gameSchema] of all) {
      const context: ValidationContext = {
        installedGames: new Map([[game, { worldVersion: null }]]),
        apVersion: '0.6.8',
        schemaFor: (name) => (name === game ? gameSchema : undefined),
        allowQuantity: false,
        plandoEnabled: ['bosses', 'connections', 'texts'],
      }
      for (const id of ALL_PROFILE_IDS) {
        const loaded = loadYaml11(await profiles.yamlFor(game, id, 'Tristan'))
        const errors = validatePlayerDocs(loaded.docs, 'Tristan.yaml', context).flatMap((doc) =>
          doc.issues.filter((issue) => issue.severity === 'error'),
        )
        expect(errors, `${game} ${id}`).toEqual([])
      }
    }
  })

  it('the refinement aims Éclair at 20–30 %, Découverte at 50–60 % and Long at 140–160 % of Standard', async () => {
    const measurer = fakeMeasurer(100, [
      ['golden_feathers', 0, -60],
      ['goal', 'races', -30],
      ['sticks', 1, -7],
      ['toy_shovels', 1, -4],
      ['silver_feathers', 0, -2],
      ['silver_feathers', 20, 50],
      ['goal', 'fishmonger', 30],
      ['cost_multiplier', 200, 15],
    ])
    const refined = await profilesWith(measurer).refine(ASH, taskHandle().handle)
    const checksOf = (id: ProfileId): number | null => profileOf(refined, id).checks
    expect(changesOf(refined, 'flash')).toEqual({ golden_feathers: 0, sticks: 1, toy_shovels: 1 })
    expect(checksOf('flash')).toBe(29)
    expect(changesOf(refined, 'discovery')).toEqual({ goal: 'races', sticks: 1, toy_shovels: 1 })
    expect(checksOf('discovery')).toBe(59)
    expect(changesOf(refined, 'long')).toEqual({ silver_feathers: 20 })
    expect(checksOf('long')).toBe(150)
    expect(changesOf(refined, 'complete')).toEqual({
      goal: 'fishmonger',
      silver_feathers: 20,
      cost_multiplier: 200,
    })
    expect(checksOf('complete')).toBe(195)
    expect(refined.profiles.map((profile) => profile.id)).toEqual([
      'flash',
      'discovery',
      'standard',
      'long',
      'complete',
    ])
    // Standard, ten singles, one measure per profile kept (four): nothing measured twice.
    expect(measurer.calls).toHaveLength(15)
    const descriptions = measurer.calls
      .slice(11)
      .map((call) => (loadYaml11(call.yamlText).docs[0] as { description: string }).description)
    expect(descriptions.sort()).toEqual(
      ['Complet', 'Découverte', 'Long', 'Éclair'].map((name) => `ArchipelaGOAT · ${name}`).sort(),
    )
  })

  it('keeps the Durée profiles first, then completes them with the difficulty and style counts', async () => {
    // The Witness: Zen (no trap, Facile as well) and Chaos are measured after the rest.
    const held: (() => void)[] = []
    const later = /ArchipelaGOAT · (?:Zen|Chaos|Facile|Difficile)$/m
    const measurer = fakeMeasurer(100, [['shuffle_symbols', false, -50]])
    const descriptions: string[] = []
    const profiles = profilesWith({
      measureDoc: (input) => {
        descriptions.push(/description: (.*)$/m.exec(input.yamlText)?.[1] ?? '')
        if (!later.test(input.yamlText)) return measurer.measureDoc(input)
        return new Promise((resolve) => held.push(() => void measurer.measureDoc(input).then(resolve)))
      },
    })
    const kept: GameProfiles[] = []
    const refined = profiles.refine(WITNESS, taskHandle().handle, 'background', (lengths) =>
      kept.push(lengths),
    )
    await vi.waitFor(() => expect(held).toHaveLength(2))
    // Kept already: the Durée profiles measured, the others not yet; Death Link has Standard's count.
    expect(kept).toHaveLength(1)
    const first = kept[0] as GameProfiles
    expect(first.measured).toBe(true)
    expect(profileOf(first, 'discovery').checks).toBe(50)
    expect(profileOf(first, 'deathlink').checks).toBe(100)
    expect(profileOf(first, 'zen').checks).toBeNull()
    expect(profileOf(first, 'chaos').checks).toBeNull()
    expect(await profiles.get(WITNESS)).toEqual(first)
    expect((await profiles.cachedCounts([WITNESS])).get(WITNESS)).not.toHaveProperty('zen')
    // Death Link is never measured.
    expect(descriptions).not.toContain('ArchipelaGOAT · Death Link')

    for (const release of held) release()
    const done = await refined
    expect(profileOf(done, 'zen').checks).toBe(100)
    expect(profileOf(done, 'chaos').checks).toBe(100)
    expect(await profiles.get(WITNESS)).toEqual(done)
    expect((await profiles.cachedCounts([WITNESS])).get(WITNESS)).toMatchObject({
      zen: 100,
      chaos: 100,
      deathlink: 100,
    })
  })

  it('a profile whose measure fails keeps its error, and gives Standard', async () => {
    const measurer = fakeMeasurer(100)
    const profiles = profilesWith({
      measureDoc: (input) =>
        input.yamlText.includes('ArchipelaGOAT · Chaos')
          ? Promise.resolve({ checks: null, range: null, error: { code: 'GENERATION_FAILED' } })
          : measurer.measureDoc(input),
    })
    const refined = await profiles.refine(WITNESS, taskHandle().handle)
    expect(profileOf(refined, 'chaos')).toMatchObject({
      checks: null,
      error: { code: 'GENERATION_FAILED' },
    })
    expect(profileOf(refined, 'standard')).not.toHaveProperty('error')
    // Kept with its error: read again from disk.
    expect(profileOf(await profilesWith(measurer).get(WITNESS), 'chaos').error).toMatchObject({
      code: 'GENERATION_FAILED',
    })
    const chaos = await profiles.profileYaml(WITNESS, 'chaos', 'Tristan')
    expect(chaos).toEqual({
      profile: 'standard',
      measured: true,
      unavailable: true,
      text: await profiles.yamlFor(WITNESS, 'standard', 'Tristan'),
    })
    expect((await profiles.profileYaml(WITNESS, 'zen', 'Tristan')).unavailable).toBe(false)
  })

  it('aim takes the biggest effects first, never overshoots, and gets as close as it can', () => {
    const single = (key: string, checks: number) => ({ change: { key, from: 0, to: 1 }, checks })
    // 100 → 40 (b), c would go under 20, a brings it to 30.
    expect([
      ...aim([single('a', 90), single('b', 40), single('c', 75)], 100, { min: 0.2, max: 0.3 }),
    ]).toEqual(['b', 'a'])
    // Out of reach: everything that does not overshoot.
    expect([...aim([single('a', 95), single('b', 90)], 100, { min: 0.2, max: 0.3 })].sort()).toEqual([
      'a',
      'b',
    ])
    expect([
      ...aim([single('a', 170), single('b', 145), single('c', 110)], 100, { min: 1.4, max: 1.6 }),
    ]).toEqual(['b'])
    expect(aim([], 100, { min: 1.4, max: 1.6 }).size).toBe(0)
  })

  it('choosing a profile left out writes the profile it equals, under that one’s name', async () => {
    const tunic = fixtures().get('TUNIC') as GameSchema
    schemas.set('TUNIC', tunic)
    const profiles = profilesWith(fakeMeasurer(100))
    const heuristic = heuristicProfiles(tunic)
    // TUNIC: Soirée rapide only turns the fool traps off, as Découverte does; Facile does as Zen.
    // Unmeasured, a profile made from the option names alone is never Découverte's twin.
    expect(heuristic.equals).toMatchObject({ easy: 'zen', quick: 'discovery' })
    expect(heuristic.equals).not.toHaveProperty('zen')
    const quick = await profiles.profileYaml('TUNIC', 'quick', 'Tristan')
    expect(quick).toEqual({
      profile: 'discovery',
      measured: false,
      unavailable: false,
      text: await profiles.yamlFor('TUNIC', 'discovery', 'Tristan'),
    })
    expect((await profiles.profileYaml('TUNIC', 'zen', 'Tristan')).profile).toBe('zen')
    expect(loadYaml11(quick.text).docs[0]).toMatchObject({ description: 'ArchipelaGOAT · Découverte' })
    // A profile kept is itself.
    expect((await profiles.profileYaml('TUNIC', 'chaos', 'Tristan')).profile).toBe('chaos')
    // Difficile has nothing to make harder there: Standard.
    expect((await profiles.profileYaml('TUNIC', 'hard', 'Tristan')).profile).toBe('standard')
  })

  it('a kept refinement of an older version (three profiles) is refined again, then kept as version 2', async () => {
    const measurer = fakeMeasurer(100, [['goal', 'races', -45]])
    const dir = join(core.platform.paths.dataRoot, 'profiles')
    const file = join(dir, `${ASH}.json`)
    const profiles = profilesWith(measurer)
    await profiles.refine(ASH, taskHandle().handle)
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { version: number; schemaHash: string }
    expect(saved.version).toBe(KEPT_VERSION)
    expect(KEPT_VERSION).toBe(2)

    // As 0.2 kept it: version 1, the three profiles, no `equals`.
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        game: ASH,
        worldVersion: version,
        schemaHash: saved.schemaHash,
        refinedAt: '2026-10-01T00:00:00.000Z',
        profiles: [
          {
            id: 'discovery',
            changes: [{ key: 'goal', from: 'help_everyone', to: 'races' }],
            checks: 55,
            range: null,
          },
          { id: 'standard', changes: [], checks: 100, range: null },
        ],
      }),
    )
    const reopened = profilesWith(measurer)
    expect(await reopened.get(ASH)).toEqual(heuristicProfiles(schema(ASH)))
    expect((await reopened.cachedCounts([ASH])).get(ASH)).toBeNull()
    const calls = measurer.calls.length
    expect((await reopened.refine(ASH, taskHandle().handle)).measured).toBe(true)
    expect(measurer.calls.length).toBeGreaterThan(calls)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      version: 2,
      equals: { flash: 'discovery' },
    })
  })
})

describe('profile YAMLs', () => {
  const contextFor = (game: string): ValidationContext => ({
    installedGames: new Map([[game, { worldVersion: null }]]),
    apVersion: '0.6.8',
    schemaFor: (name) => (name === game ? schema(game) : undefined),
    allowQuantity: false,
    plandoEnabled: ['bosses', 'connections', 'texts'],
  })

  it('yamlFor writes name, description "ArchipelaGOAT · Découverte", game and a section that validatePlayerDocs accepts', async () => {
    const profiles = profilesWith(fakeMeasurer(100))
    const loaded = loadYaml11(await profiles.yamlFor(HK, 'discovery', 'Tristan'))
    expect(loaded.issues).toEqual([])
    expect(loaded.docs).toHaveLength(1)
    expect(loaded.docs[0]).toMatchObject({
      name: 'Tristan',
      description: 'ArchipelaGOAT · Découverte',
      game: HK,
      requires: { version: '0.6.8' },
      [HK]: { RandomizeSkills: false, RandomizeCharms: false, progression_balancing: 50 },
    })
    expect(validatePlayerDocs(loaded.docs, 'Tristan.yaml', contextFor(HK))).toEqual([
      { index: 0, name: 'Tristan', games: [{ game: HK, weight: 1 }], issues: [] },
    ])

    // Without a player name in the settings, Archipelago numbers the players.
    expect(loadYaml11(await profiles.yamlFor(HK, 'standard', '')).docs[0]).toMatchObject({
      name: 'Player{number}',
      description: 'ArchipelaGOAT · Standard',
    })
    expect(loadYaml11(await profiles.yamlFor(HK, 'complete', 'Tristan')).docs[0]).toMatchObject({
      description: 'ArchipelaGOAT · Complet',
      [HK]: { RandomizeGrubs: true },
    })
  })

  it('every profile of the real templates is a YAML Archipelago accepts', async () => {
    const profiles = profilesWith(fakeMeasurer(100))
    for (const game of GAMES) {
      for (const id of PROFILE_IDS) {
        const loaded = loadYaml11(await profiles.yamlFor(game, id, 'Tristan'))
        const errors = validatePlayerDocs(loaded.docs, 'Tristan.yaml', contextFor(game)).flatMap((doc) =>
          doc.issues.filter((issue) => issue.severity === 'error'),
        )
        expect(errors, `${game} ${id}`).toEqual([])
      }
    }
  })

  it('profileYaml tells the profile it wrote, Standard for one left out, and whether it is refined', async () => {
    const profiles = profilesWith(fakeMeasurer(100, [['goal', 'races', -45]]))
    expect(await profiles.profileYaml(ASH, 'discovery', 'Tristan')).toEqual({
      profile: 'discovery',
      measured: false,
      unavailable: false,
      text: await profiles.yamlFor(ASH, 'discovery', 'Tristan'),
    })
    await profiles.refine(ASH, taskHandle().handle)
    const discovery = await profiles.profileYaml(ASH, 'discovery', 'Tristan')
    expect(discovery).toMatchObject({ profile: 'discovery', measured: true })
    expect(sectionOf(discovery.text, ASH)).toMatchObject({ goal: 'races' })
    // Refined, Complet is Standard's twin: Standard is written, under its own name (Ruling 26).
    expect(await profiles.profileYaml(ASH, 'complete', 'Tristan')).toEqual({
      profile: 'standard',
      measured: true,
      unavailable: false,
      text: await profiles.yamlFor(ASH, 'standard', 'Tristan'),
    })
  })

  it('a profile left out for being Standard writes the Standard options under its own name', async () => {
    const profiles = profilesWith(fakeMeasurer(100, [['goal', 'races', -45]]))
    await profiles.refine(ASH, taskHandle().handle)
    const complete = loadYaml11(await profiles.yamlFor(ASH, 'complete', 'Tristan')).docs[0]
    const standard = loadYaml11(await profiles.yamlFor(ASH, 'standard', 'Tristan')).docs[0]
    expect(complete).toEqual({ ...(standard as object), description: 'ArchipelaGOAT · Complet' })
    // A refined Découverte writes its measured changes.
    expect(sectionOf(await profiles.yamlFor(ASH, 'discovery', 'Tristan'), ASH)).toMatchObject({
      goal: 'races',
      sticks: 8,
    })
  })
})

describe('profile counts', () => {
  const meta = { senderId: 1 }

  /** A service container holding only `services`. */
  const containerOf = (services: Record<string, unknown>): ServiceContainer =>
    ({
      ctx: core.ctx,
      get: (name: string) => services[name],
      startEager: () => undefined,
    }) as unknown as ServiceContainer

  it('checks:estimate returns the profile counts once refined', async () => {
    const profiles = profilesWith(
      fakeMeasurer(100, [
        ['goal', 'races', -45],
        ['silver_feathers', 20, 18],
      ]),
    )
    const ipc = createIpcRegistry()
    registerCheckHandlers(
      ipc.registerHandler,
      containerOf({ checks: { estimates: createCheckEstimates(core.ctx) }, profiles }),
    )
    const estimate = (games: string[]) => ipc.dispatch('checks:estimate', { games }, meta)

    expect(await estimate([ASH])).toEqual({ ok: true, value: { [ASH]: { max: null, profiles: null } } })
    await profiles.refine(ASH, taskHandle().handle)
    // Long is Complet and Éclair is Découverte: each count once, under the profile kept.
    const counts = { discovery: 55, standard: 100, complete: 118 }
    expect(await estimate([ASH, 'A short hike!', HK, 'constructor'])).toEqual({
      ok: true,
      value: {
        [ASH]: { max: null, profiles: counts },
        // A name that differs only in case and punctuation is the same game.
        'A short hike!': { max: null, profiles: counts },
        [HK]: { max: null, profiles: null },
        constructor: { max: null, profiles: null },
      },
    })

    // Another version of the world: no counts until it is refined anew.
    version = '2.0.0'
    expect(await estimate([ASH])).toEqual({ ok: true, value: { [ASH]: { max: null, profiles: null } } })
  })

  it('checks:estimate keeps the most checks of a game when the profile counts cannot be read', async () => {
    const estimates = {
      maxFor: (game: string) => (game === HK ? 740 : null),
      refresh: () => Promise.resolve(),
    }
    const failing = { cachedCounts: () => Promise.reject(new AppError('AP_UNKNOWN')) }
    const ipc = createIpcRegistry()
    registerCheckHandlers(ipc.registerHandler, containerOf({ checks: { estimates }, profiles: failing }))
    expect(await ipc.dispatch('checks:estimate', { games: [HK] }, meta)).toEqual({
      ok: true,
      value: { [HK]: { max: 740, profiles: null } },
    })

    // The same when the version of a refined game's world cannot be told (the worlds scan failed).
    let scanFails = false
    const profiles = createProfiles(core.ctx, {
      templates: { getSchema: (game) => Promise.resolve(schema(game)) },
      measurer: fakeMeasurer(100, [['goal', 'races', -45]]),
      worldVersion: () => (scanFails ? Promise.reject(new Error('EPERM')) : Promise.resolve('1.0.0')),
    })
    await profiles.refine(ASH, taskHandle().handle)
    scanFails = true
    const other = createIpcRegistry()
    registerCheckHandlers(other.registerHandler, containerOf({ checks: { estimates }, profiles }))
    expect(await other.dispatch('checks:estimate', { games: [HK, ASH] }, meta)).toEqual({
      ok: true,
      value: { [HK]: { max: 740, profiles: null }, [ASH]: { max: null, profiles: null } },
    })
  })

  it('profiles:get answers the profiles of a game and checks its name', async () => {
    const profiles = profilesWith(fakeMeasurer(100))
    const ipc = createIpcRegistry()
    registerProfileHandlers(ipc.registerHandler, containerOf({ profiles }))
    expect(await ipc.dispatch('profiles:get', { game: ASH }, meta)).toEqual({
      ok: true,
      value: heuristicProfiles(schema(ASH)),
    })
    expect(await ipc.dispatch('profiles:get', { game: '' }, meta)).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    })
    expect(await ipc.dispatch('profiles:get', { game: 'Nowhere' }, meta)).toMatchObject({
      error: { code: 'CHECKS_NO_SCHEMA' },
    })
  })
})

describe('the profiles service', () => {
  /** A world as the inventory lists it. */
  const world = (game: string, location: WorldInfo['location'], worldVersion: string | null): WorldInfo => ({
    id: `${location}:${game}`,
    fileName: `${game}.apworld`,
    path: `/worlds/${game}.apworld`,
    location,
    module: game.toLowerCase().replace(/\W/g, '_'),
    game,
    manifest:
      worldVersion === null
        ? null
        : {
            game,
            worldVersion,
            minimumApVersion: null,
            maximumApVersion: null,
            authors: [],
            version: 7,
            compatibleVersion: 7,
          },
    states: ['ok'],
    sizeBytes: 1,
  })

  function serviceWith(opts: { worlds: () => WorldInfo[]; installed: string[]; measured?: string[] }) {
    /** The games whose refinement holds for their world version and schema now. */
    const kept = new Set(opts.measured)
    const refine = vi.fn<Profiles['refine']>((game, task) => {
      task.progress('done', 100)
      kept.add(game)
      return Promise.resolve({ game, profiles: [], measured: true })
    })
    const get = vi.fn((game: string) =>
      Promise.resolve<GameProfiles>({ game, profiles: [], measured: kept.has(game) }),
    )
    const kinds: string[] = []
    core.ctx.bus.on('task:progress', ({ kind }) => kinds.push(kind))
    const service = createProfilesService(core.ctx, {
      profiles: {
        get,
        refine,
        yamlFor: () => Promise.resolve(''),
        profileYaml: () =>
          Promise.resolve({ profile: 'standard', measured: false, unavailable: false, text: '' }),
        cachedCounts: () => Promise.resolve(new Map()),
      },
      worlds: { list: () => Promise.resolve(opts.worlds()) },
      worldVersion: (game) => Promise.resolve(opts.installed.includes(game) ? '1.0.0' : null),
    })
    return { service, refine, kinds, kept }
  }

  it('refines in the background, as a profiles task, a world installed after the window opened', async () => {
    let worlds = [world(HK, 'custom', '1.0.0'), world('Clique', 'core', null)]
    const { refine, kinds } = serviceWith({ worlds: () => worlds, installed: [HK, ASH, 'Clique'] })
    core.lifecycle.windowReady()

    // A new world, another version of one, and a core world (Archipelago installed again).
    worlds = [
      world(HK, 'custom', '1.1.0'),
      world(ASH, 'custom', null),
      world('Clique', 'core', null),
      world('Blasphemous', 'core', null),
    ]
    core.ctx.bus.emit('worlds:changed', null)
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(2))
    expect(refine.mock.calls.map(([game]) => game).sort()).toEqual([ASH, HK])
    expect(kinds).toContain('profiles')
    expect(kinds).not.toContain('measure')

    // Nothing new: nothing refined.
    core.ctx.bus.emit('worlds:changed', null)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine).toHaveBeenCalledTimes(2)
  })

  it('refines again a custom world without world_version once its file is updated', async () => {
    const file = join(root, 'ash.apworld')
    writeFileSync(file, 'v1')
    utimesSync(file, 1_700_000_000, 1_700_000_000)
    const { refine } = serviceWith({
      worlds: () => [{ ...world(ASH, 'custom', null), path: file }],
      installed: [ASH],
    })
    core.lifecycle.windowReady()

    // The same file: nothing to refine.
    core.ctx.bus.emit('worlds:changed', null)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine).not.toHaveBeenCalled()

    writeFileSync(file, 'version 2')
    utimesSync(file, 1_700_000_100, 1_700_000_100)
    core.ctx.bus.emit('worlds:changed', null)
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(1))
    expect(refine.mock.calls[0]?.[0]).toBe(ASH)
  })

  it('takes the worlds a change finds before the window opened as already there', async () => {
    let worlds = [world(HK, 'custom', '1.0.0')]
    const { refine } = serviceWith({ worlds: () => worlds, installed: [HK, ASH] })
    core.ctx.bus.emit('worlds:changed', null)
    worlds = [world(HK, 'custom', '1.0.0'), world(ASH, 'custom', '1.0.0')]
    core.ctx.bus.emit('worlds:changed', null)
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(1))
    expect(refine.mock.calls[0]?.[0]).toBe(ASH)
  })

  it('refines a game again once its running refinement ends, when its world changed meanwhile', async () => {
    let worlds = [world(HK, 'custom', '1.0.0')]
    const { refine } = serviceWith({ worlds: () => worlds, installed: [HK] })
    let release = (): void => undefined
    refine.mockImplementationOnce(
      (game) =>
        new Promise<GameProfiles>((resolve) => {
          release = () => resolve({ game, profiles: [], measured: true })
        }),
    )
    core.lifecycle.windowReady()
    worlds = [world(HK, 'custom', '1.1.0')]
    core.ctx.bus.emit('worlds:changed', null)
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(1))

    worlds = [world(HK, 'custom', '1.2.0')]
    core.ctx.bus.emit('worlds:changed', null)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine).toHaveBeenCalledTimes(1)
    release()
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(2))
  })

  it('refines one game at a time', async () => {
    let worlds = [world(HK, 'custom', '1.0.0')]
    const { refine } = serviceWith({ worlds: () => worlds, installed: [HK, ASH, 'Timespinner'] })
    const releases: (() => void)[] = []
    refine.mockImplementation(
      (game) =>
        new Promise<GameProfiles>((resolve) => {
          releases.push(() => resolve({ game, profiles: [], measured: true }))
        }),
    )
    const refining = () => core.ctx.tasks.list().filter((task) => task.kind === 'profiles').length
    core.lifecycle.windowReady()
    worlds = [world(HK, 'custom', '1.1.0'), world(ASH, 'custom', null), world('Timespinner', 'custom', null)]
    core.ctx.bus.emit('worlds:changed', null)

    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine).toHaveBeenCalledTimes(1)
    expect(refining()).toBe(1)
    releases.shift()?.()
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(2))
    expect(refining()).toBe(1)
    releases.shift()?.()
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(3))
    releases.shift()?.()
    await vi.waitFor(() => expect(refining()).toBe(0))
    expect(refine.mock.calls.map(([game]) => game)).toEqual([HK, ASH, 'Timespinner'])
  })

  it('tries a game without a template again once the templates are generated, or when asked again', async () => {
    let worlds: WorldInfo[] = []
    const { service, refine } = serviceWith({ worlds: () => worlds, installed: [HK] })
    refine.mockRejectedValueOnce(new AppError('CHECKS_NO_SCHEMA', { game: HK }))
    refine.mockRejectedValueOnce(new AppError('CHECKS_NO_SCHEMA', { game: HK }))
    refine.mockRejectedValueOnce(new AppError('CHECKS_NO_SCHEMA', { game: HK }))
    core.lifecycle.windowReady()

    // Installed: no template yet, so its refinement fails.
    worlds = [world(HK, 'custom', '1.0.0')]
    core.ctx.bus.emit('worlds:changed', null)
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(1))
    // Asked again, it is tried again (it did not stay asked).
    await service.get(HK)
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 20))

    // A templates task that ends tries it again.
    core.ctx.bus.emit('task:done', { taskId: 't1', kind: 'templates', result: { count: 1 } })
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(3))
    await new Promise((resolve) => setTimeout(resolve, 20))
    // So does a « Jeu prêt », which generates them within its own task.
    core.ctx.bus.emit('task:done', { taskId: 'r1', kind: 'ready', result: null })
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(4))
    // Refined now: another templates task tries nothing more.
    await new Promise((resolve) => setTimeout(resolve, 20))
    core.ctx.bus.emit('task:done', { taskId: 't2', kind: 'templates', result: { count: 1 } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine).toHaveBeenCalledTimes(4)
  })

  it('counts a game as asked only once its world is known to be installed', async () => {
    const installed: string[] = []
    const { service, refine } = serviceWith({ worlds: () => [], installed })
    await service.get(ASH)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine).not.toHaveBeenCalled()

    // Installed since: asking again refines it.
    installed.push(ASH)
    await service.get(ASH)
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(1))
  })

  it('answers get at once and refines an installed game once in the background', async () => {
    const { service, refine } = serviceWith({ worlds: () => [], installed: [HK, ASH], measured: [ASH] })
    expect(await service.get(HK)).toEqual({ game: HK, profiles: [], measured: false })
    await vi.waitFor(() => expect(refine).toHaveBeenCalledTimes(1))
    expect(refine.mock.calls[0]?.[0]).toBe(HK)

    // Asked again, a game is not refined again in this run; one not installed, or measured, never.
    await service.get(HK)
    await service.get('Not installed')
    await service.get(ASH)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine).toHaveBeenCalledTimes(1)
  })

  /** A « Jeu prêt » task: the progress it gets, and its cancel. */
  function readyTask() {
    const controller = new AbortController()
    const progress: Parameters<TaskHandle['progress']>[] = []
    const handle: TaskHandle = {
      id: 'ready',
      signal: controller.signal,
      progress: (...args) => void progress.push(args),
      log: () => undefined,
    }
    return { handle, progress, controller }
  }

  /** Each refinement reports its first measure, then waits for its release; what it was given is kept. */
  function holdRefinements({ refine, kept }: Pick<ReturnType<typeof serviceWith>, 'refine' | 'kept'>) {
    const held: {
      game: string
      task: TaskHandle
      priority: () => MeasurePriority
      release: () => void
      /** Ends as one refined for a world version or schema that changed since: nothing holds now. */
      releaseStale: () => void
      fail: (error: AppError) => void
    }[] = []
    refine.mockImplementation(
      (game, task, priority) =>
        new Promise<GameProfiles>((resolve, reject) => {
          task.progress('generate', 50, { done: 1, total: 2 })
          held.push({
            game,
            task,
            priority: () => priorityOf(priority),
            release: () => {
              kept.add(game)
              resolve({ game, profiles: [], measured: true })
            },
            releaseStale: () => resolve({ game, profiles: [], measured: true }),
            fail: reject,
          })
        }),
    )
    return held
  }

  it('a « Jeu prêt » joins the refinement running in the background, its measures in the foreground while it waits', async () => {
    const fake = serviceWith({ worlds: () => [], installed: [HK] })
    const { service, refine } = fake
    const runs = holdRefinements(fake)
    await service.get(HK)
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    const [run] = runs
    expect(run?.priority()).toBe('background')

    const ready = readyTask()
    const refined = service.refineNow(HK, ready.handle)
    // Joined, not started again: its measures go first now, and the task gets its progress so far.
    await vi.waitFor(() => expect(run?.priority()).toBe('foreground'))
    expect(ready.progress).toEqual([['generate', 50, { done: 1, total: 2 }]])
    run?.task.progress('generate', 95, { done: 2, total: 2 })
    expect(ready.progress.at(-1)).toEqual(['generate', 95, { done: 2, total: 2 }])
    run?.release()
    expect(await refined).toEqual({ game: HK, profiles: [], measured: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine).toHaveBeenCalledTimes(1)
  })

  it('a « Jeu prêt » starts the refinement at once in the foreground, whatever game the background refines', async () => {
    const fake = serviceWith({ worlds: () => [], installed: [HK, ASH] })
    const { service, refine } = fake
    const runs = holdRefinements(fake)
    // A Short Hike is refined in the background; Hollow Knight waits for its turn.
    await service.get(ASH)
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    await service.get(HK)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(runs).toHaveLength(1)

    const refined = service.refineNow(HK, readyTask().handle)
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    expect(runs.map(({ game, priority }) => [game, priority()])).toEqual([
      [ASH, 'background'],
      [HK, 'foreground'],
    ])
    runs[1]?.release()
    expect(await refined).toMatchObject({ game: HK, measured: true })
    // It no longer waits for its turn: A Short Hike done, nothing more is refined.
    runs[0]?.release()
    await vi.waitFor(() => expect(core.ctx.tasks.list()).toEqual([]))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refine.mock.calls.map(([game]) => game)).toEqual([ASH, HK])
  })

  it('a « Jeu prêt » cancelled while it waits leaves the refinement to finish in the background', async () => {
    const fake = serviceWith({ worlds: () => [], installed: [HK] })
    const { service, refine } = fake
    const runs = holdRefinements(fake)
    const ready = readyTask()
    const refined = service.refineNow(HK, ready.handle)
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    const [run] = runs
    expect(run?.priority()).toBe('foreground')

    ready.controller.abort()
    await expect(refined).rejects.toMatchObject({ code: 'TASK_CANCELLED' })
    // Back to the background, where it goes on: what it measured is not lost.
    expect(run?.priority()).toBe('background')
    expect(run?.task.signal.aborted).toBe(false)
    const seen = ready.progress.length
    run?.task.progress('generate', 95, { done: 2, total: 2 })
    expect(ready.progress).toHaveLength(seen)
    const done = new Promise<TaskDone>((resolve) => core.ctx.bus.on('task:done', resolve))
    run?.release()
    expect(await done).toMatchObject({ kind: 'profiles', result: { game: HK, measured: true } })
    expect(refine).toHaveBeenCalledTimes(1)
  })

  it('a « Jeu prêt » gets the error of the refinement it waits for', async () => {
    const { service, refine } = serviceWith({ worlds: () => [], installed: [HK] })
    refine.mockRejectedValueOnce(new AppError('AP_ROM_MISSING', { game: HK }))
    await expect(service.refineNow(HK, readyTask().handle)).rejects.toMatchObject({
      code: 'AP_ROM_MISSING',
    })
  })

  it('measures a « Jeu prêt » refinement in the foreground, a background one in the background', async () => {
    const seen = new Map<string, MeasurePriority[]>()
    const measurer = fakeMeasurer(203)
    const service = createProfilesService(core.ctx, {
      profiles: profilesWith({
        measureDoc: (input) => {
          seen.set(input.game, [...(seen.get(input.game) ?? []), priorityOf(input.priority)])
          return measurer.measureDoc(input)
        },
      }),
      worlds: { list: () => Promise.resolve([]) },
      worldVersion: () => Promise.resolve('1.0.0'),
    })
    expect(await service.refineNow(ASH, readyTask().handle)).toMatchObject({ game: ASH, measured: true })
    expect(new Set(seen.get(ASH))).toEqual(new Set(['foreground']))
    await vi.waitFor(() => expect(core.ctx.tasks.list()).toEqual([]))

    const done = new Promise<TaskDone>((resolve) => core.ctx.bus.on('task:done', resolve))
    await service.get(HK)
    expect(await done).toMatchObject({ kind: 'profiles', result: { game: HK, measured: true } })
    expect(new Set(seen.get(HK))).toEqual(new Set(['background']))
  })

  it('a « Jeu prêt » that joined a refinement whose world changed meanwhile waits for the one that follows it', async () => {
    let worlds = [world(HK, 'custom', '1.0.0')]
    const fake = serviceWith({ worlds: () => worlds, installed: [HK] })
    const runs = holdRefinements(fake)
    core.lifecycle.windowReady()
    await fake.service.get(HK)
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    const refined = fake.service.refineNow(HK, readyTask().handle)

    // Updated while it is refined: its refinement holds for the version it started with only.
    worlds = [world(HK, 'custom', '1.1.0')]
    core.ctx.bus.emit('worlds:changed', null)
    await new Promise((resolve) => setTimeout(resolve, 20))
    runs[0]?.releaseStale()
    // The refinement its change queued, in the foreground for the run that waits.
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    expect(runs[1]?.priority()).toBe('foreground')
    runs[1]?.release()
    expect(await refined).toMatchObject({ game: HK, measured: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.refine).toHaveBeenCalledTimes(2)
  })

  it('a « Jeu prêt » whose joined refinement fails on a world replaced meanwhile waits for the next one', async () => {
    let worlds = [world(HK, 'custom', '1.0.0')]
    const fake = serviceWith({ worlds: () => worlds, installed: [HK] })
    const runs = holdRefinements(fake)
    core.lifecycle.windowReady()
    await fake.service.get(HK)
    await vi.waitFor(() => expect(runs).toHaveLength(1))
    const refined = fake.service.refineNow(HK, readyTask().handle)
    worlds = [world(HK, 'custom', '1.1.0')]
    core.ctx.bus.emit('worlds:changed', null)
    await new Promise((resolve) => setTimeout(resolve, 20))
    runs[0]?.fail(new AppError('AP_UNKNOWN', undefined, { detail: 'world file replaced' }))
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    runs[1]?.release()
    expect(await refined).toMatchObject({ game: HK, measured: true })
  })

  /**
   * A service on the real profiles whose measurer holds the first measure until released; `effects`
   * tell, at each measure, what changes the count.
   */
  function heldService(effects: () => Effect[]) {
    const held: (() => void)[] = []
    let holding = true
    const measureDoc = (input: MeasureInput): Promise<PlayerMeasure> => {
      const measured = (): Promise<PlayerMeasure> => fakeMeasurer(100, effects()).measureDoc(input)
      if (!holding) return measured()
      holding = false
      return new Promise((resolve) => held.push(() => void measured().then(resolve)))
    }
    const refinements: string[] = []
    core.ctx.bus.on('task:done', ({ kind, taskId }) => {
      if (kind === 'profiles') refinements.push(taskId)
    })
    const service = createProfilesService(core.ctx, {
      profiles: profilesWith({ measureDoc }),
      worlds: { list: () => Promise.resolve([]) },
      worldVersion: () => Promise.resolve(version),
    })
    return { service, held, refinements }
  }

  it('a « Jeu prêt » gets the profiles refined for the world version installed while it waited', async () => {
    // Version 1.0.0 is shorter without races, 2.0.0 with a single stick.
    const { service, held, refinements } = heldService(() => [
      version === '1.0.0' ? ['goal', 'races', -45] : ['sticks', 1, -45],
    ])
    await service.get(ASH)
    await vi.waitFor(() => expect(held).toHaveLength(1))
    const refined = service.refineNow(ASH, readyTask().handle)

    // The world updated by the run while the background refines 1.0.0.
    version = '2.0.0'
    held[0]?.()
    expect(await refined).toMatchObject({ game: ASH, measured: true })
    expect(refinements).toHaveLength(2)
    // What « Jeu prêt » writes: Découverte as refined for 2.0.0, neither 1.0.0's nor the heuristic one.
    const made = await service.profileYaml(ASH, 'discovery', 'Tristan')
    expect(made).toMatchObject({ profile: 'discovery', measured: true })
    expect(sectionOf(made.text, ASH)).toMatchObject({ sticks: 1, goal: 'help_everyone' })
  })

  it('a « Jeu prêt » gets the profiles refined for the option schema generated while it waited', async () => {
    const { service, held, refinements } = heldService(() => [['sticks', 1, -45]])
    await service.get(ASH)
    await vi.waitFor(() => expect(held).toHaveLength(1))
    const refined = service.refineNow(ASH, readyTask().handle)

    // The templates generated by the run since the background started on the site's schema.
    schemas.set(ASH, withDefault(schema(ASH), 'cost_multiplier', 150))
    held[0]?.()
    expect(await refined).toMatchObject({ game: ASH, measured: true })
    expect(refinements).toHaveLength(2)
    const made = await service.profileYaml(ASH, 'discovery', 'Tristan')
    expect(made).toMatchObject({ profile: 'discovery', measured: true })
    expect(sectionOf(made.text, ASH)).toMatchObject({ sticks: 1, cost_multiplier: 150 })
  })

  it('a « Jeu prêt » goes on once the Durée profiles are kept; the difficulty and style ones complete them after', async () => {
    const held: (() => void)[] = []
    const measurer = fakeMeasurer(100, [['shuffle_symbols', false, -50]])
    // The lanes of the measures held: they tell their priority when the measurer picks them.
    const priorities: (MeasurePriority | MeasureLane | undefined)[] = []
    const service = createProfilesService(core.ctx, {
      profiles: profilesWith({
        measureDoc: (input) => {
          if (!/ArchipelaGOAT · (?:Zen|Chaos)$/m.test(input.yamlText)) return measurer.measureDoc(input)
          priorities.push(input.priority)
          return new Promise((resolve) => held.push(() => void measurer.measureDoc(input).then(resolve)))
        },
      }),
      worlds: { list: () => Promise.resolve([]) },
      worldVersion: () => Promise.resolve('1.0.0'),
    })
    const done = new Promise<TaskDone>((resolve) => core.ctx.bus.on('task:done', resolve))
    const refined = await service.refineNow(WITNESS, readyTask().handle)
    // Answered while Zen and Chaos are still measured, in the background now.
    expect(refined.measured).toBe(true)
    expect(profileOf(refined, 'zen').checks).toBeNull()
    await vi.waitFor(() => expect(held).toHaveLength(2))
    expect(core.ctx.tasks.list().filter((task) => task.kind === 'profiles')).toHaveLength(1)
    // Nobody waits for them: back to the background.
    expect(priorities.map(priorityOf)).toEqual(['background', 'background'])
    for (const release of held) release()
    expect(await done).toMatchObject({ kind: 'profiles' })
    expect(profileOf(await service.get(WITNESS), 'zen').checks).toBe(100)
  })

  it('logs a background refinement that fails, without failing anything else', async () => {
    const warn = vi.fn<Logger['warn']>()
    core.ctx.log = { ...core.ctx.log, warn }
    const { service, refine } = serviceWith({ worlds: () => [], installed: [HK] })
    refine.mockRejectedValueOnce(new AppError('AP_ROM_MISSING', { game: HK }))
    const failed = new Promise((resolve) => core.ctx.bus.on('task:failed', resolve))
    await service.get(HK)
    expect(await failed).toMatchObject({ kind: 'profiles', error: { code: 'AP_ROM_MISSING' } })
    expect(warn).toHaveBeenCalledWith('profiles: refinement failed', expect.objectContaining({ game: HK }))
  })
})
