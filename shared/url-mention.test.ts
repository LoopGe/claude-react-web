import { describe, expect, it } from 'vitest'
import {
  URL_MENTION_MAX_LENGTH,
  collectUrlReferences,
  findUrlMentions,
  isUrlMentionWord,
  parseUrlMention,
} from './url-mention'

describe('parseUrlMention', () => {
  it('parses an HTTP(S) reference and keeps the typed text as its serialization', () => {
    const token = '@url:https://example.com/docs?q=1#top'
    const mention = parseUrlMention(token)
    expect(mention).not.toBeNull()
    expect(mention!.text).toBe(token)
    expect(mention!.url).toBe('https://example.com/docs?q=1#top')
    expect(mention!.label).toBe('example.com/docs')
    expect(parseUrlMention(mention!.text)).toEqual(mention)
  })

  it('labels the root of a host without a trailing slash', () => {
    expect(parseUrlMention('@url:http://example.com')!.label).toBe('example.com')
    expect(parseUrlMention('@url:http://example.com/')!.label).toBe('example.com')
  })

  it('rejects non-HTTP schemes, credentials, relative paths and garbage', () => {
    expect(parseUrlMention('@url:ftp://example.com/x')).toBeNull()
    expect(parseUrlMention('@url:file:///etc/passwd')).toBeNull()
    expect(parseUrlMention('@url:https://user:pw@example.com/x')).toBeNull()
    expect(parseUrlMention('@url:example.com/x')).toBeNull()
    expect(parseUrlMention('@url:')).toBeNull()
    expect(parseUrlMention('@url:https://')).toBeNull()
    expect(parseUrlMention('@example.com/x')).toBeNull()
  })

  it('caps the URL length at the server web-policy ceiling', () => {
    const tooLong = '@url:https://example.com/' + 'a'.repeat(URL_MENTION_MAX_LENGTH)
    expect(parseUrlMention(tooLong)).toBeNull()
  })

  it('truncates an over-long label but keeps the URL intact', () => {
    const token = '@url:https://example.com/' + 'segment/'.repeat(20)
    const mention = parseUrlMention(token)!
    expect(mention.label.length).toBeLessThanOrEqual(80)
    expect(mention.label.endsWith('…')).toBe(true)
    expect(mention.url).toBe(new URL(token.slice('@url:'.length)).href)
  })
})

describe('findUrlMentions', () => {
  it('finds valid references in document order and skips invalid words', () => {
    const text = 'compare @url:https://a.com/x with @url:https://b.com/y then @url:not-a-url'
    const hits = findUrlMentions(text)
    expect(hits).toHaveLength(2)
    expect(hits[0]!.mention.url).toBe('https://a.com/x')
    expect(hits[0]!.index).toBe(text.indexOf('@url:https://a.com/x'))
    expect(hits[1]!.mention.url).toBe('https://b.com/y')
  })

  it('does not match mid-word or inside a quoted path', () => {
    expect(findUrlMentions('x@url:https://a.com/x')).toEqual([])
  })

  it('isUrlMentionWord recognizes the typed prefix even when the URL is invalid', () => {
    expect(isUrlMentionWord('@url:https://a.com')).toBe(true)
    expect(isUrlMentionWord('@url:')).toBe(true)
    expect(isUrlMentionWord('@src/a.ts')).toBe(false)
  })
})

describe('collectUrlReferences', () => {
  it('dedupes by canonical URL and keeps first-mention order', () => {
    const text = '@url:https://a.com @url:http://b.com @url:https://a.com/'
    const refs = collectUrlReferences(text)
    expect(refs.map((r) => r.url)).toEqual(['https://a.com/', 'http://b.com/'])
    expect(refs[0]!.index).toBe(0)
  })

  it('honours the per-message limit', () => {
    const text = ['a', 'b', 'c', 'd'].map((h) => `@url:https://${h}.com`).join(' ')
    expect(collectUrlReferences(text, { limit: 2 }).map((r) => r.url)).toEqual([
      'https://a.com/',
      'https://b.com/',
    ])
  })
})
