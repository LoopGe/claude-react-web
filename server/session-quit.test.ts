import { describe, expect, it } from 'vitest'
import { sessionInterruptsQuit, type SessionQuitFacts } from './session-quit.js'

const idle: SessionQuitFacts = {
  pendingTurns: 0,
  turnActive: false,
  pendingPermissions: 0,
  queueDepth: 0,
  clearing: false,
  handoffActive: false,
  backgroundTasks: 0,
}

describe('sessionInterruptsQuit', () => {
  it('is false for an idle session', () => {
    expect(sessionInterruptsQuit(idle)).toBe(false)
  })

  it.each<[string, Partial<SessionQuitFacts>]>([
    ['a pending turn', { pendingTurns: 1 }],
    ['a consumed turn', { turnActive: true }],
    ['a permission wait', { pendingPermissions: 1 }],
    ['queued provider input', { queueDepth: 1 }],
    ['an in-flight clear', { clearing: true }],
    ['an in-flight handoff summarize', { handoffActive: true }],
    ['a background task', { backgroundTasks: 1 }],
  ])('is true with %s', (_label, override) => {
    expect(sessionInterruptsQuit({ ...idle, ...override })).toBe(true)
  })
})