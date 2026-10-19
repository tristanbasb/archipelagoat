// The profiles of a game (spec §3.6): twelve ways to play it, in three families, the same for the
// main process (which builds them) and the renderer (which shows them grouped).
import type { ProfileId } from './types'

/** The families of profiles, in the order they show. */
export type ProfileFamily = 'duration' | 'difficulty' | 'style'

/**
 * Each family's profiles, in the order they show: Durée (size of the game), Difficulté (Standard's
 * size, another difficulty) and Style (traps, death link, and the two that mix size and difficulty).
 */
export const PROFILE_FAMILIES: readonly { family: ProfileFamily; ids: readonly ProfileId[] }[] = [
  { family: 'duration', ids: ['flash', 'discovery', 'standard', 'long', 'complete'] },
  { family: 'difficulty', ids: ['easy', 'hard'] },
  { family: 'style', ids: ['zen', 'chaos', 'deathlink', 'quick', 'marathon'] },
]

/** Every profile, in the order they show. */
export const PROFILE_IDS: readonly ProfileId[] = PROFILE_FAMILIES.flatMap(({ ids }) => ids)

/** The profiles of the Durée family, whose counts the catalog cards sum up as a range. */
export const DURATION_PROFILES: readonly ProfileId[] = PROFILE_FAMILIES[0]?.ids ?? []

/**
 * The profiles whose size changes come from measures (the refinement): « Jeu prêt » waits for the
 * game's refinement before it writes one of them (Ruling 34). The others are made from the option
 * names alone; only their checks come from the refinement.
 */
export const MEASURED_PROFILES: ReadonlySet<ProfileId> = new Set<ProfileId>([
  'flash',
  'discovery',
  'long',
  'complete',
  'quick',
  'marathon',
])
