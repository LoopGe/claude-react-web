// @vitest-environment node
// Pure row-model tests: no DOM, no React.
import { describe, expect, it } from 'vitest'
import type { SdkMessage } from '../../types'
import type { TranscriptItem } from '../../session-store/types'
import { buildTranscriptRows, type TranscriptRow } from './transcript-rows'
import {
  foldTurnWorkRows,
  hasAssistantText,
  isAlwaysVisibleRow,
  isProcessRow,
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
    expect(folded.workRuns).toHaveLength(2)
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
    const runId = initial.workRuns[0]!.id

    const expanded = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map([[runId, true]]),
      working: false,
    })

    expect(ids(expanded.rows)).toEqual([
      'u1',
      runId,
      't1',
      'r1',
      'm1',
      'work:u1:m1',
      'f1',
      'res1',
    ])
    expect(expanded.rows[1]!.workRun?.open).toBe(true)
    expect(expanded.rows[1]!.workRun?.hiddenCount).toBe(0)
  })

  it('forces the active search target open', () => {
    const initial = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })
    const run = initial.workRuns[0]!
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
    const runId = opened.workRuns[0]!.id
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
    const runId = base.workRuns[0]!.id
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

    expect(ids(folded.rows)).toEqual(['u1', 'work:u1:start', 't2', 'b1'])
    expect(folded.rows[1]!.workRun).toMatchObject({
      state: 'running',
      open: false,
      liveTail: 2,
      hiddenCount: 2,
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

    expect(running.workRuns[0]!.id).toBe('work:u1:start')
    expect(completed.workRuns[0]!.id).toBe(running.workRuns[0]!.id)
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

    expect(ids(folded.rows)).toEqual([
      'u1',
      'work:u1:start',
      't1',
      'r1',
      'u2',
      'work:u1:u2',
      't2',
      'b1',
    ])
  })

  it('does not fold an open turn when the session is idle (partial history)', () => {
    const folded = foldTurnWorkRows(rows(runningItems()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })

    expect(folded.workRuns).toHaveLength(0)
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

    expect(folded.workRuns[0]!.state).toBe('running')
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
    expect(folded.workRuns).toHaveLength(0)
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
    expect(folded.workRuns).toHaveLength(0)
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
})

describe('foldTurnWorkRows: index maps', () => {
  it('maps every member item index and row id while collapsed', () => {
    const folded = foldTurnWorkRows(rows(longTurn()), {
      presentation: visibleStandard,
      workRunOverrides: new Map(),
      working: false,
    })
    const first = folded.workRuns[0]!
    const header = folded.rows[1]!.workRun!

    expect(new Set(first.memberIds)).toEqual(new Set(['t1', 'r1', 'r2']))
    expect(header.members).toHaveLength(3)
    for (const index of header.memberItemIndices) {
      expect(folded.workRunByItemIndex.get(index)).toBe(first.id)
    }
    for (const id of first.memberIds) {
      expect(folded.workRunByRowId.get(id)).toBe(first.id)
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