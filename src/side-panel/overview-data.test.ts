import { describe, expect, it } from 'vitest'
import { lastResultUuid, mentionedPaths, runningItems, sessionStats } from './overview-data'
import type { SdkMessage, SessionInfo } from '../types'
import type { TaskRecordUi } from '../../shared/tasks'
import type { ActiveSubagent } from '../session-store/types'

const user = (content: unknown): SdkMessage => ({ type: 'user', message: { role: 'user', content } }) as SdkMessage
const result = (uuid: string): SdkMessage => ({ type: 'result', uuid }) as SdkMessage

describe('lastResultUuid', () => {
  it('returns the newest result frame uuid', () => {
    expect(lastResultUuid([result('r1'), user('hi'), result('r2'), user('again')])).toBe('r2')
  })

  it('is null before any turn closed', () => {
    expect(lastResultUuid([user('hi')])).toBeNull()
  })
})

describe('mentionedPaths', () => {
  it('lists path-shaped mentions newest first, deduped', () => {
    const messages = [
      user('look at @src/a.ts and @bob'),
      user([{ type: 'text', text: 'also @src/a.ts and @"docs/my notes.md" and @src/' }]),
    ]
    expect(mentionedPaths(messages)).toEqual([
      { path: 'src', dir: true },
      { path: 'docs/my notes.md', dir: false },
      { path: 'src/a.ts', dir: false },
    ])
  })

  it('skips tool results and caps the list', () => {
    const messages = [
      user([{ type: 'tool_result', content: '@x/y.ts' }]),
      user('@a/1.ts @a/2.ts @a/3.ts'),
    ]
    expect(mentionedPaths(messages, 2).map((m) => m.path)).toEqual(['a/3.ts', 'a/2.ts'])
  })
})

describe('runningItems', () => {
  const task = (over: Partial<TaskRecordUi>): TaskRecordUi =>
    ({ taskId: 't1', description: 'build', status: 'running', ...over }) as TaskRecordUi
  const agent = (over: Partial<ActiveSubagent>): ActiveSubagent =>
    ({ toolUseId: 'tu1', label: 'Explore', status: 'running', ...over }) as ActiveSubagent

  it('keeps live tasks and drops finished or ambient ones', () => {
    const items = runningItems(
      [task({}), task({ taskId: 't2', status: 'completed' }), task({ taskId: 't3', ambient: true })],
      [],
    )
    expect(items.map((i) => i.key)).toEqual(['task:t1'])
    expect(items[0].open).toEqual({ kind: 'task', taskId: 't1' })
  })

  it('opens agent tasks as subagents and does not repeat their live agent', () => {
    const items = runningItems(
      [task({ taskId: 't9', subagentType: 'general', toolUseId: 'tu1' })],
      [agent({}), agent({ toolUseId: 'tu2', label: 'Review' })],
    )
    expect(items.map((i) => i.key)).toEqual(['task:t9', 'agent:tu2'])
    expect(items[0].open).toEqual({ kind: 'subagent', toolUseId: 'tu1' })
  })
})

describe('sessionStats', () => {
  const session = (over: Partial<SessionInfo>): SessionInfo =>
    ({
      id: 's1',
      createdAt: 1_000,
      lastActivityAt: 9_000,
      subscribers: 1,
      messageCount: 42,
      running: true,
      terminated: false,
      working: false,
      phase: 'idle',
      ...over,
    }) as SessionInfo

  it('falls back to live session facts without a recap', () => {
    expect(sessionStats(session({}))).toEqual({
      turns: null,
      messages: 42,
      activeMs: null,
      tools: [],
      costUsd: 0,
      startedAt: 1_000,
      lastActiveAt: 9_000,
    })
  })

  it('reads turns / active / tools / cost from recap stats but keeps messages live', () => {
    const stats = sessionStats(
      session({
        messageCount: 120,
        recap: {
          status: 'ready',
          stats: {
            messageCount: 100,
            userTurns: 7,
            assistantTurns: 9,
            totalCostUsd: 0.1234,
            durationMs: 654_000,
            toolsUsed: ['Bash', 'Edit'],
          },
        },
      }),
    )
    expect(stats).toEqual({
      turns: 7,
      messages: 120,
      activeMs: 654_000,
      tools: ['Bash', 'Edit'],
      costUsd: 0.1234,
      startedAt: 1_000,
      lastActiveAt: 9_000,
    })
  })
})
