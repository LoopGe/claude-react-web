import { describe, it, expect } from 'vitest'
import { shouldHideByDefault, isLocalCommandLogUserMessage, isHumanUserMessage, computeWaiting, computeTurnActive, countTaskActivity, countQueuedUserTurns, getActiveWorktree, subagentChildArgSummary, getSubagentChildStarts, toTranscriptItem, autoTitleDescription, autoTitleImages, titleRegenerationInput, parseTaskNotification } from './normalize'
import type { SdkMessage, TaskRecordUi } from '../types'
import type { ImageAttachmentRef } from '../../shared/image-attachment'
import { TERMINAL_TASK_STATUSES } from '../../shared/tasks.js'

function task(overrides: Partial<TaskRecordUi> = {}): TaskRecordUi {
  return { taskId: 't', description: 'work', status: 'running', updatedAt: 0, ...overrides }
}

/** Build a top-level `user` message with the given text content (string or
 *  text-block array), mirroring how the CLI writes slash-command logs. */
function userMsg(text: string, uuid = 'u1'): SdkMessage {
  return {
    type: 'user',
    uuid,
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
  } as unknown as SdkMessage
}

/** Same shape but content as a single text block (the array form the SDK
 *  uses for multimodal / structured user input). */
function userMsgBlocks(text: string, uuid = 'u1'): SdkMessage {
  return {
    type: 'user',
    uuid,
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as unknown as SdkMessage
}

/** Build a top-level `assistant` message carrying the given tool_use blocks. */
function asstTools(blocks: Array<Record<string, unknown>>, uuid = 'a1'): SdkMessage {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: blocks },
    parent_tool_use_id: null,
  } as unknown as SdkMessage
}

const enterWorktree = (input: Record<string, unknown>, id = 'wt-1') => ({ type: 'tool_use', id, name: 'EnterWorktree', input })
const exitWorktree = (id = 'wt-x') => ({ type: 'tool_use', id, name: 'ExitWorktree', input: { action: 'keep' } })

describe('parseTaskNotification', () => {
  it('forwards the inline result from a system task notification', () => {
    expect(parseTaskNotification({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'agent-1',
      tool_use_id: 'tu-agent',
      status: 'completed',
      summary: 'Agent finished',
      result: 'real final report',
    } as unknown as SdkMessage)).toEqual({
      toolUseId: 'tu-agent',
      status: 'completed',
      summary: 'Agent finished',
      result: 'real final report',
    })
  })
})

describe('computeWaiting', () => {
  it('is false while the turn is active', () => {
    expect(computeWaiting({ turnActive: true, terminated: false, runningCount: 2, hasTranscriptBackground: false })).toBe(false)
  })

  it('is false when the session is terminated even with background work', () => {
    expect(computeWaiting({ turnActive: false, terminated: true, runningCount: 2, hasTranscriptBackground: true })).toBe(false)
  })

  it('stays mounted on the authoritative running task count alone (no transcript subagents)', () => {
    expect(computeWaiting({ turnActive: false, terminated: false, runningCount: 1, hasTranscriptBackground: false })).toBe(true)
  })

  it('stays mounted on transcript pending/background subagents alone', () => {
    expect(computeWaiting({ turnActive: false, terminated: false, runningCount: 0, hasTranscriptBackground: true })).toBe(true)
  })

  it('is false when nothing is running', () => {
    expect(computeWaiting({ turnActive: false, terminated: false, runningCount: 0, hasTranscriptBackground: false })).toBe(false)
  })
})

describe('computeTurnActive', () => {
  const base = { working: false, pendingTurnSince: null, hasActivePhase: false, terminated: false }

  it('is true for a server-reported working turn', () => {
    expect(computeTurnActive({ ...base, working: true })).toBe(true)
  })

  it('is true for the optimistic send bridge, before `working` arrives', () => {
    expect(computeTurnActive({ ...base, pendingTurnSince: 1234 })).toBe(true)
  })

  it('is true during an SDK auto-continuation turn (activePhase with working false)', () => {
    expect(computeTurnActive({ ...base, hasActivePhase: true })).toBe(true)
  })

  it('is false when nothing is running', () => {
    expect(computeTurnActive(base)).toBe(false)
  })

  it('is false on a terminated session for EVERY other input — the gate covers the whole predicate', () => {
    // The regression this pins: the terminated guard used to cover only the
    // `activePhase` term, so the optimistic send bridge (which outlives
    // termination by up to its 30s safety net) kept turnActive true and the
    // WorkingBubble mounted in its ACTIVE state on a dead session.
    for (const working of [false, true]) {
      for (const pendingTurnSince of [null, 1234]) {
        for (const hasActivePhase of [false, true]) {
          expect(computeTurnActive({ working, pendingTurnSince, hasActivePhase, terminated: true })).toBe(false)
        }
      }
    }
  })
})

