import { matchesQuery, parseGithubLink } from '@main/core/worlds/github-link'

const at = (path: string): ReturnType<typeof parseGithubLink> => parseGithubLink(`https://github.com/${path}`)

describe('parseGithubLink', () => {
  it('reads what a link leads to, the repository in lower case', () => {
    expect(at('Owner/Repo')).toEqual({ kind: 'repository', repo: 'owner/repo' })
    expect(at('Owner/Repo.git/')).toEqual({ kind: 'repository', repo: 'owner/repo' })
    expect(at('Owner/Repo/releases')).toEqual({ kind: 'latest', repo: 'owner/repo' })
    expect(at('Owner/Repo/releases/latest/#assets')).toEqual({ kind: 'latest', repo: 'owner/repo' })
    expect(at('Owner/Repo/releases?q=%22My+Game%22&expanded=true')).toEqual({
      kind: 'search',
      repo: 'owner/repo',
      query: '"My Game"',
    })
    expect(at('Owner/Repo/releases/tag/my%20game%2Fv1')).toEqual({
      kind: 'tag',
      repo: 'owner/repo',
      tag: 'my game/v1',
    })
  })

  it('reads an .apworld of the repository, its path as written', () => {
    const file = {
      kind: 'file',
      repo: 'owner/repo',
      url: 'https://github.com/Owner/Repo/raw/Main/Bin/Game.apworld',
      ref: 'Main',
    }
    expect(at('Owner/Repo/blob/Main/Bin/Game.apworld')).toEqual(file)
    expect(at('Owner/Repo/raw/Main/Bin/Game.apworld?download=')).toEqual(file)
  })

  it.each([
    'not a link',
    'https://example.org/Owner/Repo',
    'https://github.com.example.org/Owner/Repo',
    'ftp://github.com/Owner/Repo',
    'https://github.com/Owner',
    'https://github.com/Owner/Repo/pull/261',
    'https://github.com/Owner/Repo/tree/main/dist',
    'https://github.com/Owner/Repo/blob/main/README.md',
    'https://github.com/Owner/Repo/releases/latest?q=x',
    'https://github.com/Owner/Repo/releases?page=2',
    'https://github.com/Owner/Repo/releases/tag',
  ])('leaves %s to the browser', (link) => {
    expect(parseGithubLink(link)).toBeNull()
  })
})

describe('matchesQuery', () => {
  it('asks for the whole phrase, and for each word, whatever the case and the punctuation', () => {
    expect(matchesQuery('Castlevania - Order of Ecclesia v1', '"Castlevania: Order of Ecclesia"')).toBe(true)
    expect(matchesQuery('Pokémon Pinball', '"pokemon pinball"')).toBe(true)
    expect(matchesQuery('votv-v0.7.0', '"VotV"')).toBe(true)
    expect(matchesQuery('Colours of Sonic', 'Sonic Colours')).toBe(true)
    expect(matchesQuery('Order of the Ecclesia', '"Order of Ecclesia"')).toBe(false)
    expect(matchesQuery('Sonic Battle', 'Sonic Colours')).toBe(false)
    // A word, never a part of one.
    expect(matchesQuery('Plokker', 'Plok')).toBe(false)
    expect(matchesQuery('anything', '""')).toBe(false)
  })
})
