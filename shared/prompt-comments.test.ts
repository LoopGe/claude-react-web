import { describe, expect, it } from 'vitest'
import {
  MESSAGE_METADATA_PER_SESSION_MAX,
  PROMPT_COMMENTS_MAX,
  PROMPT_COMMENT_BODY_MAX,
  PROMPT_COMMENT_MAX,
  PROMPT_COMMENT_QUOTE_TEXT_MAX,
  coerceMessageMetadataMap,
  normalizePromptComment,
  normalizePromptCommentMetadata,
  normalizePromptComments,
} from './prompt-comments'

describe('normalizePromptComment', () => {
  it('normalizes a quote (type defaults to quote) and drops an empty comment', () => {
    expect(normalizePromptComment({ text: '  hello  ', comment: '   ' })).toEqual({
      type: 'quote',
      text: 'hello',
    })
    expect(normalizePromptComment({ type: 'quote', text: 'a', comment: ' note ' })).toEqual({
      type: 'quote',
      text: 'a',
      comment: 'note',
    })
  })

  it('keeps a quote source only when at least one field is usable', () => {
    expect(normalizePromptComment({ type: 'quote', text: 'a', source: { label: '', icon: ' ' } })).toEqual({
      type: 'quote',
      text: 'a',
    })
    expect(normalizePromptComment({ type: 'quote', text: 'a', source: { label: 'README', subject: 'the file' } })).toEqual({
      type: 'quote',
      text: 'a',
      source: { label: 'README', subject: 'the file' },
    })
  })

  it('clamps quote text and comment to their limits', () => {
    const out = normalizePromptComment({
      type: 'quote',
      text: 'x'.repeat(PROMPT_COMMENT_QUOTE_TEXT_MAX + 10),
      comment: 'c'.repeat(PROMPT_COMMENT_MAX + 10),
    })
    expect(out?.type).toBe('quote')
    if (out?.type === 'quote') {
      expect(out.text.length).toBe(PROMPT_COMMENT_QUOTE_TEXT_MAX)
      expect(out.comment?.length).toBe(PROMPT_COMMENT_MAX)
    }
  })

  it('rejects a quote with empty text', () => {
    expect(normalizePromptComment({ type: 'quote', text: '   ' })).toBeUndefined()
    expect(normalizePromptComment({ text: 42 })).toBeUndefined()
  })

  it('requires path and comment for a file comment and validates a selection', () => {
    expect(normalizePromptComment({ type: 'file', path: 'src/a.ts', comment: 'why' })).toEqual({
      type: 'file',
      path: 'src/a.ts',
      comment: 'why',
    })
    expect(
      normalizePromptComment({
        type: 'file',
        path: 'src/a.ts',
        comment: 'why',
        selection: { startLine: 3, endLine: 5, side: 'additions' },
        preview: 'const a = 1',
      }),
    ).toEqual({
      type: 'file',
      path: 'src/a.ts',
      selection: { startLine: 3, endLine: 5, side: 'additions' },
      comment: 'why',
      preview: 'const a = 1',
    })
    // Invalid ranges drop the selection, not the comment.
    expect(
      normalizePromptComment({ type: 'file', path: 'a', comment: 'c', selection: { startLine: 5, endLine: 3 } }),
    ).toEqual({ type: 'file', path: 'a', comment: 'c' })
    expect(normalizePromptComment({ type: 'file', path: '', comment: 'c' })).toBeUndefined()
    expect(normalizePromptComment({ type: 'file', path: 'a', comment: ' ' })).toBeUndefined()
  })

  it('requires origin/label/subject/comment for a note', () => {
    expect(
      normalizePromptComment({
        type: 'note',
        origin: 'browser',
        label: 'Page',
        subject: 'example.com',
        comment: 'look here',
        title: 'Example',
        href: 'https://example.com',
      }),
    ).toEqual({
      type: 'note',
      origin: 'browser',
      label: 'Page',
      subject: 'example.com',
      comment: 'look here',
      title: 'Example',
      href: 'https://example.com',
    })
    expect(normalizePromptComment({ type: 'note', origin: 'browser', label: 'Page', subject: 'x' })).toBeUndefined()
  })

  it('rejects unknown shapes', () => {
    expect(normalizePromptComment(null)).toBeUndefined()
    expect(normalizePromptComment([])).toBeUndefined()
    expect(normalizePromptComment({ type: 'other' })).toBeUndefined()
  })
})

