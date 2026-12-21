import { describe, expect, it } from 'vitest'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { estimateText } from '../shared/token-estimate.js'
import {
  buildCompactTranscript,
  fingerprintCompactMessages,
  selectCompactTail,
  serializeRecentContext,
  wrapRecentContext,
} from './compact-text.js'

let nextUuid = 0
function user(content: unknown, extra?: Record<string, unknown>): SDKMessage {
  return {
    type: 'user',
    uuid: `u${++nextUuid}`,
    message: { role: 'user', content },
    ...extra,
  } as unknown as SDKMessage
}

function assistant(content: unknown[], extra?: Record<string, unknown>): SDKMessage {
  return {
    type: 'assistant',
    uuid: `a${++nextUuid}`,
    message: { role: 'assistant', content },
    ...extra,
  } as unknown as SDKMessage
}

describe('compact-text transcript', () => {
  it('renders tool calls, tool results and errors while dropping thinking', () => {
    const result = buildCompactTranscript([
      user('Fix the failing test'),
      assistant([
        { type: 'thinking', thinking: 'SECRET-REASONING' },
        { type: 'text', text: 'Let me look at the file.' },
        { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'src/app.ts' } },
      ]),
      user([{
        type: 'tool_result',
        tool_use_id: 't1',
        content: [{ type: 'text', text: 'export const answer = 42' }],
      }]),
      assistant([
        { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } },
      ]),
      user([{
        type: 'tool_result',
        tool_use_id: 't2',
        is_error: true,
        content: 'AssertionError: expected 42 to be 43',
      }]),
    ])
    expect(result.language).toBeNull()
    expect(result.hasPreviousSummary).toBe(false)
    expect(result.transcript).toContain('[User]: Fix the failing test')
    expect(result.transcript).toContain('[Assistant]: Let me look at the file.')
    expect(result.transcript).toContain('[Assistant tool call]: Read({"path":"src/app.ts"})')
    expect(result.transcript).toContain('[Tool result]: export const answer = 42')
    expect(result.transcript).toContain('[Assistant tool call]: Bash({"command":"npm test"})')
    expect(result.transcript).toContain('[Tool error]: AssertionError: expected 42 to be 43')
    expect(result.transcript).not.toContain('SECRET-REASONING')
  })

  it('clips tool inputs/outputs and preserves the head and tail of long values', () => {
    const long = `HEAD-${'x'.repeat(5_000)}-TAIL`
    const result = buildCompactTranscript([
      user('Run the long command'),
      assistant([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: long } }]),
      user([{ type: 'tool_result', tool_use_id: 't1', content: long }]),
    ])
    expect(result.transcript).toContain('HEAD-')
    expect(result.transcript).toContain('-TAIL')
    expect(result.transcript).toContain('characters omitted')
    expect(result.transcript.length).toBeLessThan(6_000)
  })

  it('skips reassembled instruction/context sources and reports the previous summary', () => {
    const result = buildCompactTranscript([
      user('## Objective\n- Previous work', {
        isCompactSummary: true,
        compactSourceKind: 'compaction-checkpoint',
        compactSourcePart: 'summary',
      }),
      user('workspace conventions that get re-emitted', {
        compactSourceKind: 'agent-instructions',
      }),
      user('<system-reminder>Working directory: /repo</system-reminder>', {
        compactSourceKind: 'context',
      }),
      user('New request in Chinese：继续修复'),
      assistant([{ type: 'text', text: '好的' }]),
    ])
    expect(result.hasPreviousSummary).toBe(true)
    expect(result.transcript).toContain('[Previous summary]:\n## Objective\n- Previous work')
    expect(result.transcript).toContain('New request in Chinese：继续修复')
    expect(result.transcript).not.toContain('workspace conventions')
    expect(result.transcript).not.toContain('Working directory')
    expect(result.language).toBe('Chinese (中文)')
  })

  it('renders media references for images and attached files', () => {
    const result = buildCompactTranscript([
      user([
        { type: 'image', attachment: { id: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 2048, width: 10, height: 10 } },
        { type: 'file', attachment: { id: 'upload-1', name: 'notes.txt', size: 12, mediaType: 'text/plain' } },
      ]),
    ])
    expect(result.transcript).toContain('[image omitted: image/png]')
    expect(result.transcript).toContain('[Attached text/plain: notes.txt, upload id: upload-1]')
  })

  it('renders a public file ref with no mediaType as a plain attached file', () => {
    const result = buildCompactTranscript([
      user([{ type: 'file', attachment: { id: 'upload-2', name: 'spec.md', size: 12 } }]),
    ])
    expect(result.transcript).toContain('[Attached spec.md, upload id: upload-2]')
    expect(result.transcript).not.toContain('media:')
  })

  it('shrinks older exchanges before touching the newest one and reports omissions', () => {
    const messages: SDKMessage[] = []
    for (let i = 0; i < 6; i++) {
      messages.push(user(`Question ${i} ${'q'.repeat(2_000)}`))
      messages.push(assistant([{ type: 'text', text: `Answer ${i} ${'a'.repeat(2_000)}` }]))
    }
    const result = buildCompactTranscript(messages, { budgetTokens: 1_500 })
    expect(result.transcript).toContain('Question 5')
    expect(result.transcript).toContain('exchange')
    expect(result.transcript).toContain('omitted')
  })

  it('uses a CJK-aware token estimate', () => {
    expect(estimateText('')).toBe(0)
    expect(estimateText('abcd')).toBe(1)
    expect(estimateText('你好世界')).toBe(4)
  })
})