describe('countTaskActivity', () => {
  // The counting rule is the one place the mount gate's equivalence rests on:
  // `indicator > 0 => all > 0` is what makes a separate `computeWaiting`
  // disjunct in shouldMountWorkingBubble dead logic (utils/task-actions). These
  // assert the relation HERE, where it is owned, and task-actions.test.ts then
  // derives its counts from this same function — so a change that lets
  // `indicator` count something the `all` pass skips fails there rather than
  // silently unmounting the WorkingBubble on a live session.
  const statuses = ['running', 'pending', 'paused', 'completed', 'failed', 'killed', 'stopped'] as const

  it('keeps indicator <= all for every status, ambient and skipTranscript combination', () => {
    // Expectations are pinned to a LITERAL, not to isTerminalTaskStatus: deriving
    // them from the predicate the implementation calls would make this
    // tautological (both sides would move together).
    const TERMINAL = ['completed', 'failed', 'killed', 'stopped']
    for (const status of statuses) {
      for (const ambient of [false, true]) {
        for (const skipTranscript of [false, true]) {
          const { all, indicator } = countTaskActivity([task({ status, ambient, skipTranscript })])
          expect(indicator).toBeLessThanOrEqual(all)
          // and the boundary cases are exact, so the relation is not vacuous
          expect(indicator).toBe(TERMINAL.includes(status) || ambient || skipTranscript ? 0 : 1)
          expect(all).toBe(TERMINAL.includes(status) ? 0 : 1)
        }
      }
    }
  })

  it('keeps indicator <= all across a mixed set, and equals all when nothing is housekeeping', () => {
    const mixed = [
      task({ taskId: 'a', status: 'running' }),
      task({ taskId: 'b', status: 'paused' }),
      task({ taskId: 'c', status: 'running', ambient: true }),
      task({ taskId: 'd', status: 'running', skipTranscript: true }),
      task({ taskId: 'e', status: 'completed' }),
      task({ taskId: 'f', status: 'stopped', ambient: true }),
    ]
    const { all, indicator } = countTaskActivity(mixed)
    expect(all).toBe(4) // a, b, c, d — the terminal e/f are excluded from both
    expect(indicator).toBe(2) // a, b
    expect(indicator).toBeLessThanOrEqual(all)

    // With no housekeeping at all, every non-terminal task is an indicator task
    // — the equality case the mount gate's implication is tightest at.
    const plain = [task({ taskId: 'a', status: 'running' }), task({ taskId: 'b', status: 'paused' })]
    const counts = countTaskActivity(plain)
    expect(counts.indicator).toBe(counts.all)
    expect(counts.all).toBe(2)
  })

  it('counts an empty task set as zeroes', () => {
    expect(countTaskActivity([])).toEqual({ all: 0, indicator: 0 })
  })

  it('pins the canonical terminal set, and treats exactly those statuses as terminal', () => {
    // Pinned to a LITERAL on both sides. The previous version iterated
    // TERMINAL_TASK_STATUSES and expected the outcome of isTerminalTaskStatus —
    // the same list the implementation reads — so it could never fail and could
    // not detect the drift it claimed to guard. Changing the canonical set now
    // fails here deliberately, and this single assertion covers every client
    // consumer, since they all read the shared list.
    expect([...TERMINAL_TASK_STATUSES].sort()).toEqual(['completed', 'failed', 'killed', 'stopped'])
    for (const status of ['completed', 'failed', 'killed', 'stopped'] as const) {
      expect(countTaskActivity([task({ status })])).toEqual({ all: 0, indicator: 0 })
    }
    for (const status of ['pending', 'running', 'paused'] as const) {
      expect(countTaskActivity([task({ status })])).toEqual({ all: 1, indicator: 1 })
    }
  })
})

