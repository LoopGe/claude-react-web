// @vitest-environment node
// Pure row-model tests: no DOM, no React.
import { describe, expect, it } from 'vitest'
import type { SdkMessage } from '../../types'
import type { TranscriptItem } from '../../session-store/types'
import { advanceRowAnchor, buildTranscriptRows, initialRowAnchor, type TranscriptRow } from './transcript-rows'
import {
  foldTurnWorkRows,
  hasAssistantText,
  isAlwaysVisibleRow,
  isProcessRow,
  workRunStateForStatus,
  type WorkRunPresentation,
} from './work-run'

const never = () => false

function item(id: string, msg: SdkMessage, plainText = ''): TranscriptItem {
  return {
    id,
    msg,
    plainText,
    isCompactSummary: false,
    hiddenByDefault: false,
  } as TranscriptItem
}

function user(id: string, text: string): TranscriptItem {
  return item(id, {
    type: 'user',
    uuid: id,
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }] },
  } as unknown as SdkMessage, text)
}

function assistant(id: string, text: string): TranscriptItem {
  return item(id, {
    type: 'assistant',
    uuid: id,
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  } as unknown as SdkMessage, text)
}

function thinking(id: string, text = 'thinking this through'): TranscriptItem {
  return item(id, {
    type: 'assistant',
    uuid: id,
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: text, signature: 'sig' }] },
  } as unknown as SdkMessage, '')
}

function toolOnly(id: string, name: string): TranscriptItem {
  return item(id, {
    type: 'assistant',
    uuid: id,
    parent_tool_use_id: null,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: `${id}-tu`, name, input: {} }],
    },
  } as unknown as SdkMessage, '')
}

function combined(id: string, blocks: Array<Record<string, unknown>>): TranscriptItem {
  return item(id, {
    type: 'assistant',
    uuid: id,
    parent_tool_use_id: null,
    message: { role: 'assistant', content: blocks },
  } as unknown as SdkMessage, '')
}

function question(id: string): TranscriptItem {
  return item(id, {
    type: 'assistant',
    uuid: id,
    parent_tool_use_id: null,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: `${id}-tu`, name: 'AskUserQuestion', input: { questions: [] } }],
    },
  } as unknown as SdkMessage, '')
}

function namedTool(id: string, name: string): TranscriptItem {
  return item(id, {
    type: 'assistant',
    uuid: id,
    parent_tool_use_id: null,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: `${id}-tu`, name, input: {} }],
    },
  } as unknown as SdkMessage, '')
}

function result(id: string, extra: Record<string, unknown> = {}): TranscriptItem {
  return item(id, {
    type: 'result',
    uuid: id,
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    result: 'done',
    ...extra,
  } as unknown as SdkMessage)
}

function rows(items: TranscriptItem[]): TranscriptRow[] {
  return buildTranscriptRows({ items, isResultConsumed: never }).rows
}

const ids = (value: readonly TranscriptRow[]) => value.map(row => row.id)

const visibleStandard: WorkRunPresentation = {
  workRun: 'collapsed',
  intermediateReplies: 'visible',
  liveTailRows: 3,
}

const foldCompact: WorkRunPresentation = {
  workRun: 'collapsed',
  intermediateReplies: 'fold',
  liveTailRows: 3,
}

function longTurn(): TranscriptItem[] {
  return [
    user('u1', 'do the work'),
    thinking('t1'),
    toolOnly('r1', 'Read'),
    toolOnly('r2', 'Read'),
    assistant('m1', 'intermediate narration'),
    thinking('t2'),
    toolOnly('b1', 'Bash'),
    assistant('f1', 'final answer'),
    result('res1', { duration_ms: 12_000 }),
  ]
}

