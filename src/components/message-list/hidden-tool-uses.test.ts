// @vitest-environment node
// The hidden-tool projection and its row-model effect (Present's card is
// replaced by the turn-tail delivery card). Pure, no DOM.
import { describe, expect, it } from 'vitest'
import type { Block, SdkMessage } from '../../types'
import type { ToolResultEntry, TranscriptItem } from '../../session-store/types'
import { makeResultConsumed } from './rendering'
import { isHiddenToolUseBlock, withoutHiddenToolUses } from './hidden-tool-uses'
import { splitMixedAssistantMessage } from './message-split'
import { buildTranscriptRows } from './transcript-rows'
import { summarizeToolGroup } from './tool-grouping'
import { summarizeWorkRun } from './work-run'

const never = () => false

function assistantWith(id: string, blocks: Block[]): TranscriptItem {
  return {
    id,
    msg: {
      type: 'assistant',
      uuid: id,
      parent_tool_use_id: null,
      message: { role: 'assistant', content: blocks },
    } as unknown as SdkMessage,
    plainText: '',
    isCompactSummary: false,
    hiddenByDefault: false,
  } as TranscriptItem
}

function toolResultFrame(id: string, toolUseId: string, isError = false): TranscriptItem {
  return {
    id,
    msg: {
      type: 'user',
      uuid: id,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseId, content: isError ? 'ENOENT' : 'Presented /a.txt', is_error: isError }],
      },
    } as unknown as SdkMessage,
    plainText: 'output',
    isCompactSummary: false,
    hiddenByDefault: false,
  } as TranscriptItem
}

const present = (id = 'p1'): Block => ({ type: 'tool_use', id, name: 'Present', input: { files: [{ path: 'a.txt' }] } })
const bash = (id = 'b1'): Block => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } })
const text = (value = 'done'): Block => ({ type: 'text', text: value })

const ok = (): ToolResultEntry => ({ content: 'Presented /a.txt', isError: false })
const failed = (): ToolResultEntry => ({ content: 'ENOENT', isError: true })

describe('withoutHiddenToolUses', () => {
  it('drops a successful Present block and keeps the other blocks', () => {
    const msg = assistantWith('a', [text('answer'), present()]).msg
    const projected = withoutHiddenToolUses(msg, new Map([['p1', ok()]]))
    expect(projected).not.toBe(msg)
    expect((projected.message?.content as Block[]).map((b) => b.type)).toEqual(['text'])
  })

  it('hides a pending (resultless) Present too — no raw-JSON flash in flight', () => {
    const msg = assistantWith('a', [present()]).msg
    expect(isHiddenToolUseBlock(present(), new Map())).toBe(true)
    expect((withoutHiddenToolUses(msg, new Map()).message?.content as Block[])).toEqual([])
  })

  it('keeps a failed Present visible (fail-visible)', () => {
    const msg = assistantWith('a', [present()]).msg
    const results = new Map([['p1', failed()]])
    expect(isHiddenToolUseBlock(present(), results)).toBe(false)
    expect(withoutHiddenToolUses(msg, results)).toBe(msg)
  })

  it('returns the same object when nothing is hidden and memoises the projection', () => {
    const msg = assistantWith('a', [bash()]).msg
    const results = new Map([['p1', ok()]])
    expect(withoutHiddenToolUses(msg, results)).toBe(msg)
    const mixed = assistantWith('a', [text(), present()]).msg
    expect(withoutHiddenToolUses(mixed, results)).toBe(withoutHiddenToolUses(mixed, results))
  })
})

describe('buildTranscriptRows with a hidden Present call', () => {
  const results = new Map([['p1', ok()]])
  const consumedFor = (entries: ReadonlyMap<string, ToolResultEntry>) =>
    makeResultConsumed(entries, new Map(), new Map(), new Set(), new Set(), new Set())

  it('drops a Present-only assistant row and its consumed result frame', () => {
    const { rows } = buildTranscriptRows({
      items: [assistantWith('a', [present()]), toolResultFrame('r', 'p1')],
      isResultConsumed: consumedFor(results),
      toolResults: results,
    })
    expect(rows).toEqual([])
  })

  it('keeps a mixed message as its remaining text row', () => {
    const { rows } = buildTranscriptRows({
      items: [assistantWith('a', [text('answer'), present()])],
      isResultConsumed: never,
      toolResults: results,
    })
    expect(rows.map((r) => r.id)).toEqual(['a'])
    expect((rows[0]!.msg.message?.content as Block[]).map((b) => b.type)).toEqual(['text'])
  })

  it('folds a Bash+Present tool row into a group holding only the Bash card', () => {
    const { rows } = buildTranscriptRows({
      items: [assistantWith('a', [bash(), present()])],
      isResultConsumed: never,
      toolResults: results,
      toolGrouping: 'grouped',
    })
    expect(rows).toHaveLength(1)
    const members = rows[0]!.toolGroup!.members
    expect(members).toHaveLength(1)
    expect((members[0]!.message?.content as Block[]).map((b) => b.name)).toEqual(['Bash'])
    const summary = summarizeToolGroup(members.flatMap((m) => (m.message?.content as Block[]).filter((b) => b.type === 'tool_use')), new Map())
    expect(summary.entries.map((e) => e.name)).toEqual(['Bash'])
  })

  it('keeps a failed Present call visible as an ordinary error row', () => {
    const errorResults = new Map([['p1', failed()]])
    const { rows } = buildTranscriptRows({
      items: [assistantWith('a', [present()])],
      isResultConsumed: consumedFor(errorResults),
      toolResults: errorResults,
    })
    expect(rows.map((r) => r.id)).toEqual(['a'])
    expect((rows[0]!.msg.message?.content as Block[]).map((b) => b.name)).toEqual(['Present'])
  })

  it('does not count a hidden Present call in the Work Run summary', () => {
    const { rows } = buildTranscriptRows({
      items: [assistantWith('a', [bash(), present()])],
      isResultConsumed: never,
      toolResults: results,
    })
    const summary = summarizeWorkRun(rows)
    expect(summary.toolCalls).toBe(1)
    expect(summary.commands).toBe(1)
  })

  it('keeps the split-run identity the search route joins on', () => {
    const item = assistantWith('a', [text('answer'), bash(), present()])
    const { rows } = buildTranscriptRows({
      items: [item],
      isResultConsumed: never,
      toolResults: results,
    })
    // The content run and the tool run come from the SAME projected message
    // the split search route splits, so the row join is by object identity.
    const runs = splitMixedAssistantMessage(withoutHiddenToolUses(item.msg, results))!
    expect(runs).toHaveLength(2)
    expect(rows.map((r) => r.msg)).toEqual(runs)
    expect(rows[1]!.msg).toBe(runs[1])
  })
})