describe('isLocalCommandLogUserMessage', () => {
  it('recognizes a /model command-name invocation (string content)', () => {
    expect(
      isLocalCommandLogUserMessage(
        userMsg(
          '<command-name>/model</command-name> <command-message>model</command-message> <command-args>ppio/pa/gpt-5.5</command-args>',
        ),
      ),
    ).toBe(true)
  })

  it('recognizes a local-command-stdout line', () => {
    expect(
      isLocalCommandLogUserMessage(userMsg('<local-command-stdout>Set model to zhipuai/glm-5.2</local-command-stdout>')),
    ).toBe(true)
  })

  it('recognizes a local-command-caveat line', () => {
    expect(
      isLocalCommandLogUserMessage(userMsg('<local-command-caveat>Caveat: The messages below were generated by the user while running local commands</local-command-caveat>')),
    ).toBe(true)
  })

  it('recognizes command-log markup carried as a text block array', () => {
    expect(isLocalCommandLogUserMessage(userMsgBlocks('<command-name>/model</command-name>'))).toBe(true)
  })

  it('tolerates leading whitespace before the markup', () => {
    expect(isLocalCommandLogUserMessage(userMsg('   <command-name>/model</command-name>'))).toBe(true)
  })

  it('is case-insensitive on the tag name', () => {
    expect(isLocalCommandLogUserMessage(userMsg('<COMMAND-NAME>/model</COMMAND-NAME>'))).toBe(true)
  })

  it('does NOT match a real user message that merely mentions the tag in prose', () => {
    expect(isLocalCommandLogUserMessage(userMsg('what does <command-name> mean in the transcript?'))).toBe(false)
  })

  it('does NOT match an ordinary user prompt', () => {
    expect(isLocalCommandLogUserMessage(userMsg('review this gerrit change'))).toBe(false)
  })

  it('does NOT match a tool_result-bearing user frame (parent or not)', () => {
    const msg = {
      type: 'user',
      uuid: 'u1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
    expect(isLocalCommandLogUserMessage(msg)).toBe(false)
  })

  it('does NOT match a subagent-internal user frame (parent_tool_use_id set)', () => {
    const msg = {
      type: 'user',
      uuid: 'u1',
      message: { role: 'user', content: '<command-name>/model</command-name>' },
      parent_tool_use_id: 'call_x',
    } as unknown as SdkMessage
    expect(isLocalCommandLogUserMessage(msg)).toBe(false)
  })

  it('returns false for non-user message types', () => {
    expect(isLocalCommandLogUserMessage({ type: 'assistant', uuid: 'a1' } as unknown as SdkMessage)).toBe(false)
    expect(isLocalCommandLogUserMessage({ type: 'system', subtype: 'init' } as unknown as SdkMessage)).toBe(false)
  })
})

describe('shouldHideByDefault', () => {
  it('hides a /model command-name log', () => {
    expect(shouldHideByDefault(userMsg('<command-name>/model</command-name> <command-message>model</command-message>'))).toBe(true)
  })

  it('hides a local-command-stdout log', () => {
    expect(shouldHideByDefault(userMsg('<local-command-stdout>Set model to ppio/pa/gpt-5.5</local-command-stdout>'))).toBe(true)
  })

  it('does NOT hide an ordinary user prompt', () => {
    expect(shouldHideByDefault(userMsg('review 这笔 change https://gerrit.example/c/123'))).toBe(false)
  })

  it('hides non-error/non-compact/non-retry system frames (unchanged behavior)', () => {
    expect(shouldHideByDefault({ type: 'system', subtype: 'init' } as unknown as SdkMessage)).toBe(true)
  })

  it('keeps error / compact_boundary system frames visible (unchanged)', () => {
    expect(shouldHideByDefault({ type: 'system', subtype: 'error' } as unknown as SdkMessage)).toBe(false)
    expect(shouldHideByDefault({ type: 'system', subtype: 'compact_boundary' } as unknown as SdkMessage)).toBe(false)
  })

  it('keeps local_command_output system frames visible (CLI /usage etc. output)', () => {
    expect(
      shouldHideByDefault({ type: 'system', subtype: 'local_command_output', content: 'cost: $0.01' } as unknown as SdkMessage),
    ).toBe(false)
  })

  it('keeps memory_recall system frames visible (auto-memory recall card)', () => {
    expect(
      shouldHideByDefault({ type: 'system', subtype: 'memory_recall', mode: 'select', memories: [] } as unknown as SdkMessage),
    ).toBe(false)
  })

  it('keeps model_refusal_no_fallback system frames visible (refusal notice, no retry leg)', () => {
    expect(
      shouldHideByDefault({ type: 'system', subtype: 'model_refusal_no_fallback' } as unknown as SdkMessage),
    ).toBe(false)
  })

  it('keeps plugin_install system frames visible (install status card)', () => {
    expect(
      shouldHideByDefault({ type: 'system', subtype: 'plugin_install', status: 'failed' } as unknown as SdkMessage),
    ).toBe(false)
  })

  it('keeps assistant messages visible', () => {
    expect(shouldHideByDefault({ type: 'assistant', uuid: 'a1' } as unknown as SdkMessage)).toBe(false)
  })

  it('hides command_lifecycle frames (CLI lifecycle marker, no renderable content)', () => {
    expect(
      shouldHideByDefault({
        type: 'command_lifecycle',
        command_uuid: 'c1',
        state: 'queued',
        uuid: 'm1',
        session_id: 's1',
      } as unknown as SdkMessage),
    ).toBe(true)
  })

  it('hides a <task-notification> user injection (output lives in TasksPanel)', () => {
    // Foldable wins over payload: a routable completion with an inline
    // <result> is hidden here and rendered in the TasksPanel instead.
    expect(shouldHideByDefault({
      type: 'user',
      message: { content: [{ type: 'text', text: '<task-notification><tool-use-id>tu1</tool-use-id><status>completed</status><result>report body</result></task-notification>' }] },
    } as unknown as SdkMessage)).toBe(true)
  })

  it('still returns the item from toTranscriptItem (reducer needs the frame)', () => {
    const item = toTranscriptItem({
      type: 'user',
      uuid: 'u1',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: '<task-notification><tool-use-id>tu1</tool-use-id><status>completed</status></task-notification>' }] },
    } as unknown as SdkMessage)
    expect(item).not.toBeNull()
    expect(item!.hiddenByDefault).toBe(true)
    expect(item!.id).toBe('u1')
  })

  it('still returns a hidden status-only injection from toTranscriptItem', () => {
    // Hiding only gates RENDERING: the reducer's activeSubagents fold and the
    // disk backfill read this item, so a status-only notice must survive here
    // even though no row is painted.
    const item = toTranscriptItem({
      type: 'user',
      uuid: 'u2',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: '<task-notification><task-id>t2</task-id><status>stopped</status><summary>x</summary></task-notification>' }] },
    } as unknown as SdkMessage)
    expect(item).not.toBeNull()
    expect(item!.hiddenByDefault).toBe(true)
    expect(item!.id).toBe('u2')
  })

  it('hides a status-only injection with no <tool-use-id> (resume recovery notice)', () => {
    // The harness injects this once per abandoned background task per server
    // restart. It has no tool-use-id to fold and no result/event to render,
    // so its only possible presentation was a raw-XML neutral card.
    expect(shouldHideByDefault({
      type: 'user',
      message: { content: [{ type: 'text', text: '<task-notification><task-id>t1</task-id><output-file>/tmp/t1.output</output-file><status>stopped</status><summary>Background agent "x" didn\'t finish before the previous session ended</summary><note>No completion record was found.</note></task-notification>' }] },
    } as unknown as SdkMessage)).toBe(true)
  })

  it('keeps a payload-bearing injection with no <tool-use-id> visible (nothing to fold)', () => {
    // A monitor <event> (or an unroutable <result>) has no task record to
    // route to and no other render path — its neutral card is the only place
    // the payload can surface.
    expect(shouldHideByDefault({
      type: 'user',
      message: { content: [{ type: 'text', text: '<task-notification><task-id>m1</task-id><summary>Monitor event: "build"</summary><event>exe produced</event></task-notification>' }] },
    } as unknown as SdkMessage)).toBe(false)
    expect(shouldHideByDefault({
      type: 'user',
      message: { content: [{ type: 'text', text: '<task-notification><task-id>t1</task-id><status>completed</status><result>report</result></task-notification>' }] },
    } as unknown as SdkMessage)).toBe(false)
  })
})