describe('normalizePromptComments', () => {
  it('drops invalid entries and caps the list', () => {
    const raw = [
      { type: 'quote', text: 'ok' },
      { type: 'file', path: '', comment: 'bad' },
      ...Array.from({ length: PROMPT_COMMENTS_MAX + 5 }, (_, i) => ({ type: 'quote', text: `q${i}` })),
    ]
    const out = normalizePromptComments(raw)
    expect(out.length).toBe(PROMPT_COMMENTS_MAX)
    expect(out[0]).toEqual({ type: 'quote', text: 'ok' })
  })

  it('returns [] for non-arrays', () => {
    expect(normalizePromptComments(undefined)).toEqual([])
    expect(normalizePromptComments({})).toEqual([])
  })
})

describe('normalizePromptCommentMetadata', () => {
  it('returns undefined when there is nothing usable', () => {
    expect(normalizePromptCommentMetadata(undefined)).toBeUndefined()
    expect(normalizePromptCommentMetadata({})).toBeUndefined()
    expect(normalizePromptCommentMetadata({ comments: [{ type: 'quote', text: ' ' }] })).toBeUndefined()
  })

  it('keeps an explicit empty body (quote-only message, deleted cards)', () => {
    expect(normalizePromptCommentMetadata({ comments: [], body: '' })).toEqual({ body: '', comments: [] })
    expect(normalizePromptCommentMetadata({ comments: [], body: '   ' })).toEqual({ body: '', comments: [] })
  })

  it('keeps body-only metadata (delete-all-comments case) and clamps the body', () => {
    expect(normalizePromptCommentMetadata({ comments: [], body: ' hello ' })).toEqual({
      body: 'hello',
      comments: [],
    })
    const long = normalizePromptCommentMetadata({ comments: [], body: 'b'.repeat(PROMPT_COMMENT_BODY_MAX + 1) })
    expect(long?.body?.length).toBe(PROMPT_COMMENT_BODY_MAX)
  })

  it('normalizes comments and body together', () => {
    const out = normalizePromptCommentMetadata({
      body: 'body text',
      comments: [{ type: 'quote', text: 'quoted', comment: 'why' }, { type: 'file' }],
    })
    expect(out).toEqual({
      body: 'body text',
      comments: [{ type: 'quote', text: 'quoted', comment: 'why' }],
    })
  })
})

describe('coerceMessageMetadataMap', () => {
  it('drops invalid entries and caps the map, keeping the newest', () => {
    const raw: Record<string, unknown> = { bad: { comments: [{ type: 'quote', text: '' }] } }
    const total = MESSAGE_METADATA_PER_SESSION_MAX + 3
    for (let i = 0; i < total; i++) {
      raw[`u${i}`] = { body: `b${i}`, comments: [] }
    }
    const out = coerceMessageMetadataMap(raw)
    expect(out).toBeDefined()
    const keys = Object.keys(out!)
    expect(keys.length).toBe(MESSAGE_METADATA_PER_SESSION_MAX)
    expect(keys[0]).toBe('u3')
    expect(keys[keys.length - 1]).toBe(`u${total - 1}`)
    expect(out!.bad).toBeUndefined()
  })

  it('returns undefined for empty or invalid maps', () => {
    expect(coerceMessageMetadataMap(undefined)).toBeUndefined()
    expect(coerceMessageMetadataMap({})).toBeUndefined()
    expect(coerceMessageMetadataMap({ '': { body: 'x', comments: [] } })).toBeUndefined()
  })
})
