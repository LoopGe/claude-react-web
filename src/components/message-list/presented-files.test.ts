import { describe, expect, it } from 'vitest'
import type { SdkMessage } from '../../types'
import type { ToolResultEntry, TranscriptItem } from '../../session-store/types'
import { presentedFilesByResult, sameTurnDeliveries } from './presented-files'

const item = (msg: SdkMessage): TranscriptItem => ({
  id: String(msg.uuid ?? 'item'),
  msg,
  plainText: null,
  isCompactSummary: false,
  hiddenByDefault: false,
} as TranscriptItem)

const assistant = (id: string, files: unknown, over: Partial<SdkMessage> = {}): SdkMessage => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id, name: 'Present', input: { files } }],
  },
  ...over,
} as SdkMessage)

const result = (uuid: string): SdkMessage => ({ type: 'result', uuid } as SdkMessage)

const ok = (content: string): ToolResultEntry => ({ content, isError: false })

describe('presentedFilesByResult', () => {
  it('pairs each turn with successful Present calls, using the recorded absolute paths', () => {
    const messages = [
      assistant('p1', [
        { path: 'report.pdf', description: 'M0 report' },
        { path: 'chart.png' },
      ]),
      result('r1'),
    ]
    const map = presentedFilesByResult(
      messages.map(item),
      new Map([['p1', ok('Presented /repo/report.pdf\nPresented /repo/chart.png')]]),
    )
    expect(map.get('r1')).toEqual([
      { path: '/repo/report.pdf', description: 'M0 report' },
      { path: '/repo/chart.png' },
    ])
  })

  it('ignores failed and resultless Present calls', () => {
    const items = [assistant('p1', [{ path: 'a.txt' }]), result('r1')].map(item)
    expect(presentedFilesByResult(items, new Map([['p1', { content: 'nope', isError: true }]]))).toEqual(new Map())
    expect(presentedFilesByResult(items, new Map())).toEqual(new Map())
  })

  it('dedupes a path across calls, keeping the first position and last description', () => {
    const items = [
      assistant('p1', [{ path: 'a.txt', description: 'first' }, { path: 'b.txt' }]),
      assistant('p2', [{ path: 'a.txt', description: 'last' }]),
      result('r1'),
    ].map(item)
    const results = new Map([
      ['p1', ok('Presented /repo/a.txt\nPresented /repo/b.txt')],
      ['p2', ok('Presented /repo/a.txt')],
    ])
    expect(presentedFilesByResult(items, results).get('r1')).toEqual([
      { path: '/repo/a.txt', description: 'last' },
      { path: '/repo/b.txt' },
    ])
  })

  it('ignores subagent-internal calls and resets at each turn result', () => {
    const items = [
      assistant('sub', [{ path: 'sub.txt' }], { parent_tool_use_id: 'tu1' }),
      assistant('p1', [{ path: 'one.txt' }]),
      result('r1'),
      assistant('p2', [{ path: 'two.txt' }]),
      result('r2'),
    ].map(item)
    const results = new Map([
      ['sub', ok('Presented /repo/sub.txt')],
      ['p1', ok('Presented /repo/one.txt')],
      ['p2', ok('Presented /repo/two.txt')],
    ])
    const map = presentedFilesByResult(items, results)
    expect(map.get('r1')).toEqual([{ path: '/repo/one.txt' }])
    expect(map.get('r2')).toEqual([{ path: '/repo/two.txt' }])
    expect(map.get('r1')).not.toContainEqual({ path: '/repo/sub.txt' })
  })

  it('falls back to the declared path when the result text is not a Presented list', () => {
    const items = [assistant('p1', [{ path: 'a.txt' }]), result('r1')].map(item)
    const map = presentedFilesByResult(items, new Map([['p1', ok('some other result')]]))
    expect(map.get('r1')).toEqual([{ path: 'a.txt' }])
  })
})

describe('sameTurnDeliveries', () => {
  it('reuses equal maps and rejects path/description changes', () => {
    const empty = new Map<string, never>()
    const a = new Map([['r1', [{ path: '/repo/a.pdf', description: 'one' }]]])
    const equal = new Map([['r1', [{ path: '/repo/a.pdf', description: 'one' }]]])
    const changed = new Map([['r1', [{ path: '/repo/a.pdf', description: 'two' }]]])
    expect(sameTurnDeliveries(a, a)).toBe(true)
    expect(sameTurnDeliveries(empty, new Map())).toBe(true)
    expect(sameTurnDeliveries(a, equal)).toBe(true)
    expect(sameTurnDeliveries(a, changed)).toBe(false)
  })
})