describe('isHumanUserMessage', () => {
  it('does NOT classify a /model command-name log as human input', () => {
    expect(
      isHumanUserMessage(
        userMsg('<command-name>/model</command-name> <command-message>model</command-message> <command-args>ppio/pa/gpt-5.5</command-args>'),
      ),
    ).toBe(false)
  })

  it('does NOT classify a local-command-stdout log as human input', () => {
    expect(isHumanUserMessage(userMsg('<local-command-stdout>Set model to zhipuai/glm-5.2</local-command-stdout>'))).toBe(false)
  })

  it('does NOT classify an explicit compact summary as human input', () => {
    expect(isHumanUserMessage({
      type: 'user',
      uuid: 'summary-1',
      isCompactSummary: true,
      message: { role: 'user', content: 'This session is being continued from a previous conversation.' },
    } as unknown as SdkMessage)).toBe(false)
  })

  it('classifies an ordinary user prompt as human input', () => {
    expect(isHumanUserMessage(userMsg('review this gerrit change'))).toBe(true)
  })

  it('does NOT classify a tool_result-bearing user frame as human input', () => {
    const msg = {
      type: 'user',
      uuid: 'u1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
    expect(isHumanUserMessage(msg)).toBe(false)
  })
})

describe('countQueuedUserTurns', () => {
  const userWith = (fields: Record<string, unknown>, uuid = 'u1'): SdkMessage =>
    ({ type: 'user', uuid, message: { role: 'user', content: 'hi' }, parent_tool_use_id: null, ...fields }) as unknown as SdkMessage

  it('counts only server-acked but not-yet-consumed top-level user turns', () => {
    expect(countQueuedUserTurns([
      // optimistic placeholder: not even server-acked yet
      userWith({}),
      // sitting in the input queue behind an in-flight turn
      userWith({ receivedAt: 100 }, 'u2'),
      // consumed by the SDK
      userWith({ receivedAt: 100, consumedAt: 150 }, 'u3'),
      // assistant traffic never queues
      { type: 'assistant', uuid: 'a1' } as unknown as SdkMessage,
      // tool_result-bearing user frames are never top-level turns
      { type: 'user', uuid: 't1', parent_tool_use_id: 'tool-1', message: { role: 'user', content: [] } } as unknown as SdkMessage,
    ])).toBe(1)
  })

  it('returns 0 for an empty transcript', () => {
    expect(countQueuedUserTurns([])).toBe(0)
  })

  it('does not count an acknowledged compact summary as queued input', () => {
    expect(countQueuedUserTurns([
      userWith({ receivedAt: 100, isCompactSummary: true }, 'summary-1'),
    ])).toBe(0)
  })

  it('does not count tool_result or task-notification user frames even when parent is null', () => {
    // SDK 0.3.143 delivers MAIN-THREAD tool_results with parent_tool_use_id
    // null, and harness task-notification injections are null-parent text
    // frames — neither ever sits in the input queue. Regression for the
    // phantom "queuedInputs=90" miscount (all 90 were tool_results).
    expect(countQueuedUserTurns([
      {
        type: 'user', uuid: 't1', parent_tool_use_id: null, receivedAt: 100,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] },
      } as unknown as SdkMessage,
      {
        type: 'user', uuid: 'n1', parent_tool_use_id: null, receivedAt: 100,
        message: { role: 'user', content: [{ type: 'text', text: '<task-notification><task-id>t</task-id><status>completed</status></task-notification>' }] },
      } as unknown as SdkMessage,
    ])).toBe(0)
  })
})

