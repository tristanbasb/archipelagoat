// The release of a world only the wiki lists (spec §3.9): its page links to a GitHub repository, asked
// when the world is installed and never in advance (anonymous GitHub allows 60 requests an hour, and
// the catalog lists hundreds of such worlds). The APWorld is picked among the assets by name, its
// digest kept as the sha256 the download is checked against. A world is code: whatever leaves a doubt
// about which game a file is for is refused, and whatever is unusual is said on the trust screen.
import { z } from 'zod'
import type { IssueCode } from '@shared/codes'
import { AppError } from '@shared/errors'
import type { ReleaseAsset } from '@shared/types'
import {
  GITHUB_API,
  isRepoName,
  parseAssets,
  releaseSchema,
  unexpectedAnswer,
  versionOfTag,
} from '../ap/releases'
import type { Http } from '../context'
import { compactKey } from './catalog'
import { matchesQuery, parseGithubLink } from './github-link'

export interface WikiRelease {
  /** The tag, without a leading `v` (the branch, for a file kept in the repository). */
  version: string
  url: string
  /** GitHub's digest of the asset; null when it has none. */
  sha256: string | null
  /** The asset is a zip that should hold the APWorld. */
  zip?: true
  /** What is unusual about this release, for the trust screen. */
  warnings?: IssueCode[]
}

/** `resolveWikiRelease` with its Http bound. */
export type WikiReleaseResolver = (repo: string, game: string, pageUrl: string) => Promise<WikiRelease>

const anyReleaseSchema = releaseSchema.pick({ tag_name: true, assets: true }).extend({
  name: z.string().nullish(),
  prerelease: z.boolean().optional(),
  draft: z.boolean().optional(),
})

interface Release {
  tag: string
  name: string
  prerelease: boolean
  draft: boolean
  assets: ReleaseAsset[]
}

const APWORLD = /\.apworld$/i
const ZIP = /\.zip$/i
/** A bigger zip is a whole game or a mod: the player opens its page. */
const MAX_ZIP_BYTES = 100 * 1024 * 1024
/** The releases looked at behind the latest one, and those a search goes through. */
const RECENT_RELEASES = 30
const SEARCHED_RELEASES = 100

const apworldsOf = (assets: readonly ReleaseAsset[]): ReleaseAsset[] =>
  assets.filter((asset) => APWORLD.test(asset.name))

/** The APWorld of the release: the only one, else the only one named after the game. */
function pickApworld(assets: readonly ReleaseAsset[], game: string): ReleaseAsset | 'none' | 'ambiguous' {
  const apworlds = apworldsOf(assets)
  if (apworlds.length === 0) return 'none'
  // A repository may hold several games (a fork of Archipelago): the file name tells them apart.
  const matches =
    apworlds.length === 1
      ? apworlds
      : apworlds.filter((asset) => compactKey(asset.name.replace(APWORLD, '')) === compactKey(game))
  const [only] = matches
  return matches.length === 1 && only ? only : 'ambiguous'
}

/** The world a file name tells, its version left out: `dungeon_clawler_1.0.3.apworld` → `dungeonclawler`. */
const worldOf = (asset: ReleaseAsset): string =>
  compactKey(asset.name.replace(APWORLD, '').replace(/[-_ .]v?\d+[._]\d.*$/i, ''))

/**
 * The APWorld of the most recent of `releases` that has one. When they hold more than one world, the
 * latest is not known to be the game's: only a file named after it is taken.
 */
function pickAmong(
  releases: readonly Release[],
  game: string,
): { release: Release; asset: ReleaseAsset } | 'none' | 'ambiguous' {
  const worlds = new Set(releases.flatMap((release) => apworldsOf(release.assets).map(worldOf)))
  if (worlds.size === 0) return 'none'
  for (const release of releases) {
    const apworlds = apworldsOf(release.assets)
    const matches =
      worlds.size === 1 ? apworlds : apworlds.filter((asset) => worldOf(asset) === compactKey(game))
    const [asset] = matches
    if (matches.length > 1) return 'ambiguous'
    if (asset) return { release, asset }
  }
  return 'ambiguous'
}

/** The zip of the release that should hold its APWorld: the only one, else the only one that says so. */
function pickZip(assets: readonly ReleaseAsset[]): ReleaseAsset | null {
  const zips = assets.filter((asset) => ZIP.test(asset.name))
  const matches = zips.length === 1 ? zips : zips.filter((asset) => /ap[-_ ]?world/i.test(asset.name))
  const [only] = matches
  return matches.length === 1 && only && only.size <= MAX_ZIP_BYTES ? only : null
}

const isNotFound = (error: unknown): boolean =>
  error instanceof AppError && error.code === 'HTTP_ERROR' && error.params?.status === 404

function parseRelease(json: unknown): Release {
  const parsed = anyReleaseSchema.safeParse(json)
  if (!parsed.success) throw new AppError('INVALID_INPUT', undefined, { detail: 'not a GitHub release' })
  const { tag_name: tag, name, prerelease, draft, assets } = parsed.data
  return {
    tag,
    name: name ?? '',
    prerelease: prerelease ?? false,
    draft: draft ?? false,
    assets: parseAssets(assets),
  }
}