describe('foldTurnWorkRows: completed turn', () => {
  it('folds each process segment around a visible intermediate reply', () => {
    const folded = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual([
      'u1',
      'work:u1:start',
      'm1',
      'work:u1:m1',
      'f1',
      'res1',
    ])
    expect(folded.rows.filter(r => r.workRun)).toHaveLength(2)
    expect(folded.rows[1]!.workRun?.summary).toMatchObject({
      rows: 2,
      toolCalls: 2,
      reads: 2,
      thoughts: 1,
      commands: 0,
    })
    expect(folded.rows[3]!.workRun?.summary).toMatchObject({
      rows: 2,
      toolCalls: 1,
      commands: 1,
      reads: 0,
      thoughts: 1,
    })
  })

  it('maps a session_ended result to a stopped Work Run', () => {
    const items = [
      user('u1', 'do the work'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      assistant('f1', 'partial'),
      result('res1', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'session_ended' }),
    ]
    const folded = foldTurnWorkRows(rows(items), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })
    const run = folded.rows.find(r => r.workRun)!.workRun!
    expect(run.state).toBe('stopped')
    expect(run.open).toBe(false)
    expect(run.liveTail).toBe(0)
  })

  it('folds intermediate replies into one run when compact asks for it', () => {
    const folded = foldTurnWorkRows(rows(longTurn()), {
      presentation: foldCompact,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'f1', 'res1'])
    expect(folded.rows[1]!.workRun?.summary).toMatchObject({
      rows: 5,
      toolCalls: 3,
      commands: 1,
      reads: 2,
      thoughts: 2,
      replies: 1,
    })
  })

  it('keeps every member when the run is manually open', () => {
    const initial = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })
    const runId = initial.rows.find(r => r.workRun)!.workRun!.id

    const expanded = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map([[runId, true]]),
      working: false,
    })

    expect(ids(expanded.rows)).toEqual(['u1', runId, 'm1', 'work:u1:m1', 'f1', 'res1'])
    expect(expanded.rows[1]!.workRun?.open).toBe(true)
    expect(ids(expanded.rows[1]!.workRun!.memberRows)).toEqual(['t1', 'r1'])
    expect(expanded.rows[1]!.workRun?.hiddenCount).toBe(0)
  })

  it('forces the active search target open', () => {
    const initial = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })
    const run = initial.rows.find(r => r.workRun)!.workRun!
    const targetIndex = initial.rows[1]!.workRun!.memberItemIndices[0]!

    const forced = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
      searchActiveMsgIdx: targetIndex,
    })

    expect(forced.rows[1]!.id).toBe(run.id)
    expect(forced.rows[1]!.workRun?.open).toBe(true)
  })
})

  describe('foldTurnWorkRows: explicit overrides', () => {
  it('lets an explicit close beat the policy-open default', () => {
    const opened = foldTurnWorkRows(rows(longTurn()), {
      presentation: { ...visibleStandard, workRun: 'open' },
      workRunOverrides: new Map(),
      working: false,
    })
    const runId = opened.rows.find(r => r.workRun)!.workRun!.id
    expect(opened.rows[1]!.workRun?.open).toBe(true)

    const closed = foldTurnWorkRows(rows(longTurn()), {
      presentation: { ...visibleStandard, workRun: 'open' },
      workRunOverrides: new Map([[runId, false]]),
      working: false,
    })
    expect(closed.rows[1]!.workRun?.open).toBe(false)
  })

  it('lets the active search target beat an explicit close', () => {
    const base = foldTurnWorkRows(rows(longTurn()), {
      presentation: { ...visibleStandard, workRun: 'open' },
      workRunOverrides: new Map(),
      working: false,
    })
    const runId = base.rows.find(r => r.workRun)!.workRun!.id
    const target = base.rows[1]!.workRun!.memberItemIndices[0]!

    const forced = foldTurnWorkRows(rows(longTurn()), {
      presentation: { ...visibleStandard, workRun: 'open' },
      workRunOverrides: new Map([[runId, false]]),
      working: false,
      searchActiveMsgIdx: target,
    })
    expect(forced.rows[1]!.workRun?.open).toBe(true)
  })
})