describe('getActiveWorktree', () => {
  it('returns null for an empty or non-worktree transcript', () => {
    expect(getActiveWorktree([])).toBeNull()
    expect(getActiveWorktree([
      asstTools([{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'a.txt' } }]),
      userMsgBlocks('ok'),
    ])).toBeNull()
  })

  it('is active with the entered name + enter message uuid after EnterWorktree', () => {
    const enter = asstTools([enterWorktree({ name: 'feature-auth' })], 'a-enter')
    expect(getActiveWorktree([enter])).toEqual({ name: 'feature-auth', enterMsgId: 'a-enter' })
  })

  it('falls back to the path basename when EnterWorktree carries only input.path', () => {
    expect(getActiveWorktree([
      asstTools([enterWorktree({ path: '/repo/.claude/worktrees/feishu-plugin' })], 'a-enter'),
    ])).toEqual({ name: 'feishu-plugin', enterMsgId: 'a-enter' })
  })

  it('clears to null once a later ExitWorktree lands', () => {
    const msgs = [
      asstTools([enterWorktree({ name: 'feature-auth' })], 'a-enter'),
      asstTools([exitWorktree()], 'a-exit'),
    ]
    expect(getActiveWorktree(msgs)).toBeNull()
  })

  it('is still active after EnterWorktree with no later Exit (live or replay join)', () => {
    expect(getActiveWorktree([
      userMsgBlocks('start'),
      asstTools([enterWorktree({ name: 'feature-auth' })], 'a-enter'),
      userMsgBlocks('more work'),
    ])).toEqual({ name: 'feature-auth', enterMsgId: 'a-enter' })
  })

  it('keeps the most recent unmatched Enter over multiple EnterWorktree calls', () => {
    const msgs = [
      asstTools([enterWorktree({ name: 'one' })], 'a1'),
      asstTools([enterWorktree({ name: 'two' })], 'a2'),
    ]
    expect(getActiveWorktree(msgs)).toEqual({ name: 'two', enterMsgId: 'a2' })
  })

  it('ignores non-assistant frames and does not treat them as exits', () => {
    expect(getActiveWorktree([
      asstTools([enterWorktree({ name: 'feature-auth' })], 'a-enter'),
      userMsgBlocks('interrupt note'),
    ])).toEqual({ name: 'feature-auth', enterMsgId: 'a-enter' })
  })
})

