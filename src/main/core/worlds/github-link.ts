// The GitHub links the wiki gives for a world, read into what they lead to. Pure: nothing is asked here.

/** What a github.com link leads to, when an APWorld may be found behind it. */
export type GithubLink = { repo: string } & (
  | { kind: 'latest' }
  /** The repository itself: its releases. */
  | { kind: 'repository' }
  /** `/releases?q=…`: the releases of a repository named so (a fork of many games). */
  | { kind: 'search'; query: string }
  | { kind: 'tag'; tag: string }
  /** An .apworld kept in the repository itself; `url` downloads it, `ref` is its branch or tag. */
  | { kind: 'file'; url: string; ref: string }
)

const NAME = /^[\w.-]+$/

function decoded(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

/** The link read; null for another site, or a page with no APWorld to look for (a pull request, a folder…). */
export function parseGithubLink(link: string): GithubLink | null {
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') return null
  const [owner, rawName, section, ...rest] = url.pathname.split('/').filter(Boolean)
  const name = rawName?.replace(/\.git$/i, '')
  if (!owner || !name || !NAME.test(owner) || !NAME.test(name)) return null
  const repo = `${owner}/${name}`.toLowerCase()
  if (section === undefined) return { kind: 'repository', repo }
  const [first, second, ...more] = rest
  if (section === 'releases') {
    if (first === undefined) {
      const query = url.searchParams.get('q')?.trim() ?? ''
      if (query !== '') return { kind: 'search', repo, query }
      return url.search === '' ? { kind: 'latest', repo } : null
    }
    if (first === 'latest' && second === undefined && url.search === '') return { kind: 'latest', repo }
    if (first === 'tag' && second !== undefined) {
      return { kind: 'tag', repo, tag: [second, ...more].map(decoded).join('/') }
    }
    return null
  }
  const isFile = (section === 'blob' || section === 'raw') && first !== undefined && second !== undefined
  if (isFile && /\.apworld$/i.test(rest.at(-1) ?? '')) {
    const path = [owner, name, 'raw', ...rest].join('/')
    return { kind: 'file', repo, url: `https://github.com/${path}`, ref: decoded(first) }
  }
  return null
}

const words = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/** True when `text` holds each quoted phrase and each other word of a release search, whatever the case. */
export function matchesQuery(text: string, query: string): boolean {
  const terms = [...query.matchAll(/"([^"]+)"|(\S+)/g)]
    .map((match) => words(match[1] ?? match[2] ?? ''))
    .filter((term) => term !== '')
  const haystack = ` ${words(text)} `
  return terms.length > 0 && terms.every((term) => haystack.includes(` ${term} `))
}