describe('foldTurnWorkRows: running turn', () => {
  const runningItems = (): TranscriptItem[] => [
    user('u1', 'do the work'),
    thinking('t1'),
    toolOnly('r1', 'Read'),
    toolOnly('r2', 'Read'),
    thinking('t2'),
    toolOnly('b1', 'Bash'),
  ]

  it('shows only the live tail while running', () => {
    const folded = foldTurnWorkRows(rows(runningItems()), {
      presentation: { workRun: 'auto', intermediateReplies: 'visible', liveTailRows: 2 },
      workRunOverrides: new Map(),
      working: true,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start'])
    expect(ids(folded.rows[1]!.workRun!.memberRows)).toEqual(['t1', 'r1', 't2', 'b1'])
    expect(folded.rows[1]!.workRun).toMatchObject({
      state: 'running',
      open: false,
      liveTail: 2,
      hiddenCount: 2,
    })
  })

  it('keeps the live tail visible after an explicit close while running', () => {
    const running = foldTurnWorkRows(rows(runningItems()), {
      presentation: { workRun: 'auto', intermediateReplies: 'visible', liveTailRows: 2 },
      workRunOverrides: new Map(),
      working: true,
    })
    const runId = running.rows.find(r => r.workRun)!.workRun!.id
    const closed = foldTurnWorkRows(rows(runningItems()), {
      presentation: { workRun: 'auto', intermediateReplies: 'visible', liveTailRows: 2 },
      workRunOverrides: new Map([[runId, false]]),
      working: true,
    })
    expect(closed.rows.find(r => r.workRun)!.workRun).toMatchObject({
      state: 'running',
      open: false,
      liveTail: 2,
    })
  })

  it('keeps the run id stable when the turn completes', () => {
    const running = foldTurnWorkRows(rows(runningItems()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: true,
    })
    const completed = foldTurnWorkRows(rows([
      ...runningItems(),
      assistant('f1', 'final answer'),
      result('res1', { duration_ms: 5_000 }),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(running.rows.find(r => r.workRun)!.workRun!.id).toBe('work:u1:start')
    expect(completed.rows.find(r => r.workRun)!.workRun!.id).toBe(
      running.rows.find(r => r.workRun)!.workRun!.id,
    )
  })

  it('splits a running turn at a steer and keeps the steer visible', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'first'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      toolOnly('r2', 'Read'),
      user('u2', 'steer'),
      thinking('t2'),
      toolOnly('b1', 'Bash'),
    ]), {
      presentation: { workRun: 'auto', intermediateReplies: 'visible', liveTailRows: 3 },
      workRunOverrides: new Map(),
      working: true,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'u2', 'work:u1:u2'])
    expect(ids(folded.rows[1]!.workRun!.memberRows)).toEqual(['t1', 'r1'])
    expect(ids(folded.rows[3]!.workRun!.memberRows)).toEqual(['t2', 'b1'])
  })

  it('does not fold an open turn when the session is idle (partial history)', () => {
    const folded = foldTurnWorkRows(rows(runningItems()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(folded.rows.filter(r => r.workRun)).toHaveLength(0)
    expect(folded.rows).toHaveLength(5)
  })

  it('treats background live work as still running after a result', () => {
    const folded = foldTurnWorkRows(rows([
      ...runningItems(),
      assistant('f1', 'final answer'),
      result('res1', { duration_ms: 5_000 }),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
      isLiveWorkRow: row => row.id === 'b1',
    })

    expect(folded.rows.find(r => r.workRun)!.workRun!.state).toBe('running')
    expect(folded.rows[1]!.workRun?.state).toBe('running')
  })
})

describe('foldTurnWorkRows: visible boundaries', () => {
  it('keeps a steer visible and splits the run around it', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'first'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      toolOnly('r2', 'Read'),
      user('u2', 'steer'),
      thinking('t2'),
      toolOnly('b1', 'Bash'),
      assistant('f1', 'final answer'),
      result('res1'),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual([
      'u1',
      'work:u1:start',
      'u2',
      'work:u1:u2',
      'f1',
      'res1',
    ])
  })

  it('never folds a question card', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'ask me'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      toolOnly('r2', 'Read'),
      question('q1'),
      toolOnly('b1', 'Bash'),
      assistant('f1', 'final answer'),
      result('res1'),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual([
      'u1',
      'work:u1:start',
      'q1',
      'b1',
      'f1',
      'res1',
    ])
  })

  it('never folds an assistant error row', () => {
    const errorRow = item('e1', {
      type: 'assistant',
      uuid: 'e1',
      parent_tool_use_id: null,
      error: 'rate_limit',
      message: { role: 'assistant', content: [{ type: 'text', text: 'rate limited' }] },
    } as unknown as SdkMessage, 'rate limited')

    const folded = foldTurnWorkRows(rows([
      user('u1', 'go'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      toolOnly('r2', 'Read'),
      errorRow,
      assistant('f1', 'final answer'),
      result('res1'),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'e1', 'f1', 'res1'])
  })
})

describe('foldTurnWorkRows: single turn (drill-ins)', () => {
  const presentation: WorkRunPresentation = {
    workRun: 'auto',
    intermediateReplies: 'visible',
    liveTailRows: 5,
  }

  function drillInRows(): TranscriptRow[] {
    return buildTranscriptRows({
      items: [
        user('prompt', 'do the task'),
        thinking('t1'),
        toolOnly('r1', 'Read'),
        toolOnly('b1', 'Bash'),
        assistant('m1', 'intermediate reply'),
        toolOnly('e1', 'Edit'),
        toolOnly('g1', 'Grep'),
        assistant('f1', 'final answer'),
      ],
      isResultConsumed: never,
      toolGrouping: 'flat',
    }).rows
  }

  it('folds process runs around visible replies with the supplied state', () => {
    const folded = foldTurnWorkRows(drillInRows(), {
      presentation,
      workRunOverrides: new Map(),
      working: false,
      singleTurn: { key: 'sub-1', state: 'done' },
    })
    expect(folded.rows.flatMap((r) => r.workRun ? [[r.workRun.id, r.workRun.state]] : [])).toEqual([
      ['work:sub-1:prompt', 'done'],
      ['work:sub-1:m1', 'done'],
    ])
    // Prompt, intermediate reply and final answer stay visible; flat tool rows
    // are the folded process members.
    expect(folded.rows.filter((r) => !r.workRun).map((r) => r.id)).toEqual(['prompt', 'm1', 'f1'])
    const first = folded.rows.find((r) => r.id === 'work:sub-1:prompt')!
    expect(first.workRun!.summary.toolCalls).toBe(2)
    expect(first.workRun!.summary.commands).toBe(1)
    expect(first.workRun!.summary.reads).toBe(1)
    expect(first.workRun!.summary.thoughts).toBe(1)
  })

  it('keeps a running single turn live with a live tail', () => {
    const folded = foldTurnWorkRows(drillInRows().filter((r) => r.id !== 'f1' && r.id !== 'e1' && r.id !== 'g1'), {
      presentation,
      workRunOverrides: new Map(),
      working: true,
      singleTurn: { key: 'sub-1', state: 'running' },
    })
    const head = folded.rows.find((r) => r.workRun)!
    expect(folded.rows.find(r => r.workRun)?.workRun?.state).toBe('running')
    expect(head.workRun?.open).toBe(false)
    expect(head.workRun?.liveTail).toBe(3)
  })

  it('keeps a lone tool row verbatim (single-row guard)', () => {
    const items = [user('prompt', 'do the task'), toolOnly('r1', 'Read')]
    const folded = foldTurnWorkRows(rows(items), {
      presentation,
      workRunOverrides: new Map(),
      working: false,
      singleTurn: { key: 'sub-1', state: 'done' },
    })
    expect(folded.rows.filter(r => r.workRun)).toEqual([])
    expect(ids(folded.rows)).toEqual(['prompt', 'r1'])
  })

  it('keeps the record state even when an inner row looks live', () => {
    const folded = foldTurnWorkRows(drillInRows(), {
      presentation,
      workRunOverrides: new Map(),
      working: false,
      isLiveWorkRow: () => true,
      singleTurn: { key: 'sub-1', state: 'failed' },
    })
    expect(folded.rows.filter(r => r.workRun).every(r => r.workRun!.state === 'failed')).toBe(true)
  })

  it('maps subagent lifecycle status onto Work Run states', () => {
    expect(workRunStateForStatus('running')).toBe('running')
    expect(workRunStateForStatus('background')).toBe('running')
    expect(workRunStateForStatus('pending')).toBe('running')
    expect(workRunStateForStatus('done')).toBe('done')
    expect(workRunStateForStatus('interrupted')).toBe('failed')
    expect(workRunStateForStatus('rejected')).toBe('failed')
    expect(workRunStateForStatus('dismissed')).toBe('stopped')
  })
})

describe('foldTurnWorkRows: no-op modes', () => {
  it('returns the rows unchanged in static previews', () => {
    const source = rows(longTurn())
    const folded = foldTurnWorkRows(source, {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
      isStatic: true,
    })

    expect(ids(folded.rows)).toEqual(ids(source))
    expect(folded.rows).toBe(source)
    expect(folded.rows.filter(r => r.workRun)).toHaveLength(0)
  })

  it('returns the rows unchanged in flat mode', () => {
    const source = rows(longTurn())
    const folded = foldTurnWorkRows(source, {
      presentation: { ...visibleStandard, workRun: 'flat' },
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(ids(source))
    expect(folded.rows).toBe(source)
    expect(folded.rows.filter(r => r.workRun)).toHaveLength(0)
  })
})

describe('work-run classification', () => {
  it('treats thinking and tool-only rows as process', () => {
    const source = rows([thinking('t1'), toolOnly('r1', 'Read')])
    expect(source).toHaveLength(2)
    expect(isProcessRow(source[0]!, visibleStandard)).toBe(true)
    expect(isProcessRow(source[1]!, visibleStandard)).toBe(true)
  })

  it('treats assistant prose as process only when compact folds replies', () => {
    const [row] = rows([assistant('a1', 'narration')])
    expect(isProcessRow(row!, visibleStandard)).toBe(false)
    expect(isProcessRow(row!, foldCompact)).toBe(true)
    expect(hasAssistantText(row!)).toBe(true)
  })

  it('keeps cards, errors, drafts and user frames always visible', () => {
    const [questionRow] = rows([question('q1')])
    const [userRow] = rows([user('u1', 'hi')])
    const draftRow: TranscriptRow = {
      id: 'd1',
      msg: {
        type: 'assistant',
        uuid: 'd1',
        isDraft: true,
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: '' }] },
      } as unknown as SdkMessage,
      isCompactSummary: false,
      renderableIndex: 0,
      itemIndex: -1,
      plainText: null,
    }

    expect(isAlwaysVisibleRow(questionRow!)).toBe(true)
    expect(isAlwaysVisibleRow(userRow!)).toBe(true)
    expect(isAlwaysVisibleRow(draftRow)).toBe(true)
  })

  it('treats a monitor event batch as process, not human input', () => {
    const monitorRow: TranscriptRow = {
      id: 'm1',
      msg: {
        type: 'user',
        uuid: 'm1',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text: '<task-notification/>' }] },
      } as unknown as SdkMessage,
      isCompactSummary: false,
      renderableIndex: 0,
      itemIndex: 0,
      plainText: '<task-notification/>',
      monitorEvent: true,
    }

    expect(isAlwaysVisibleRow(monitorRow)).toBe(false)
    expect(isProcessRow(monitorRow, visibleStandard)).toBe(true)
  })

  it('keeps plan, marker and findings cards out of the work run', () => {
    for (const name of ['SubmitPlan', 'EnterWorktree', 'ReportFindings']) {
      const [row] = rows([namedTool(`t-${name}`, name)])
      expect(isAlwaysVisibleRow(row!)).toBe(true)
      expect(isProcessRow(row!, foldCompact)).toBe(false)
    }
  })

  it('keeps an API error message visible even without msg.error', () => {
    const [row] = rows([
      item('api-err', {
        type: 'assistant',
        uuid: 'api-err',
        isApiErrorMessage: true,
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'upstream error' }] },
      } as unknown as SdkMessage, 'upstream error'),
    ])
    expect(isAlwaysVisibleRow(row!)).toBe(true)
  })
})