describe('subagentChildArgSummary', () => {
  it('prefers command for Bash-shaped input', () => {
    expect(subagentChildArgSummary({ command: 'ls server/auth' })).toBe('ls server/auth')
  })

  it('prefers file_path for Read/Write/Edit-shaped input, shortened to the last two segments', () => {
    // An absolute repo path is mostly redundant prefix; keeping the last two
    // segments leaves the informative tail visible inside the row's ellipsis.
    expect(subagentChildArgSummary({ file_path: 'server/auth/middleware.ts' })).toBe('auth/middleware.ts')
  })

  it('shortens a long absolute path (and normalises Windows separators)', () => {
    expect(subagentChildArgSummary({ file_path: 'D:\\codes\\claude-react-web\\src\\hooks\\useScheduledSends.ts' }))
      .toBe('hooks/useScheduledSends.ts')
    expect(subagentChildArgSummary({ path: '/home/u/proj/src/session-store/reducer.ts' }))
      .toBe('session-store/reducer.ts')
  })

  it('keeps a path that is already two segments or fewer', () => {
    expect(subagentChildArgSummary({ file_path: 'src/index.ts' })).toBe('src/index.ts')
    expect(subagentChildArgSummary({ file_path: 'README.md' })).toBe('README.md')
  })

  it('does NOT shorten a command that merely contains a path (spaces mean prose/shell)', () => {
    expect(subagentChildArgSummary({ command: 'ls src/hooks/nested/deep' })).toBe('ls src/hooks/nested/deep')
  })

  it('uses pattern for Grep/Glob and url for WebFetch', () => {
    expect(subagentChildArgSummary({ pattern: 'skipAuth|bypass' })).toBe('skipAuth|bypass')
    expect(subagentChildArgSummary({ url: 'https://example.com' })).toBe('https://example.com')
  })

  it('collapses whitespace and truncates a long value', () => {
    // Input carries genuine runs of whitespace (newlines + double spaces) so
    // the collapse is actually exercised — a single-spaced input would pass
    // even with the collapse removed.
    const out = subagentChildArgSummary({ command: 'echo one\n\n   two\t\tthree' })
    expect(out).toBe('echo one two three')
    const long = subagentChildArgSummary({ command: 'echo ' + 'x'.repeat(200) })
    expect(long.length).toBeLessThanOrEqual(81) // 80 + ellipsis
  })

  it('keeps a URL intact (host + path are both meaningful)', () => {
    expect(subagentChildArgSummary({ url: 'https://example.com/a/b/c' }))
      .toBe('https://example.com/a/b/c')
  })

  it('keeps a slash-bearing Grep pattern intact', () => {
    expect(subagentChildArgSummary({ pattern: 'src/.*\\.tsx' })).toBe('src/.*\\.tsx')
  })

  it('prefers description over prompt so a nested Agent row matches its card label', () => {
    // getSubagentStarts labels the card from `description`; the row preview
    // must pick the same field or the two render different strings.
    expect(subagentChildArgSummary({ description: 'analyze auth', prompt: 'a much longer prompt body' }))
      .toBe('analyze auth')
  })

  it('falls back to the first stringy value, then empty string', () => {
    expect(subagentChildArgSummary({ weird_key: 'some value' })).toBe('some value')
    expect(subagentChildArgSummary({ n: 5, flag: true })).toBe('')
    expect(subagentChildArgSummary(undefined)).toBe('')
    expect(subagentChildArgSummary(null)).toBe('')
  })
})

