import { describe, expect, it } from 'vitest'
import {
  collectPluginMentionRefs,
  formatPluginMention,
  isPluginMentionWord,
  isValidMentionId,
  isValidMentionPrefix,
  mayContainPluginMention,
  sanitizeMentionCandidates,
} from './mention-sources.js'

describe('isValidMentionPrefix', () => {
  it('accepts lowercase prefixes ending in a colon', () => {
    expect(isValidMentionPrefix('jira:')).toBe(true)
    expect(isValidMentionPrefix('linear-x:')).toBe(true)
    expect(isValidMentionPrefix('a:')).toBe(true)
  })

  it('rejects reserved, malformed and over-long prefixes', () => {
    expect(isValidMentionPrefix('plugin:')).toBe(false)
    expect(isValidMentionPrefix('agent:')).toBe(false)
    expect(isValidMentionPrefix('url:')).toBe(false)
    expect(isValidMentionPrefix('session:')).toBe(false)
    expect(isValidMentionPrefix('JIRA:')).toBe(false)
    expect(isValidMentionPrefix('jira')).toBe(false)
    expect(isValidMentionPrefix('jira:extra')).toBe(false)
    expect(isValidMentionPrefix('a-very-long-prefix-name:')).toBe(false)
    expect(isValidMentionPrefix(42)).toBe(false)
  })
})

describe('sanitizeMentionCandidates', () => {
  it('keeps well-formed items, dedupes by id and caps the list', () => {
    const raw = {
      items: [
        { id: 'PROJ-1', label: 'First' },
        { id: 'PROJ-1', label: 'Duplicate' },
        { id: 'bad id', label: 'space in id' },
        { id: 'PROJ-2', label: '' },
        { id: 'PROJ-3', label: 'Third', description: 'with detail' },
      ],
    }
    expect(sanitizeMentionCandidates(raw, 3)).toEqual([
      { id: 'PROJ-1', label: 'First' },
      { id: 'PROJ-3', label: 'Third', description: 'with detail' },
    ])
  })

  it('never throws on garbage payloads', () => {
    expect(sanitizeMentionCandidates(null)).toEqual([])
    expect(sanitizeMentionCandidates({ items: 'nope' })).toEqual([])
    expect(sanitizeMentionCandidates({ items: [null, 1, {}] })).toEqual([])
  })

  it('truncates an over-long label instead of dropping it', () => {
    const label = 'x'.repeat(200)
    const out = sanitizeMentionCandidates({ items: [{ id: 'A1', label }] })
    expect(out[0]!.label).toHaveLength(120)
  })
})

describe('collectPluginMentionRefs', () => {
  it('finds tokens at word boundaries, in document order', () => {
    const refs = collectPluginMentionRefs('see @jira:PROJ-1 and @jira:PROJ-2', 'jira:')
    expect(refs.map((r) => r.id)).toEqual(['PROJ-1', 'PROJ-2'])
    expect(refs.map((r) => r.token)).toEqual(['@jira:PROJ-1', '@jira:PROJ-2'])
  })

  it('requires a boundary before @', () => {
    expect(collectPluginMentionRefs('mail@jira:PROJ-1', 'jira:')).toEqual([])
    expect(collectPluginMentionRefs('(见@jira:PROJ-1)', 'jira:')).toHaveLength(1)
  })

  it('drops trailing sentence punctuation from the id', () => {
    const refs = collectPluginMentionRefs('look at @jira:PROJ-1.', 'jira:')
    expect(refs[0]!.id).toBe('PROJ-1')
    expect(refs[0]!.token).toBe('@jira:PROJ-1')
  })

  it('keeps namespaced ids and reads one word after the prefix', () => {
    expect(collectPluginMentionRefs('@jira:team/backlog', 'jira:')[0]!.id).toBe('team/backlog')
    // A free-form phrase is NOT a token: the id stops at the first space, and
    // the plugin fails that id open. Documented in contract §3.
    expect(collectPluginMentionRefs('@jira:see the doc', 'jira:')[0]!.id).toBe('see')
  })

  it('respects the cap and ignores a different source prefix', () => {
    expect(collectPluginMentionRefs('@jira:A @jira:B @jira:C @jira:D', 'jira:', 2)).toHaveLength(2)
    expect(collectPluginMentionRefs('@linear:ABC', 'jira:')).toEqual([])
  })
})

describe('formatPluginMention / mayContainPluginMention', () => {
  it('formats the typed token', () => {
    expect(formatPluginMention('jira:', 'PROJ-1')).toBe('@jira:PROJ-1')
  })

  it('pre-checks only the declared prefixes', () => {
    expect(mayContainPluginMention('see @jira:PROJ-1', ['jira:'])).toBe(true)
    expect(mayContainPluginMention('see @linear:PROJ-1', ['jira:'])).toBe(false)
    expect(mayContainPluginMention('no trigger here', [])).toBe(false)
  })
})

describe('isPluginMentionWord', () => {
  it('claims the @<lowercase-prefix>:<id> shape only', () => {
    expect(isPluginMentionWord('@jira:PROJ-1')).toBe(true)
    expect(isPluginMentionWord('@agent:reviewer')).toBe(true)
    expect(isPluginMentionWord('@url:https://x')).toBe(true)
    // Not sources: no colon tail, an uppercase/drive-shaped head, a bare prefix,
    // or a plain path fragment.
    expect(isPluginMentionWord('@src/a.ts')).toBe(false)
    expect(isPluginMentionWord('@C:\\work\\x.ts')).toBe(false)
    expect(isPluginMentionWord('@jira:')).toBe(false)
    expect(isPluginMentionWord('@jira')).toBe(false)
    expect(isPluginMentionWord('@jira:PROJ-1 extra')).toBe(false)
  })
})

describe('isValidMentionId', () => {
  it('matches the token grammar', () => {
    expect(isValidMentionId('PROJ-1')).toBe(true)
    expect(isValidMentionId('team/backlog')).toBe(true)
    expect(isValidMentionId('a'.repeat(200))).toBe(true)
    expect(isValidMentionId('')).toBe(false)
    expect(isValidMentionId('has space')).toBe(false)
    expect(isValidMentionId('-leading-dash')).toBe(false)
    expect(isValidMentionId('x'.repeat(201))).toBe(false)
  })
})
