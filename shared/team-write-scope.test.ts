import { describe, expect, it } from 'vitest'
import {
  normalizeTeamWriteScopePattern,
  teamWriteScopeMatches,
} from './team.js'

describe('normalizeTeamWriteScopePattern', () => {
  it('normalizes separators, leading ./, duplicate slashes and trailing slash', () => {
    expect(normalizeTeamWriteScopePattern(' ./src\\**/ ')).toEqual({ ok: true, scope: 'src/**' })
    expect(normalizeTeamWriteScopePattern('docs//a/./b.md')).toEqual({ ok: true, scope: 'docs/a/b.md' })
    expect(normalizeTeamWriteScopePattern('src/')).toEqual({ ok: true, scope: 'src' })
  })

  it('rejects empty, absolute, drive-qualified and parent-escaping patterns', () => {
    expect(normalizeTeamWriteScopePattern('   ').ok).toBe(false)
    expect(normalizeTeamWriteScopePattern('/abs/path').ok).toBe(false)
    expect(normalizeTeamWriteScopePattern('C:\\repo\\a').ok).toBe(false)
    expect(normalizeTeamWriteScopePattern('../outside').ok).toBe(false)
    expect(normalizeTeamWriteScopePattern('src/../outside').ok).toBe(false)
    expect(normalizeTeamWriteScopePattern('.').ok).toBe(false)
    expect(normalizeTeamWriteScopePattern('a\0b').ok).toBe(false)
  })
})

describe('teamWriteScopeMatches', () => {
  it('supports ** across segments and * within one segment', () => {
    expect(teamWriteScopeMatches('src/**', 'src/a.ts')).toBe(true)
    expect(teamWriteScopeMatches('src/**', 'src/deep/a.ts')).toBe(true)
    expect(teamWriteScopeMatches('src/**', 'src')).toBe(false)
    expect(teamWriteScopeMatches('src/**', 'other/a.ts')).toBe(false)
    expect(teamWriteScopeMatches('src/*.ts', 'src/a.ts')).toBe(true)
    expect(teamWriteScopeMatches('src/*.ts', 'src/deep/a.ts')).toBe(false)
    expect(teamWriteScopeMatches('**/*.ts', 'a.ts')).toBe(true)
    expect(teamWriteScopeMatches('**/*.ts', 'deep/dir/a.ts')).toBe(true)
    expect(teamWriteScopeMatches('**/*.ts', 'deep/a.md')).toBe(false)
    expect(teamWriteScopeMatches('src/**/test.ts', 'src/test.ts')).toBe(true)
    expect(teamWriteScopeMatches('src/**/test.ts', 'src/a/b/test.ts')).toBe(true)
    expect(teamWriteScopeMatches('docs/?.md', 'docs/a.md')).toBe(true)
    expect(teamWriteScopeMatches('docs/?.md', 'docs/ab.md')).toBe(false)
    expect(teamWriteScopeMatches('**', 'any/nested/file.txt')).toBe(true)
  })

  it('matches case-insensitively only when requested (Windows)', () => {
    expect(teamWriteScopeMatches('SRC/**', 'src/a.ts')).toBe(false)
    expect(teamWriteScopeMatches('SRC/**', 'src/a.ts', { caseInsensitive: true })).toBe(true)
    expect(teamWriteScopeMatches('SRC/**/*.TS', 'src/deep/a.ts', { caseInsensitive: true })).toBe(true)
  })

  it('treats invalid stored scopes as non-matching instead of throwing', () => {
    expect(teamWriteScopeMatches('../outside', 'outside')).toBe(false)
    expect(teamWriteScopeMatches('/abs', 'abs')).toBe(false)
  })
})