/** One release; null when GitHub has none there. */
async function askRelease(http: Http, url: string, cacheKey: string): Promise<Release | null> {
  try {
    const { data } = await http.getJson<unknown>(url, { cacheKey })
    return unexpectedAnswer(url, () => parseRelease(data))
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** The published releases of the repository, most recent first; [] when it is gone or private. */
async function askReleases(http: Http, repo: string, count: number): Promise<Release[]> {
  const url = `${GITHUB_API}/repos/${repo}/releases?per_page=${count}`
  try {
    const { data } = await http.getJson<unknown>(url, {
      cacheKey: `wiki-releases:${count}:${repo.toLowerCase()}`,
    })
    return unexpectedAnswer(url, () => {
      if (!Array.isArray(data)) {
        throw new AppError('INVALID_INPUT', undefined, { detail: 'not a list of GitHub releases' })
      }
      return data.map(parseRelease).filter((release) => !release.draft)
    })
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
}

const releaseFound = (release: Release, asset: ReleaseAsset, warnings: IssueCode[]): WikiRelease => ({
  version: versionOfTag(release.tag),
  url: asset.url,
  sha256: asset.sha256,
  ...(warnings.length > 0 ? { warnings } : {}),
})

const prerelease = (release: Release): IssueCode[] => (release.prerelease ? ['world-prerelease'] : [])

/**
 * The APWorld that `pageUrl`, the GitHub link of a wiki page, leads to for `game`:
 * - the latest release, or the repository: the APWorld of the latest stable release; without one, that
 *   of the most recent other release (`warnings` says a prerelease, an older one); without any, the one
 *   zip of the latest release (`zip`: opened once downloaded);
 * - a release search: the APWorld of the most recent release whose name or tag matches it;
 * - a tag: the APWorld of that release; a file of the repository: itself.
 *
 * Throws `WORLD_RELEASE_UNAVAILABLE` with `pageUrl`, the page the user can download it from by hand, when
 * GitHub has no release there (`no-release`), when none has an .apworld (`no-apworld`), or when several
 * .apworld files may be that game's (`ambiguous`). Rate limits and network failures pass through as
 * Http maps them.
 */
export async function resolveWikiRelease(
  http: Http,
  repo: string,
  game: string,
  pageUrl: string,
): Promise<WikiRelease> {
  if (!isRepoName(repo)) throw new AppError('INVALID_INPUT', undefined, { detail: 'repository' })
  const unavailable = (reason: 'no-release' | 'no-apworld' | 'ambiguous'): AppError =>
    new AppError('WORLD_RELEASE_UNAVAILABLE', { reason, url: pageUrl }, { detail: repo })
  const key = repo.toLowerCase()
  const link = parseGithubLink(pageUrl)

  // A file is the link's own: it must be of the repository it was listed under.
  if (link !== null && link.repo !== key) {
    throw new AppError('INVALID_INPUT', undefined, { detail: 'repository' })
  }
  if (link?.kind === 'file') {
    return { version: link.ref, url: link.url, sha256: null, warnings: ['world-repo-file'] }
  }

  if (link?.kind === 'tag') {
    const url = `${GITHUB_API}/repos/${repo}/releases/tags/${encodeURIComponent(link.tag)}`
    const release = await askRelease(http, url, `wiki-release:${key}@${link.tag}`)
    if (release === null) throw unavailable('no-release')
    const asset = pickApworld(release.assets, game)
    if (asset === 'none') throw unavailable('no-apworld')
    if (asset === 'ambiguous') throw unavailable('ambiguous')
    return releaseFound(release, asset, prerelease(release))
  }

  if (link?.kind === 'search') {
    const { query } = link
    const matching = (await askReleases(http, repo, SEARCHED_RELEASES)).filter(
      (release) => matchesQuery(release.name, query) || matchesQuery(release.tag, query),
    )
    if (matching.length === 0) throw unavailable('no-release')
    const picked = pickAmong(matching, game)
    if (picked === 'none') throw unavailable('no-apworld')
    if (picked === 'ambiguous') throw unavailable('ambiguous')
    return releaseFound(picked.release, picked.asset, prerelease(picked.release))
  }

  // `/releases/latest` is a 404 when the repository has only prereleases, or none at all.
  const latestUrl = `${GITHUB_API}/repos/${repo}/releases/latest`
  const latest = await askRelease(http, latestUrl, `wiki-release:${key}`)
  if (latest !== null) {
    const asset = pickApworld(latest.assets, game)
    if (asset === 'ambiguous') throw unavailable('ambiguous')
    if (asset !== 'none') return releaseFound(latest, asset, [])
  }

  const releases = await askReleases(http, repo, RECENT_RELEASES)
  const newest = latest ?? releases[0]
  if (!newest) throw unavailable('no-release')
  const picked = pickAmong(releases, game)
  if (picked === 'ambiguous') throw unavailable('ambiguous')
  if (picked !== 'none') {
    const { release, asset } = picked
    // Behind a later release without an APWorld (the client's alone, most often).
    const older: IssueCode[] = releases.indexOf(release) > 0 ? ['world-older-release'] : []
    return releaseFound(release, asset, [...prerelease(release), ...older])
  }
  const zip = pickZip(newest.assets)
  if (zip === null) throw unavailable('no-apworld')
  return { ...releaseFound(newest, zip, [...prerelease(newest), 'world-from-zip']), zip: true }
}
