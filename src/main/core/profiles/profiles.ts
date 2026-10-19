// Profiles (spec §3.6): twelve ways to play a game, built from its option schema, in three families.
// Durée: Éclair, Découverte, Standard, Long and Complet turn the options that tell the size
// (balancing's candidates) toward fewer or more checks; Standard is the defaults with death link off.
// Difficulté: Facile and Difficile keep Standard's size and give the difficulty options the easiest or
// the hardest choice they are known to have (never a glitch nor a trick), Facile turning the traps
// off. Style: Zen (no trap), Chaos (more traps), Death Link (the only one with death link
// on), Soirée rapide (Découverte's size, Facile) and Marathon (Complet's size, Difficile). Découverte
// also takes the easiest difficulty and turns the traps off, as it always did.
// They come first from the names and kinds of the options alone (`heuristicProfiles`): only the
// options whose name tells the size are turned then, never a numeric range that does not say what it
// counts (a price, a cap, a multiplier). Then from measures (`refine`, in the background): Standard,
// each of the first twelve size options alone toward fewer and toward more checks (numeric ranges
// included), then each profile once: the Durée ones first, kept for « Jeu prêt », then the difficulty
// and style ones (Death Link has Standard's count). Only the size changes whose measured effect goes
// the right way are kept: Éclair aims at 20 to 30 % of Standard's checks, Découverte at 50 to 60 %,
// Long at 140 to 160 %, Complet takes them all. A profile whose measure fails keeps its error: it is
// not offered, and « Jeu prêt » gives Standard for it. A refined game is kept in `dataRoot/profiles/<file-safe game>.json`
// for its world version and option schema. A profile equal to Standard, or to a profile before it, is
// left out: choosing it gives the profile it equals.
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { TOGGLE_OFF } from '@shared/data/ap-constants'
import { AppError, type AppErrorData } from '@shared/errors'
import { MEASURED_PROFILES, PROFILE_IDS } from '@shared/profiles'
import { applyPreset, docFromSchema } from '@shared/studio-model'
import type {
  GameProfile,
  GameProfiles,
  GameSchema,
  OptionChange,
  OptionSchema,
  PlayerMeasure,
  ProfileCounts,
  ProfileId,
} from '@shared/types'
import type { Templates } from '../ap/templates'
import {
  checkedSchema,
  hasSizeName,
  isCommon,
  sizeCandidates,
  snakeKey,
  variantsToward,
} from '../checks/balance'
import type { MeasureLane, MeasurePriority, Measurer } from '../checks/measure'
import type { CoreContext } from '../context'
import { readJsonSync } from '../json-file'
import { writeFileAtomic } from '../system/fsx'
import type { TaskHandle } from '../tasks'
import { compactKey } from '../worlds/catalog'
import { fileSafeName } from '../yaml/template-parser'
import { validatePlayerDocs } from '../yaml/validate'
import { renderPlayerYaml } from '../yaml/writer'

/** The names the YAML's description gives the profiles (`ArchipelaGOAT · Découverte`). */
const PROFILE_NAMES: Record<ProfileId, string> = {
  flash: 'Éclair',
  discovery: 'Découverte',
  standard: 'Standard',
  long: 'Long',
  complete: 'Complet',
  easy: 'Facile',
  hard: 'Difficile',
  zen: 'Zen',
  chaos: 'Chaos',
  deathlink: 'Death Link',
  quick: 'Soirée rapide',
  marathon: 'Marathon',
}
/**
 * The order a profile is compared in to tell whether it equals another one: Standard, Découverte and
 * Complet first (Éclair that cannot go under Découverte is Découverte), then the other sizes, Zen
 * before Facile (a Facile that only turns the traps off is Zen), the rest. A profile equal to one
 * before it is left out, for that one.
 */
const DEDUPE_ORDER: readonly ProfileId[] = [
  'standard',
  'discovery',
  'complete',
  'flash',
  'long',
  'zen',
  'easy',
  'hard',
  'chaos',
  'deathlink',
  'quick',
  'marathon',
]
/** The profiles whose size options go toward fewer checks, and those toward more. */
const FEWER: ReadonlySet<ProfileId> = new Set<ProfileId>(['flash', 'discovery', 'quick'])
const MORE: ReadonlySet<ProfileId> = new Set<ProfileId>(['long', 'complete', 'marathon'])
/** The share of Standard's checks a profile aims at once refined, among the size changes measured alone. */
export const AIMS = {
  flash: { min: 0.2, max: 0.3 },
  discovery: { min: 0.5, max: 0.6 },
  long: { min: 1.4, max: 1.6 },
} as const satisfies Partial<Record<ProfileId, Share>>
/**
 * Before they are measured, Éclair and Long are kept even when they equal another profile (Découverte,
 * Complet): the measures make them differ, and « Jeu prêt » waits for them.
 */