describe('getSubagentChildStarts', () => {
  const childFrame = (blocks: unknown[], parent: string | null = 'tu_sa'): SdkMessage =>
    ({ type: 'assistant', uuid: 'a-c', parent_tool_use_id: parent, message: { role: 'assistant', content: blocks } }) as unknown as SdkMessage

  it('returns every tool_use block (generic tools) with parentId = the message parent', () => {
    const { parentId, children } = getSubagentChildStarts(childFrame([
      { type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: 'ls' } },
      { type: 'text', text: 'thinking' },
      { type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: 'a.ts' } },
    ]))
    expect(parentId).toBe('tu_sa')
    expect(children.map((c) => c.toolName)).toEqual(['Bash', 'Read'])
    expect(children.every((c) => c.status === 'running')).toBe(true)
    expect(children[0].argSummary).toBe('ls')
  })

  it('returns empty when the frame has no parent_tool_use_id (a main-thread frame)', () => {
    expect(getSubagentChildStarts(childFrame([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }], null)))
      .toEqual({ parentId: '', children: [] })
  })

  it('returns empty for a non-assistant message', () => {
    expect(getSubagentChildStarts({ type: 'user', uuid: 'u', parent_tool_use_id: 'tu_sa', message: { role: 'user', content: 'hi' } } as unknown as SdkMessage))
      .toEqual({ parentId: '', children: [] })
  })
})

describe('toTranscriptItem — compact summary identity', () => {
  it('a plain user message after a compact_boundary item is NOT a summary (marker is the sole authority)', () => {
    // The regression: the live summary frame was dropped by the old echo
    // filter, so the adjacency heuristic mislabeled the next REAL user
    // message ("继续") as the recap context. The server now stamps the
    // marker at ingestion; position proves nothing.
    const user = toTranscriptItem({
      type: 'user', uuid: 'u-1', parent_tool_use_id: null,
      message: { role: 'user', content: '继续' }, receivedAt: 2000,
    } as unknown as SdkMessage)
    expect(user?.isCompactSummary).toBe(false)
  })

  it('derives isCompactSummary from the explicit marker (disk replay)', () => {
    const summary = toTranscriptItem({
      type: 'user',
      uuid: 'summary-1',
      isCompactSummary: true,
      message: { role: 'user', content: 'This session is being continued from a previous conversation.' },
      restoredFromDisk: true,
      receivedAt: 100,
    } as unknown as SdkMessage)
    expect(summary?.isCompactSummary).toBe(true)
    expect(summary?.deliveryStatus).toBeUndefined()
  })
})

describe('toTranscriptItem — empty result suppression', () => {
  const resultMsg = (extra: Record<string, unknown>): SdkMessage =>
    ({ type: 'result', uuid: 'r1', subtype: 'success', is_error: false, num_turns: 0, result: '', total_cost_usd: 0, ...extra } as unknown as SdkMessage)

  it('drops a no-op result frame so it never renders a footer', () => {
    expect(toTranscriptItem(resultMsg({}))).toBeNull()
  })

  it('keeps a real result frame (turns / text / error)', () => {
    expect(toTranscriptItem(resultMsg({ num_turns: 1, result: 'done' }))).not.toBeNull()
    expect(toTranscriptItem(resultMsg({ result: '/usage output' }))).not.toBeNull()
    expect(toTranscriptItem(resultMsg({ is_error: true, subtype: 'error_during_execution' }))).not.toBeNull()
  })
})

describe('autoTitleDescription', () => {
  it('prefers the typed text over the composed message', () => {
    expect(autoTitleDescription('fix the bug', 'Attached: src/a.ts\n\nfix the bug')).toBe('fix the bug')
  })
  it('falls back to the composed message for image-only sends', () => {
    expect(autoTitleDescription('', 'Draft: ship it')).toBe('Draft: ship it')
  })
  it('truncates to 300 chars', () => {
    const long = 'x'.repeat(400)
    expect(autoTitleDescription(long, long).length).toBe(300)
  })
})