describe('selectCompactTail', () => {
  it('keeps the newest whole messages within keep and wraps them', () => {
    const messages = [
      user(`Older ${'x'.repeat(4_000)}`),
      user('Latest question'),
      assistant([{ type: 'text', text: 'Latest answer' }]),
    ]
    const tail = selectCompactTail(messages, 100)
    expect(tail.tailStart).toBe(1)
    expect(tail.keptMessages).toBe(2)
    expect(tail.recentText).toContain('<recent-context>')
    expect(tail.recentText).toContain('[User]: Latest question')
    expect(tail.recentText).toContain('[Assistant]: Latest answer')
    expect(tail.recentText).not.toContain('Older')
    expect(tail.tailTokens).toBeLessThanOrEqual(100)
    expect(tail.tailTokens).toBeGreaterThan(0)
  })

  it('keeps no tail when the newest message alone exceeds keep', () => {
    const messages = [user('Earlier question'), user(`Latest ${'x'.repeat(80_000)}`)]
    const tail = selectCompactTail(messages, 1_000)
    expect(tail.tailStart).toBe(messages.length)
    expect(tail.recentText).toBeUndefined()
    expect(tail.keptMessages).toBe(0)
  })

  it('keeps nothing when the whole conversation fits within keep', () => {
    const messages = [
      user('First question'),
      assistant([{ type: 'text', text: 'First answer' }]),
      user('Second question'),
      assistant([{ type: 'text', text: 'Second answer' }]),
    ]
    const tail = selectCompactTail(messages, 10_000)
    expect(tail.tailStart).toBe(messages.length)
    expect(tail.recentText).toBeUndefined()
  })

  it('keeps nothing for a single short exchange', () => {
    const messages = [user('Only question'), assistant([{ type: 'text', text: 'Only answer' }])]
    const tail = selectCompactTail(messages, 10_000)
    expect(tail.tailStart).toBe(messages.length)
    expect(tail.recentText).toBeUndefined()
  })

  it('disables the tail when keep is zero and excludes checkpoint messages', () => {
    const messages = [
      user('## Objective\n- prior', { isCompactSummary: true }),
      user('Older question'),
      assistant([{ type: 'text', text: 'Older answer' }]),
      user('New question'),
      assistant([{ type: 'text', text: 'New answer' }]),
    ]
    expect(selectCompactTail(messages, 0).recentText).toBeUndefined()
    const tail = selectCompactTail(messages, 16)
    expect(tail.recentText).not.toContain('prior')
    expect(tail.recentText).not.toContain('Older question')
    expect(tail.recentText).toContain('New question')
  })

  it('serializes recent context without splitting surrogate pairs and serializes arbitrary messages', () => {
    const emoji = '😀'.repeat(5_000)
    const messages = [user('question'), assistant([{ type: 'text', text: emoji }])]
    const text = serializeRecentContext(messages)
    expect(text).toContain('[User]: question')
    expect(text).toContain('characters omitted')
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(wrapRecentContext('  body  ')).toBe('<recent-context>\nbody\n</recent-context>')
    expect(wrapRecentContext('   ')).toBe('')
  })
})

describe('fingerprintCompactMessages', () => {
  it('stays stable when messages are appended and changes when content is edited', () => {
    const messages = [user('first'), assistant([{ type: 'text', text: 'reply' }])]
    const before = fingerprintCompactMessages(messages)
    const after = fingerprintCompactMessages([...messages, user('second')])
    expect(after.slice(0, before.length)).toEqual(before)
    const edited = fingerprintCompactMessages([user('first changed'), assistant([{ type: 'text', text: 'reply' }])])
    expect(edited[0]).not.toBe(before[0])
  })
})