const AIMED: ReadonlySet<ProfileId> = new Set<ProfileId>(['flash', 'long'])
/** The name of a YAML when the settings have none: Archipelago numbers the players. */
const DEFAULT_NAME = 'Player{number}'
/** The size options measured alone when a game is refined. */
const MAX_CANDIDATES = 12
/** Where the bar of a refinement stands once every measure is done. */
const MEASURED_PERCENT = 95

/** The choices Facile (and Découverte) gives a difficulty option, the first one it has (spec §3.6). */
const EASY_CHOICES = ['easy', 'casual', 'beginner', 'normal', 'none', 'off', 'no_glitches', 'vanilla']
/** The choices Difficile gives a difficulty option, the first one it has: the hardest known. */
const HARD_CHOICES = [
  'nightmare',
  'hell',
  'insane',
  'extreme',
  'master',
  'very_hard',
  'expert',
  'hard',
  'difficult',
]
/**
 * The difficulty options, on snake_case keys: `*difficulty*`, `logic*`, `*glitch*`, `*trick*`, and the
 * few combat and item pool settings worlds name alike (`fight_logic`, `enemy_health`, `item_pool`…).
 */
const DIFFICULTY_NAMES: readonly RegExp[] = [
  /difficulty/,
  /^logic/,
  /glitch/,
  /trick/,
  /(?:^|_)(?:fight|combat)_logic$/,
  /^enemy_(?:health|damage)$/,
  /^item_(?:pool|functionality)$/,
]
/** The options whose harder choices turn on glitches or tricks: Difficile never touches them. */
const GLITCH_NAME = /glitch|trick/
/**
 * The options Difficile moves: a `*difficulty*`, `enemy_*` or item pool option, or a combat logic.
 * Any other option about logic is left alone: a harder logic is tricks in many worlds (A Hat in
 * Time's logic_difficulty, The Messenger's logic_level, Celeste's logic_difficulty).
 */
const HARD_NAMES: readonly RegExp[] = [/difficulty/, /^enemy_/, /^item_(?:pool|functionality)$/]
const COMBAT_LOGIC = /(?:^|_)(?:fight|combat)_logic$/
/** The trap options Chaos leaves alone: how hard a trap hits or lasts, and links to other players. */
const TRAP_INTENSITY = /_(?:increase|duration|strength|intensity|damage)(?:_|$)|link/
/** The trap ranges Chaos takes to their most: a share of the items. Other counts go halfway there. */
const TRAP_SHARE = /percentage|chance|rate/
/** A choice that leaves the logic: glitches (not `glitchless`), tricks, no logic, out of logic. */
const GLITCH_CHOICE = /glitch(?!less)|trick|no_logic|out_of_logic|^ool$|sequence_break/
const TRAP_NAME = /trap/
/** The choices of a trap option that turn the traps off, besides `off` and the like. */
const NO_TRAP_CHOICES = ['no_traps', 'no_trap', 'notraps']
/** The choices Chaos gives a trap option, the first one it has: the most traps. */
const CHAOS_CHOICES = ['onslaught', 'nightmare', 'extreme', 'mayhem', 'chaos', 'many', 'hell', 'insane']
const DEATH_LINK = 'death_link'

/** A share of Standard's checks: [min, max] × them. */
export interface Share {
  min: number
  max: number
}

// --- the changes of each profile ---------------------------------------------------------------------

const isRangeKind = (option: OptionSchema): boolean =>
  option.kind === 'range' || option.kind === 'named-range'

const isChoiceKind = (option: OptionSchema): boolean =>
  option.kind === 'choice' || option.kind === 'text-choice'

const sameValue = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string'
    ? a.toLowerCase() === b.toLowerCase()
    : isDeepStrictEqual(a, b)

/** The choice of `option` named `name`, whatever its case; undefined if none. */
const choiceNamed = (option: OptionSchema, name: string): string | undefined =>
  option.choices.find((choice) => choice.toLowerCase() === name)

