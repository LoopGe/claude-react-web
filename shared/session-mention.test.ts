import { describe, expect, it } from 'vitest'
import { MENTION_PATTERN } from './file-mention'
import {
  collectSessionReferences,
  escapeSessionLabel,
  findSessionMentions,
  formatSessionMention,
  hasMentionContext,
  parseSessionMention,
  splitMentionContext,
  unescapeSessionLabel,
} from './session-mention'

const ID = '7c1e5b9a-2f44-4a1e-9c3d-8e6f0a1b2c3d'

describe('session mention token', () => {
  it('round-trips id and label through the token', () => {
    const token = formatSessionMention({ id: ID, label: 'Auth refactor' })
    expect(parseSessionMention(token)).toEqual({ id: ID, label: 'Auth refactor', text: token })
  })

  it('escapes only the three grammar-breaking characters', () => {
    expect(escapeSessionLabel('a%b[c]d (x)')).toBe('a%25b%5Bc%5Dd (x)')
    expect(unescapeSessionLabel(escapeSessionLabel('[x] 100%'))).toBe('[x] 100%')
  })

  it('keeps spaces and CJK in the label without escaping', () => {
    const label = '会话 标题 with spaces'
    const token = formatSessionMention({ id: ID, label })
    expect(parseSessionMention(token)?.label).toBe(label)
  })

  it('rejects a malformed token without throwing', () => {
    expect(parseSessionMention('@[Label](claude-session:not*base64!)')).toBeNull()
    expect(parseSessionMention('@[Label](claude-file:abc)')).toBeNull()
    expect(parseSessionMention('plain @text')).toBeNull()
  })

  it('refuses an empty id', () => {
    expect(() => formatSessionMention({ id: '', label: 'x' })).toThrow()
  })

  it('is not a file mention: the file grammar rejects a leading @[', () => {
    const token = formatSessionMention({ id: ID, label: 'One' })
    expect(MENTION_PATTERN.test(token)).toBe(false)
  })
})

describe('findSessionMentions', () => {
  it('reports every token in document order with exact spans', () => {
    const a = formatSessionMention({ id: 'a', label: 'A' })
    const b = formatSessionMention({ id: 'b', label: 'B' })
    const text = `see ${a} and ${b} ok`
    const hits = findSessionMentions(text)
    expect(hits.map((h) => h.id)).toEqual(['a', 'b'])
    expect(text.slice(hits[0]!.index, hits[0]!.index + hits[0]!.length)).toBe(a)
    expect(text.slice(hits[1]!.index, hits[1]!.index + hits[1]!.length)).toBe(b)
  })

  it('ignores an undecodable payload rather than reporting a bogus id', () => {
    expect(findSessionMentions('x @[Bad](claude-session:%%%) y')).toEqual([])
  })
})

describe('collectSessionReferences', () => {
  const token = (id: string, label = id) => formatSessionMention({ id, label })

  it('dedupes in first-mention order and caps at the limit', () => {
    const text = [token('a'), token('b'), token('a'), token('c'), token('d')].join(' ')
    expect(collectSessionReferences(text, { limit: 3 }).map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })

  it('drops a self-reference', () => {
    const text = `${token(ID)} ${token('other')}`
    expect(collectSessionReferences(text, { excludeId: ID }).map((r) => r.id)).toEqual(['other'])
  })

  it('returns empty for prose with no reference', () => {
    expect(collectSessionReferences('thanks @bob', { excludeId: ID })).toEqual([])
  })
})

describe('mention-context envelope', () => {
  it('detects and splits only a prefixed block, stripping one blank line', () => {
    const text = '[mention-context v1 refs=1]\nbody\n[/mention-context]\n\nmy ask'
    expect(hasMentionContext(text)).toBe(true)
    const split = splitMentionContext(text)
    expect(split.body).toBe('my ask')
    expect(split.context).toContain('[/mention-context]')
  })

  it('keeps text that merely mentions the marker as body', () => {
    expect(splitMentionContext('docs say [/mention-context]').body)
      .toBe('docs say [/mention-context]')
  })

  it('leaves an unterminated prefix untouched (fail-open)', () => {
    const text = '[mention-context v1 refs=1]\nno close'
    expect(splitMentionContext(text)).toEqual({ context: null, body: text })
  })

  it('keeps leading indentation of the body', () => {
    expect(splitMentionContext('[mention-context a]\nx\n[/mention-context]\n  indented').body)
      .toBe('  indented')
  })
})
