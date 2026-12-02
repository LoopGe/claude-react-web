import { describe, it, expect } from 'vitest'
import { buildQuoteCandidates } from './quote-candidates'
import { MENTION_CONTEXT_CLOSE, MENTION_CONTEXT_OPEN } from '../../shared/session-mention'
import type { TranscriptItem } from '../session-store/types'
import type { SdkMessage } from '../types'

function msg(type: 'user' | 'assistant' | 'system', parentToolUseId: string | null = null): SdkMessage {
  return { type, uuid: 'u', parent_tool_use_id: parentToolUseId, message: { role: type, content: [] } } as unknown as SdkMessage
}

function item(
  id: string,
  type: 'user' | 'assistant' | 'system',
  plainText: string | null,
  overrides: Partial<TranscriptItem> = {},
): TranscriptItem {
  return {
    id,
    msg: msg(type, overrides.msg?.parent_tool_use_id ?? null),
    plainText,
    isCompactSummary: false,
    hiddenByDefault: false,
    ...overrides,
  }
}

describe('buildQuoteCandidates', () => {
  it('lists messages newest first with a role and an excerpt', () => {
    const out = buildQuoteCandidates([
      item('a', 'user', 'first question'),
      item('b', 'assistant', 'first answer'),
      item('c', 'user', 'second question'),
    ])
    expect(out.map((c) => [c.id, c.role])).toEqual([
      ['c', 'user'],
      ['b', 'assistant'],
      ['a', 'user'],
    ])
    expect(out[0]!.excerpt).toBe('second question')
    expect(out[0]!.text).toBe('second question')
  })

  it('skips frames with no prose, hidden frames, subagent traffic and system messages', () => {
    const out = buildQuoteCandidates([
      item('tool-only', 'assistant', null),
      item('blank', 'assistant', '   '),
      item('hidden', 'assistant', 'hidden text', { hiddenByDefault: true }),
      item('compact', 'assistant', 'summary', { isCompactSummary: true }),
      item('subagent', 'assistant', 'child answer', { msg: msg('assistant', 'toolu_1') }),
      item('system', 'system', 'system note'),
      item('keep', 'user', 'real words'),
    ])
    expect(out.map((c) => c.id)).toEqual(['keep'])
  })

  it('caps the list at `limit` newest-first', () => {
    const items = Array.from({ length: 5 }, (_, i) => item(`m${i}`, 'user', `message ${i}`))
    const out = buildQuoteCandidates(items, { limit: 2 })
    expect(out.map((c) => c.id)).toEqual(['m4', 'm3'])
    expect(buildQuoteCandidates(items, { limit: 0 })).toEqual([])
  })

  it('collapses whitespace and truncates an excerpt at a word boundary', () => {
    const long = `${'word '.repeat(40)}end`
    const [one] = buildQuoteCandidates([item('a', 'assistant', long)], { excerptChars: 30 })
    expect(one!.excerpt).toBe(`${'word '.repeat(6).trimEnd()}…`)
    expect(one!.text).toBe(long)

    const [flat] = buildQuoteCandidates([item('b', 'assistant', 'line one\n\n  line   two')])
    expect(flat!.excerpt).toBe('line one line two')
  })

  it('quotes a user turn without its mention-context snapshot', () => {
    const raw = `${MENTION_CONTEXT_OPEN} v1 refs=1 kept=2/2 bytes=9]\n## Referenced sessions\n…\n${MENTION_CONTEXT_CLOSE}\n\nthe real question`
    const [candidate] = buildQuoteCandidates([item('a', 'user', raw)])
    expect(candidate!.text).toBe('the real question')
    expect(candidate!.excerpt).toBe('the real question')
  })
})