/** The value that turns `option` off: false, 0, or its `off` (or `none`…) choice; undefined if none. */
function offValue(option: OptionSchema): unknown {
  if (option.kind === 'toggle') return false
  if (isRangeKind(option)) {
    const { range } = option
    const zero =
      (range !== null && range.min <= 0 && range.max >= 0) || Object.values(option.specialNames).includes(0)
    return zero ? 0 : undefined
  }
  if (isChoiceKind(option)) return option.choices.find((choice) => TOGGLE_OFF.has(choice.toLowerCase()))
  return undefined
}

/** The value that turns `option` on: true, or its `on` (`true`) choice; undefined if none. */
function onValue(option: OptionSchema): unknown {
  if (option.kind === 'toggle') return true
  if (isChoiceKind(option)) return choiceNamed(option, 'on') ?? choiceNamed(option, 'true')
  return undefined
}

/** The value that turns a trap option off: its off value, else a `no_traps` choice; undefined if none. */
function trapOffValue(option: OptionSchema): unknown {
  const off = offValue(option)
  if (off !== undefined || !isChoiceKind(option)) return off
  return firstKnown(option, NO_TRAP_CHOICES)
}

/**
 * The value that gives a trap option the most traps (Chaos): on for a toggle, the top of a range of a
 * share (percentage, chance, rate) and halfway from the default to the top for a count, the first of
 * CHAOS_CHOICES it has, else the last choice of one that can be turned off (a scale of amounts).
 * Undefined for how hard or long a trap hits, a link to other players, and anything else (a list, a
 * dict, a choice of what traps look like).
 */
function trapMaxValue(option: OptionSchema): unknown {
  const name = snakeKey(option.key)
  if (TRAP_INTENSITY.test(name)) return undefined
  if (option.kind === 'toggle') return true
  if (isRangeKind(option)) {
    const max = option.range?.max
    if (max === undefined || TRAP_SHARE.test(name)) return max
    // A count of traps: halfway from the default to the most.
    return typeof option.default === 'number' ? Math.round((option.default + max) / 2) : undefined
  }
  if (!isChoiceKind(option)) return undefined
  return (
    firstKnown(option, CHAOS_CHOICES) ??
    (trapOffValue(option) === undefined ? undefined : option.choices.at(-1))
  )
}

/**
 * The first of `names` that `option` has and `allowed` lets through: a choice, or the number of a
 * special name of a range; undefined when it has none of them.
 */