describe('foldTurnWorkRows: index maps', () => {
  it('maps every member item index and row id while collapsed', () => {
    const folded = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })
    const header = folded.rows[1]!.workRun!

    expect(new Set(header.memberIds)).toEqual(new Set(['t1', 'r1', 'r2']))
    expect(header.members).toHaveLength(3)
    for (const index of header.memberItemIndices) {
      expect(folded.workRunByItemIndex.get(index)).toBe(header.id)
    }
    for (const id of header.memberIds) {
      expect(folded.workRunByRowId.get(id)).toBe(header.id)
    }
  })

  it('uses unique negative item indices for headers', () => {
    const folded = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })
    const headers = folded.rows.filter(row => row.workRun)
    expect(headers).toHaveLength(2)
    expect(headers[0]!.itemIndex).toBeLessThan(0)
    expect(headers[1]!.itemIndex).toBeLessThan(0)
    expect(headers[0]!.itemIndex).not.toBe(headers[1]!.itemIndex)
  })
})

describe('foldTurnWorkRows: loadOlder anchor', () => {
  const foldedFor = (items: TranscriptItem[]) => foldTurnWorkRows(rows(items), {
    presentation: visibleStandard,
    workRunOverrides: new Map(),
    working: false,
  })

  const turn = (prefix: string): TranscriptItem[] => [
    user(`${prefix}-u`, 'do the work'),
    thinking(`${prefix}-t`),
    toolOnly(`${prefix}-r1`, 'Read'),
    toolOnly(`${prefix}-r2`, 'Read'),
    assistant(`${prefix}-f`, 'final answer'),
    result(`${prefix}-res`),
  ]

  it('shifts firstItemIndex by newly rendered front rows, not by the seq delta', () => {
    const before = foldedFor(turn('t'))
    expect(ids(before.rows)).toEqual(['t-u', 'work:t-u:start', 't-f', 't-res'])
    const first = advanceRowAnchor(initialRowAnchor(), before.rows, 100)
    expect(first.index).toBe(100)

    const after = foldedFor([...turn('o'), ...turn('t')])
    expect(ids(after.rows)).toEqual([
      'o-u', 'work:o-u:start', 'o-f', 'o-res',
      't-u', 'work:t-u:start', 't-f', 't-res',
    ])

    // The older page also moves the store's oldestSeq (100 -> 50). The
    // anchor must follow the ROW delta (4), never the seq delta (50).
    const next = advanceRowAnchor(first, after.rows, 50)
    expect(next.index).toBe(96)
    expect(next.frontShift).toBe(4)
  })

  it('does not re-anchor when a prepended page re-keys the head run', () => {
    // The head user is paged out, so the run id falls back to the first
    // process row. Loading the head user re-keys it to work:u1:start while
    // the visible row count ahead of the surviving tail stays the same —
    // a head replacement, not a rebuild.
    const partial = (): TranscriptItem[] => [
      thinking('t1'),
      toolOnly('r1', 'Read'),
      toolOnly('r2', 'Read'),
      thinking('t2'),
      assistant('f1', 'final answer'),
      result('res1'),
    ]
    const before = foldedFor(partial())
    expect(ids(before.rows)).toEqual(['t1', 'work:t1:start', 'f1', 'res1'])
    const first = advanceRowAnchor(initialRowAnchor(), before.rows)

    const after = foldedFor([user('u1', 'do the work'), ...partial()])
    expect(ids(after.rows)).toEqual(['u1', 'work:u1:start', 'f1', 'res1'])

    const next = advanceRowAnchor(first, after.rows)
    expect(next.index).toBe(first.index)
    expect(next.frontShift).toBe(0)
  })

  it('keeps the anchor contract when compact folds intermediate replies too', () => {
    const turnWithReply = (prefix: string): TranscriptItem[] => [
      user(`${prefix}-u`, 'do the work'),
      thinking(`${prefix}-t`),
      toolOnly(`${prefix}-r1`, 'Read'),
      assistant(`${prefix}-m`, 'intermediate narration'),
      toolOnly(`${prefix}-r2`, 'Read'),
      assistant(`${prefix}-f`, 'final answer'),
      result(`${prefix}-res`),
    ]
    const foldCompactFor = (items: TranscriptItem[]) => foldTurnWorkRows(rows(items), {
      presentation: foldCompact,
      workRunOverrides: new Map(),
      working: false,
    })

    const before = foldCompactFor(turnWithReply('t'))
    expect(ids(before.rows)).toEqual(['t-u', 'work:t-u:start', 't-f', 't-res'])
    const first = advanceRowAnchor(initialRowAnchor(), before.rows, 100)

    const after = foldCompactFor([...turnWithReply('o'), ...turnWithReply('t')])
    const next = advanceRowAnchor(first, after.rows, 50)
    expect(next.index).toBe(96)
    expect(next.frontShift).toBe(4)
  })
})