describe('autoTitleImages', () => {
  it('wraps published refs in the image-block wire shape and drops legacy drafts', () => {
    const attachment = { id: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 }
    const base = { id: 'img', data: '', mediaType: 'image/png' as const, width: 1, height: 1, size: 3, previewUrl: 'blob:x' }
    expect(autoTitleImages([{ ...base, attachment }, base])).toEqual([{ type: 'image', attachment }])
  })
})

describe('titleRegenerationInput', () => {
  const attachment = { id: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png' as const, bytes: 3, width: 1, height: 1 }
  const newerAttachment = { id: `sha256:${'b'.repeat(64)}`, mediaType: 'image/jpeg' as const, bytes: 4, width: 2, height: 2 }
  const imageBlock = { type: 'image', attachment }

  function userMsgWithImage(ref: ImageAttachmentRef | null, text = '', uuid = 'u1'): SdkMessage {
    return {
      type: 'user',
      uuid,
      message: {
        role: 'user',
        content: [
          ...(text ? [{ type: 'text', text }] : []),
          ...(ref ? [{ type: 'image', attachment: ref }] : []),
        ],
      },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
  }

  it('joins the most recent human-typed turns, most recent last', () => {
    const messages = [userMsg('first thing'), userMsg('second thing'), userMsg('latest thing')]
    expect(titleRegenerationInput(messages)).toEqual({
      description: 'first thing second thing latest thing',
      images: [],
    })
  })

  it('excludes tool_result/user messages fed back by the SDK', () => {
    const toolResult = {
      type: 'user',
      uuid: 'tr1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'the output' }] },
      parent_tool_use_id: 't1',
    } as unknown as SdkMessage
    expect(titleRegenerationInput([userMsg('real input'), toolResult]).description).toBe('real input')
  })

  it('handles array-form text blocks (multimodal) from the user', () => {
    expect(titleRegenerationInput([userMsgBlocks('an image caption')]).description).toBe('an image caption')
  })

  it('returns empty text and images when there are no human-typed turns', () => {
    expect(titleRegenerationInput([])).toEqual({ description: '', images: [] })
  })

  it('caps at five turns and 600 characters', () => {
    const many = Array.from({ length: 10 }, (_, i) => userMsg(`turn ${i}`, `u${i}`))
    expect(titleRegenerationInput(many).description).toBe('turn 5 turn 6 turn 7 turn 8 turn 9')
    const long = 'x'.repeat(2000)
    expect(titleRegenerationInput([userMsg(long)]).description.length).toBe(600)
  })

  it('finds the latest human text behind a long assistant/tool tail', () => {
    const noise: SdkMessage[] = []
    for (let i = 0; i < 40; i++) {
      noise.push(asstTools([{ type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: `/f${i}` } }], `a${i}`))
      noise.push({
        type: 'user',
        uuid: `tr${i}`,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }] },
        parent_tool_use_id: `t${i}`,
      } as unknown as SdkMessage)
    }
    expect(titleRegenerationInput([userMsg('refactor the auth flow', 'u0'), ...noise]).description)
      .toBe('refactor the auth flow')
  })

  it('supplies the newest image from an image-only tail without walking past the turn cap', () => {
    const imgOnly = Array.from({ length: 11 }, (_, i) =>
      userMsgWithImage(i === 10 ? attachment : null, '', `img${i}`))
    const messages = [userMsg('the opener', 'first'), ...imgOnly]
    expect(titleRegenerationInput(messages)).toEqual({ description: '', images: [imageBlock] })
  })

  it('prefers the newest image within the recent window', () => {
    const messages = [
      userMsgWithImage(attachment, 'first', 'u1'),
      userMsgWithImage(newerAttachment, 'second', 'u2'),
    ]
    expect(titleRegenerationInput(messages).images).toEqual([
      { type: 'image', attachment: newerAttachment },
    ])
  })

  it('ignores legacy inline base64 image blocks (no store ref to send)', () => {
    const legacy = {
      type: 'user',
      uuid: 'legacy',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } },
          { type: 'text', text: 'see image' },
        ],
      },
      parent_tool_use_id: null,
    } as unknown as SdkMessage
    expect(titleRegenerationInput([legacy])).toEqual({ description: 'see image', images: [] })
  })
})