function firstKnown(
  option: OptionSchema,
  names: readonly string[],
  allowed: (name: string) => boolean = () => true,
): unknown {
  for (const name of names) {
    if (!allowed(name)) continue
    if (isRangeKind(option)) {
      if (Object.hasOwn(option.specialNames, name)) return option.specialNames[name]
    } else if (isChoiceKind(option)) {
      const found = choiceNamed(option, name)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/**
 * The easiest choice Facile knows that `option` has, in the order of EASY_CHOICES (off for a toggle,
 * the number of a special name for a range); undefined when it has none of them.
 */
function easiestValue(option: OptionSchema): unknown {
  return option.kind === 'toggle' ? false : firstKnown(option, EASY_CHOICES)
}

/**
 * The hardest choice Difficile knows that `option` has, in the order of HARD_CHOICES, never one that
 * leaves the logic. Undefined, and the option stays at its default, for a toggle (on is not known to
 * be harder), an option about glitches or tricks (its harder choices turn them on), an option about
 * logic but a combat logic (HARD_NAMES), or one with none of them.
 */
function hardestValue(option: OptionSchema): unknown {
  const name = snakeKey(option.key)
  if (option.kind === 'toggle' || GLITCH_NAME.test(name)) return undefined
  const moved = name.includes('logic') ? COMBAT_LOGIC.test(name) : HARD_NAMES.some((one) => one.test(name))
  if (!moved) return undefined
  return firstKnown(option, HARD_CHOICES, (name) => !GLITCH_CHOICE.test(name))
}

/** True when Archipelago takes `value` for the option `key` (validatePlayerDocs finds no error). */
function isValid(schema: GameSchema, key: string, value: unknown): boolean {
  const doc = { name: DEFAULT_NAME, game: schema.game, [schema.game]: { [key]: value } }
  const [player] = validatePlayerDocs([doc], 'Player.yaml', {
    installedGames: new Map([[schema.game, { worldVersion: null }]]),
    apVersion: '',
    schemaFor: (game) => (game === schema.game ? schema : undefined),
    allowQuantity: false,
    plandoEnabled: [],
  })
  return player !== undefined && !player.issues.some((issue) => issue.severity === 'error')
}

/** What the profiles may change of one option. */
interface Planned {
  key: string
  /** The change of each profile that changes the option. */
  changes: Partial<Record<ProfileId, OptionChange>>
  /**
   * For a size option, whether its name tells the size (`named`) or it is a numeric range that does
   * not say what it counts (`range`): refinement keeps either only when measured the right way, and
   * the heuristic profiles turn only the named ones. Null for death link, a trap, a difficulty.
   */
  size: 'named' | 'range' | null
}

/**
 * The value each profile gives an option that is not for the size: death link (on in Death Link only,
 * off everywhere else), a trap, a difficulty. Null for any other option; empty for a common one, which
 * no profile touches.
 */
function styleValues(option: OptionSchema): Partial<Record<ProfileId, unknown>> | null {
  const name = snakeKey(option.key)
  if (name === DEATH_LINK) {
    const off = offValue(option)
    return Object.fromEntries(PROFILE_IDS.map((id) => [id, id === 'deathlink' ? onValue(option) : off]))
  }
  if (isCommon(name)) return {}
  const difficulty = DIFFICULTY_NAMES.some((pattern) => pattern.test(name))
  if (TRAP_NAME.test(name)) {
    const easiest = difficulty ? easiestValue(option) : undefined
    const off = trapOffValue(option) ?? easiest
    return {
      // Découverte as it always was: off, else the easiest choice of a trap difficulty.
      discovery: offValue(option) ?? easiest,
      easy: off,
      quick: off,
      zen: trapOffValue(option),
      chaos: trapMaxValue(option),
    }
  }
  if (difficulty) {
    const easiest = easiestValue(option)
    const hardest = hardestValue(option)
    return { discovery: easiest, easy: easiest, quick: easiest, hard: hardest, marathon: hardest }
  }
  return null
}

/** What the profiles may change, option by option in the schema's order. */
function planOf(schema: GameSchema): Planned[] {
  const size = new Set(sizeCandidates(schema).map((option) => option.key))
  return schema.groups
    .flatMap((group) => group.options)
    .flatMap((option): Planned[] => {
      // Only a valid value of the schema, and only when it is not the default already.
      const change = (to: unknown): OptionChange | undefined =>
        to === undefined || sameValue(option.default, to) || !isValid(schema, option.key, to)
          ? undefined
          : { key: option.key, from: option.default, to }
      const planned = (values: Partial<Record<ProfileId, unknown>>, kind: Planned['size']): Planned[] => {
        const made = PROFILE_IDS.flatMap((id): [ProfileId, OptionChange][] => {
          const one = Object.hasOwn(values, id) ? change(values[id]) : undefined
          return one === undefined ? [] : [[id, one]]
        })
        return made.length === 0 ? [] : [{ key: option.key, changes: Object.fromEntries(made), size: kind }]
      }
      const style = styleValues(option)
      if (style !== null) return planned(style, null)
      if (!size.has(option.key)) return []
      const fewer: unknown = variantsToward(option, option.default, 'fewer')[0]
      const more: unknown = variantsToward(option, option.default, 'more')[0]
      const values: Partial<Record<ProfileId, unknown>> = {}
      for (const id of FEWER) values[id] = fewer
      for (const id of MORE) values[id] = more
      return planned(values, hasSizeName(option.key) ? 'named' : 'range')
    })
}

/** The changes of each profile: those of `plan` that `keeps`, in the schema's order. */
function changesOf(
  plan: readonly Planned[],
  keeps: (planned: Planned, id: ProfileId) => boolean,
): Record<ProfileId, OptionChange[]> {
  const of = (id: ProfileId): OptionChange[] =>
    plan.flatMap((planned) => {
      const change = planned.changes[id]
      return change !== undefined && keeps(planned, id) ? [change] : []
    })
  return Object.fromEntries(PROFILE_IDS.map((id) => [id, of(id)])) as Record<ProfileId, OptionChange[]>
}

/**
 * The profiles left out, each with the profile it equals: in DEDUPE_ORDER, a profile with the same
 * changes as Standard or as one kept before it (the changes are in the schema's order in each).
 * Unmeasured, Éclair and Long are left out only for being Standard's twins, and a profile is compared
 * only with those of its kind (MEASURED_PROFILES or not), Standard being of both.
 */
function equalsOf(changes: Record<ProfileId, OptionChange[]>, measured: boolean): Map<ProfileId, ProfileId> {
  const kept: ProfileId[] = []
  const equals = new Map<ProfileId, ProfileId>()
  for (const id of DEDUPE_ORDER) {
    // Unmeasured, a profile made from the option names alone is never another one's twin for a
    // profile whose size comes from measures, nor the reverse: « Jeu prêt » waits for the latter only.
    const sameKind = (one: ProfileId): boolean =>
      one === 'standard' || MEASURED_PROFILES.has(one) === MEASURED_PROFILES.has(id)
    const among = measured
      ? kept
      : AIMED.has(id)
        ? kept.filter((one) => one === 'standard')
        : kept.filter(sameKind)
    const twin = among.find((one) => isDeepStrictEqual(changes[one], changes[id]))
    if (twin === undefined) kept.push(id)
    else equals.set(id, twin)
  }
  return equals
}

/** The profiles, Standard always there and each other one only when it differs from those before it. */
function assemble(
  game: string,
  changes: Record<ProfileId, OptionChange[]>,
  measures: Partial<Record<ProfileId, PlayerMeasure>>,
  measured: boolean,
): GameProfiles {
  const equals = equalsOf(changes, measured)
  const profiles = PROFILE_IDS.filter((id) => !equals.has(id)).map((id): GameProfile => {
    const error = measures[id]?.error ?? null
    return {
      id,
      changes: changes[id],
      checks: measures[id]?.checks ?? null,
      range: measures[id]?.range ?? null,
      ...(error === null ? {} : { error }),
    }
  })
  return { game, profiles, measured, equals: Object.fromEntries(equals) }
}

/**
 * The profiles of `schema`'s game from the names and kinds of its options alone, none measured: the
 * options whose name tells the size toward fewer checks (Éclair, Découverte, Soirée rapide) or more
 * (Long, Complet, Marathon), the difficulty, trap and death link options as each profile wants them.
 */
export function heuristicProfiles(schema: GameSchema): GameProfiles {
  const changes = changesOf(planOf(schema), (planned) => planned.size !== 'range')
  return assemble(schema.game, changes, {}, false)
}

/** A size change measured alone over Standard: the checks it gives. */
export interface Single {
  change: OptionChange
  checks: number
}

/**
 * The changes of `useful` that bring `base` checks into `share` of them, as their measures add up:
 * the biggest effect first, none that would overshoot (under its `min` toward fewer checks, over its
 * `max` toward more), until the count is in. When they cannot get it there, as close as they can.
 */
export function aim(useful: readonly Single[], base: number, share: Share): Set<string> {
  const low = base * share.min
  const high = base * share.max
  const fewer = share.max <= 1
  let expected = base
  const chosen = new Set<string>()
  const biggest = [...useful].sort((a, b) => Math.abs(b.checks - base) - Math.abs(a.checks - base))
  for (const { change, checks } of biggest) {
    if (fewer ? expected <= high : expected >= low) break
    const next = expected + checks - base
    if (fewer ? next >= low : next <= high) {
      chosen.add(change.key)
      expected = next
    }
  }
  return chosen
}

/** Every value once settled; then the first rejection, if any (a cancelled task). */
async function settleAll<T>(promises: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(promises)
  return settled.map((result) => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

const errorOf = (data: AppErrorData): AppError =>
  new AppError(data.code, data.params, {
    ...(data.detail === undefined ? {} : { detail: data.detail }),
    ...(data.logPath === undefined ? {} : { logPath: data.logPath }),
  })

// --- the kept profiles -----------------------------------------------------------------------------------

/** The version of what is kept: 1 had three profiles only, and is refined again. */
export const KEPT_VERSION = 2

const profileIdSchema = z.enum(PROFILE_IDS as [ProfileId, ...ProfileId[]])

/** `dataRoot/profiles/<file-safe game>.json`. A file that does not have this shape is as good as none. */
const keptSchema = z.object({
  version: z.literal(KEPT_VERSION),
  game: z.string(),
  worldVersion: z.string().nullable(),
  schemaHash: z.string(),
  refinedAt: z.string(),
  profiles: z.array(
    z.object({
      id: profileIdSchema,
      changes: z.array(z.object({ key: z.string(), from: z.unknown(), to: z.unknown() })),
      checks: z.number().int().nonnegative().nullable(),
      range: z.tuple([z.number(), z.number()]).nullable(),
      error: z
        .custom<AppErrorData>(
          (value) =>
            typeof value === 'object' &&
            value !== null &&
            typeof (value as { code?: unknown }).code === 'string',
        )
        .nullable()
        .optional(),
    }),
  ),
  /** Each profile left out → the profile it equals. */
  equals: z.partialRecord(profileIdSchema, profileIdSchema),
})
type Kept = z.infer<typeof keptSchema>

/** What a kept refinement holds for: a world version and an option schema. */
interface Key {
  schema: GameSchema
  worldVersion: string | null
  schemaHash: string
}

/** The options of a schema, which the profiles are made of (not its presets nor where it was read). */
const hashOf = (schema: GameSchema): string =>
  createHash('sha256')
    .update(JSON.stringify([schema.game, schema.groups]))
    .digest('hex')

const profilesOf = (kept: Kept): GameProfiles => ({
  game: kept.game,
  measured: true,
  profiles: kept.profiles.map(({ id, changes, checks, range, error }) => ({
    id,
    changes: changes.map(({ key, from, to }) => ({ key, from, to })),
    checks,
    range,
    ...(error === null || error === undefined ? {} : { error }),
  })),
  equals: { ...kept.equals },
})

/**
 * The profile `id` delivers among `profiles`: itself, else the profile it was left out for (Standard
 * when the profiles do not say).
 */
function profileFor(profiles: GameProfiles, id: ProfileId): GameProfile | undefined {
  const find = (one: ProfileId): GameProfile | undefined =>
    profiles.profiles.find((profile) => profile.id === one)
  return find(id) ?? find(profiles.equals?.[id] ?? 'standard') ?? find('standard')
}

/** The counts known of the profiles; null when none is. */
function countsOf(kept: Kept): ProfileCounts | null {
  const counts: ProfileCounts = {}
  for (const { id, checks } of kept.profiles) if (checks !== null) counts[id] = checks
  return Object.keys(counts).length > 0 ? counts : null
}

// --- the profiles ------------------------------------------------------------------------------------------

export interface Profiles {
  /**
   * The game's profiles: refined when a refinement is kept for its world version and option schema,
   * else the heuristic ones. CHECKS_NO_SCHEMA for a game without an option schema.
   */
  get(game: string): Promise<GameProfiles>
  /**
   * Measures the game's profiles (task stages `prepare`, `generate` with the measures `done` /
   * `total`, `done`) and keeps them; the kept ones when they still hold. Rejects with the error of
   * Standard's measure (AP_ROM_MISSING, AP_NOT_INSTALLED…): nothing is kept then. A size option whose
   * measure fails is left out; a profile whose measure fails keeps the error (`error`). The Durée
   * profiles (and Soirée rapide, Marathon) are measured and kept first, then given to `onKept`: what
   * « Jeu prêt » waits for. The difficulty and style profiles are measured after, and kept with them
   * (Death Link has Standard's count: death link changes no location). `checks:changed` tells the
   * renderer the counts changed, each time. Its measures wait with `priority`: background by
   * default, since nobody waits for it.
   */
  refine(
    game: string,
    task: TaskHandle,
    priority?: MeasurePriority | MeasureLane,
    onKept?: (profiles: GameProfiles) => void,
  ): Promise<GameProfiles>
  /**
   * The player YAML of a profile: `name` (the player's, else `Player{number}`), `description:
   * ArchipelaGOAT · <profile>`, `game`, then every option of the game at its default with the
   * profile's changes. A profile left out writes the options of the profile it equals.
   */
  yamlFor(game: string, profile: ProfileId, playerName: string): Promise<string>
  /**
   * The player YAML of a profile with what it was made from, read at once: the profile written, the
   * one it equals (under that one's own name) for a profile left out (Ruling 26), Standard for one
   * whose measure failed (`unavailable`), and whether the game's profiles are refined for its world
   * version and option schema now.
   */
  profileYaml(game: string, profile: ProfileId, playerName: string): Promise<ProfileYaml>
  /**
   * The checks of each refined profile of the games asked, from what is kept (nothing is measured),
   * for the world versions installed now; a name that differs only in accents, case or punctuation is
   * the same game. Null for a game without them.
   */
  cachedCounts(games: readonly string[]): Promise<Map<string, ProfileCounts | null>>
}

/** A profile's YAML (`Profiles.profileYaml`). */
export interface ProfileYaml {
  /** The profile written. */
  profile: ProfileId
  /** Refined; false: made from the option names alone. */
  measured: boolean
  /** The profile asked (or the one it equals) does not generate with this game: Standard is written. */
  unavailable: boolean
  text: string
}

export interface ProfilesDeps {
  templates: Pick<Templates, 'getSchema'>
  measurer: Pick<Measurer, 'measureDoc'>
  /** The version of the world Archipelago loads for the game (its own for a core world); null: none. */
  worldVersion: (game: string) => Promise<string | null>
}

export function createProfiles(ctx: CoreContext, deps: ProfilesDeps): Profiles {
  const dir = path.join(ctx.platform.paths.dataRoot, 'profiles')
  const fileNameOf = (game: string): string => `${fileSafeName(game)}.json`

  /** File name → what it keeps, read from disk once, then kept up to date by `refine`. */
  let kept: Map<string, Kept> | null = null
  function keptProfiles(): Map<string, Kept> {
    if (kept === null) {
      kept = new Map()
      let names: string[] = []
      try {
        names = readdirSync(dir).filter((name) => name.endsWith('.json'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ctx.log.warn('profiles: cannot list', error)
      }
      for (const name of names) {
        const saved = keptSchema.safeParse(readJsonSync(path.join(dir, name)))
        if (saved.success) kept.set(name, saved.data)
      }
    }
    return kept
  }

  /** What `game`'s profiles depend on now. CHECKS_NO_SCHEMA for a game without an option schema. */
  async function keyOf(game: string): Promise<Key> {
    const schema = await checkedSchema(deps.templates, game)
    return { schema, worldVersion: await deps.worldVersion(game), schemaHash: hashOf(schema) }
  }

  /** The refinement kept for `game` when it holds for `key`. */
  function keptFor(game: string, key: Key): GameProfiles | null {
    const found = keptProfiles().get(fileNameOf(game))
    const holds =
      found?.game === game && found.worldVersion === key.worldVersion && found.schemaHash === key.schemaHash
    return found && holds ? profilesOf(found) : null
  }

  /** `game`'s profiles now, and what they depend on. */
  async function current(game: string): Promise<{ key: Key; profiles: GameProfiles }> {
    const key = await keyOf(game)
    return { key, profiles: keptFor(game, key) ?? heuristicProfiles(key.schema) }
  }

  /** The YAML of a profile's changes over the defaults. */
  function yamlOf(
    schema: GameSchema,
    changes: readonly OptionChange[],
    id: ProfileId,
    player: string,
  ): string {
    const name = player.trim() === '' ? DEFAULT_NAME : player
    const base = { ...docFromSchema(schema, name), description: `ArchipelaGOAT · ${PROFILE_NAMES[id]}` }
    const doc = applyPreset(base, Object.fromEntries(changes.map((change) => [change.key, change.to])))
    return renderPlayerYaml(doc, schema)
  }

  async function keep(key: Key, profiles: GameProfiles): Promise<void> {
    const entry: Kept = {
      version: KEPT_VERSION,
      game: profiles.game,
      worldVersion: key.worldVersion,
      schemaHash: key.schemaHash,
      refinedAt: new Date().toISOString(),
      profiles: profiles.profiles,
      equals: profiles.equals ?? {},
    }
    const name = fileNameOf(profiles.game)
    await writeFileAtomic(path.join(dir, name), JSON.stringify(entry))
    keptProfiles().set(name, entry)
    ctx.bus.emit('checks:changed', null)
  }

  return {
    async get(game) {
      return (await current(game)).profiles
    },

    async refine(game, task, priority = 'background', onKept) {
      task.progress('prepare', 0)
      const key = await keyOf(game)
      const already = keptFor(game, key)
      if (already) {
        onKept?.(already)
        task.progress('done', 100)
        return already
      }
      const { schema } = key
      const plan = planOf(schema)
      const { standard: standardChanges } = changesOf(plan, () => true)
      // The size options in balancing's order (named first), each toward fewer and toward more checks.
      const sized = new Map(plan.filter((planned) => planned.size !== null).map((one) => [one.key, one]))
      const singles = sizeCandidates(schema)
        .flatMap((option) => sized.get(option.key) ?? [])
        .slice(0, MAX_CANDIDATES)
        .flatMap(({ changes }) =>
          [changes.discovery, changes.complete].flatMap((change, i) =>
            change === undefined ? [] : [{ change, toFewer: i === 0 }],
          ),
        )

      // Standard, each single change over it, then each profile that differs from those before it
      // (as many as there are profiles at most, until they are known).
      let total = 1 + singles.length + (PROFILE_IDS.length - 1)
      let done = 0
      const measure = async (over: readonly OptionChange[], id: ProfileId): Promise<PlayerMeasure> => {
        const yamlText = yamlOf(schema, over, id, '')
        const measured = await deps.measurer.measureDoc({ sessionId: null, game, yamlText, task, priority })
        done++
        task.progress('generate', Math.round((MEASURED_PERCENT * done) / total), { done, total })
        return measured
      }
      task.progress('generate', 0, { done, total })
      const standard = await measure(standardChanges, 'standard')
      if (standard.error !== null) throw errorOf(standard.error)
      const base = standard.checks
      if (base === null) throw new AppError('AP_UNKNOWN', undefined, { detail: 'no count for Standard' })

      const counts = await settleAll(
        singles.map(({ change }) => measure([...standardChanges, change], 'standard')),
      )
      const useful = singles.flatMap(({ change, toFewer }, i) => {
        const { checks, error } = counts[i] ?? { checks: null, error: null }
        if (error !== null) {
          ctx.log.debug('profiles: a size option could not be measured', {
            game,
            key: change.key,
            code: error.code,
          })
        }
        if (checks === null || error !== null) return []
        return (toFewer ? checks < base : checks > base) ? [{ change, toFewer, checks }] : []
      })
      const lowering = useful.filter((single) => single.toFewer)
      const raising = useful.filter((single) => !single.toFewer)
      const discovery = aim(lowering, base, AIMS.discovery)
      const complete = new Set(raising.map((single) => single.change.key))
      // The size changes each profile keeps; the others (death link, difficulty, traps) stay as they are.
      const sizes: Partial<Record<ProfileId, ReadonlySet<string>>> = {
        flash: aim(lowering, base, AIMS.flash),
        discovery,
        quick: discovery,
        long: aim(raising, base, AIMS.long),
        complete,
        marathon: complete,
      }
      const refined = changesOf(
        plan,
        (planned, id) => planned.size === null || sizes[id]?.has(planned.key) === true,
      )

      // Each profile kept measured once: the Durée ones (what « Jeu prêt » waits for), kept, then the
      // difficulty and style ones. Death Link has Standard's count: death link changes no location.
      const equals = equalsOf(refined, true)
      const others = PROFILE_IDS.filter((id) => id !== 'standard' && id !== 'deathlink' && !equals.has(id))
      const first = others.filter((id) => MEASURED_PROFILES.has(id))
      const later = others.filter((id) => !MEASURED_PROFILES.has(id))
      total = done + others.length
      const measures: Partial<Record<ProfileId, PlayerMeasure>> = { standard, deathlink: standard }
      const measureAll = async (ids: readonly ProfileId[]): Promise<void> => {
        const finals = await settleAll(ids.map((id) => measure(refined[id], id)))
        ids.forEach((id, i) => {
          const final = finals[i]
          if (final?.error) {
            ctx.log.debug('profiles: a profile could not be measured', { game, id, code: final.error.code })
          }
          measures[id] = final
        })
      }
      await measureAll(first)
      const lengths = assemble(game, refined, measures, true)
      await keep(key, lengths)
      onKept?.(lengths)

      await measureAll(later)
      const profiles = assemble(game, refined, measures, true)
      if (later.length > 0) await keep(key, profiles)
      task.progress('done', 100)
      return profiles
    },

    async yamlFor(game, profile, playerName) {
      const { key, profiles } = await current(game)
      return yamlOf(key.schema, profileFor(profiles, profile)?.changes ?? [], profile, playerName)
    },

    async profileYaml(game, profile, playerName) {
      const { key, profiles } = await current(game)
      const found = profileFor(profiles, profile)
      // A profile that does not generate with this game: Standard instead, said.
      const unavailable = found?.error !== undefined && found.error !== null
      const made = unavailable ? profileFor(profiles, 'standard') : found
      const id = made?.id ?? 'standard'
      const text = yamlOf(key.schema, made?.changes ?? [], id, playerName)
      return { profile: id, measured: profiles.measured, unavailable, text }
    },

    async cachedCounts(games) {
      const all = [...keptProfiles().values()]
      const byCompactKey = new Map(all.map((entry) => [compactKey(entry.game), entry]))
      const counts = new Map<string, ProfileCounts | null>()
      for (const game of games) {
        const entry = all.find((one) => one.game === game) ?? byCompactKey.get(compactKey(game))
        const holds = entry !== undefined && (await deps.worldVersion(entry.game)) === entry.worldVersion
        counts.set(game, entry && holds ? countsOf(entry) : null)
      }
      return counts
    },
  }
}