describe('foldTurnWorkRows: compact intermediate replies', () => {
  it('folds earlier prose but keeps the latest prose while running', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'do the work'),
      assistant('m1', 'first narration'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      thinking('t2'),
      assistant('m2', 'latest narration'),
    ]), {
      presentation: { ...foldCompact, liveTailRows: 0 },
      workRunOverrides: new Map(),
      working: true,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'm2'])
    expect(folded.rows[1]!.workRun?.summary).toMatchObject({ rows: 4, replies: 1 })
    expect(folded.rows[1]!.workRun?.state).toBe('running')
  })
  it('keeps the last prose visible when a tool call follows the answer', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'do the work'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      assistant('f1', 'final answer'),
      toolOnly('b1', 'Bash'),
      result('res1'),
    ]), {
      presentation: foldCompact,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'f1', 'b1', 'res1'])
  })
})

describe('foldTurnWorkRows: reasoning split from the reply', () => {
  const mixedTurn = (): TranscriptItem[] => [
    user('u1', 'do the work'),
    thinking('t1'),
    toolOnly('r1', 'Read'),
    toolOnly('r2', 'Read'),
    combined('m1', [
      { type: 'thinking', thinking: 'reasoning about the reply' },
      { type: 'text', text: 'intermediate reply' },
      { type: 'tool_use', id: 'm1-tu', name: 'Bash', input: {} },
    ]),
    assistant('f1', 'final answer'),
    result('res1'),
  ]

  it('folds the reasoning into the run and keeps the reply visible', () => {
    const folded = foldTurnWorkRows(rows(mixedTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'm1:r1', 'm1:r2', 'f1', 'res1'])
    expect(folded.rows[1]!.workRun?.memberIds).toEqual(expect.arrayContaining(['t1', 'r1', 'm1:r0']))
    expect(folded.rows[1]!.workRun?.memberIds).not.toContain('m1:r1')
    expect(folded.rows[1]!.workRun?.summary).toMatchObject({ thoughts: 2, replies: 0 })
  })

  it('folds the reply too under compact', () => {
    const folded = foldTurnWorkRows(rows(mixedTurn()), {
      presentation: foldCompact,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'f1', 'res1'])
    expect(folded.rows[1]!.workRun?.summary).toMatchObject({ thoughts: 2, replies: 1, rows: 5 })
  })

  it("folds the final answer's reasoning while keeping its text", () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'do the work'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      toolOnly('r2', 'Read'),
      combined('f1', [
        { type: 'thinking', thinking: 'final reasoning' },
        { type: 'text', text: 'final answer' },
      ]),
      result('res1'),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'f1:r1', 'res1'])
    expect(folded.rows[1]!.workRun?.memberIds).toContain('f1:r0')
    expect(folded.rows[1]!.workRun?.memberIds).not.toContain('f1:r1')
  })

  it('folds a lone reasoning run before the final answer', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'do the work'),
      combined('f1', [
        { type: 'thinking', thinking: 'final reasoning' },
        { type: 'text', text: 'final answer' },
      ]),
      result('res1'),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    // The lone reasoning row still folds; the header hides one thinking line.
    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'f1:r1', 'res1'])
    expect(folded.rows[1]!.workRun).toMatchObject({ state: 'done', hiddenCount: 1 })
    expect(folded.rows[1]!.workRun?.summary).toMatchObject({ rows: 1, thoughts: 1 })
    expect(folded.rows[1]!.workRun?.memberIds).toEqual(['f1:r0'])
  })

  it('keeps a lone tool group visible (the guard still applies)', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'do the work'),
      toolOnly('r1', 'Read'),
      assistant('f1', 'final answer'),
      result('res1'),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'r1', 'f1', 'res1'])
    expect(folded.rows.filter(r => r.workRun)).toHaveLength(0)
  })
})

describe('foldTurnWorkRows: work after the answer', () => {
  it('folds work after the final answer into its own completed run', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'do the work'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      toolOnly('r2', 'Read'),
      assistant('f1', 'final answer'),
      thinking('t2'),
      toolOnly('b1', 'Bash'),
      result('res1'),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'f1', 'work:u1:f1', 'res1'])
    expect(ids(folded.rows[3]!.workRun!.memberRows)).toEqual(['t2', 'b1'])
    expect(folded.rows[3]!.workRun).toMatchObject({ state: 'done', open: false })
  })

  it('folds work after the latest prose into its own running run', () => {
    const folded = foldTurnWorkRows(rows([
      user('u1', 'do the work'),
      thinking('t1'),
      toolOnly('r1', 'Read'),
      toolOnly('r2', 'Read'),
      assistant('m1', 'latest prose'),
      thinking('t2'),
      toolOnly('b1', 'Bash'),
    ]), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: true,
    })

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 'm1', 'work:u1:m1'])
    expect(ids(folded.rows[3]!.workRun!.memberRows)).toEqual(['t2', 'b1'])
    expect(folded.rows[3]!.workRun).toMatchObject({ state: 'running', open: false, liveTail: 2 })
  })
})
