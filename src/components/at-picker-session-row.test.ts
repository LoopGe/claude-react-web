import { describe, expect, it } from 'vitest'
import { isOfferableSession, sessionAtRow } from './at-picker-session-row'
import { statusT } from '../test-utils/i18n'
import type { SessionInfo } from '../types'

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'abc12345-xxxx',
    running: true,
    working: false,
    terminated: false,
    error: null,
    phase: 'idle',
    model: 'test-model',
    messageCount: 3,
    subscribers: 0,
    ...overrides,
  } as SessionInfo
}

const atRow = (s: SessionInfo, currentId?: string) => sessionAtRow(s, currentId, statusT)

describe('sessionAtRow — what the @ menu offers', () => {
  it('drops the current session (a self-reference buys nothing)', () => {
    const s = makeSession({ id: 'self' })
    expect(isOfferableSession(s, 'self')).toBe(false)
    expect(atRow(s, 'self')).toBeNull()
  })

  it('drops a side chat (its transcript is a subset of the parent row)', () => {
    const s = makeSession({ parentId: 'parent-id' })
    expect(atRow(s, 'self')).toBeNull()
  })

  it('offers everything but side chats when the composer has no id yet', () => {
    // `sessionId` is optional on the composer; an unknown self must not hide
    // every candidate.
    expect(atRow(makeSession({ id: 's1' }), undefined)).not.toBeNull()
    expect(atRow(makeSession({ id: 's1', parentId: 'p' }), undefined)).toBeNull()
  })

  it('keeps an ordinary session and labels it with the title', () => {
    const row = atRow(makeSession({ id: 's1', title: '  Auth refactor ', cwd: 'C:\\work' }), 'self')
    expect(row).toMatchObject({ kind: 'session', id: 's1', label: 'Auth refactor', subtitle: 'C:\\work' })
  })

  it('falls back to the short id when the title is blank', () => {
    const row = atRow(makeSession({ id: 'abcdefgh-rest', title: '   ' }), 'self')
    expect(row?.label).toBe('Session abcdefgh')
  })

  it('omits the subtitle when the session has no cwd', () => {
    const row = atRow(makeSession({ id: 's1' }), 'self')
    expect(row).not.toBeNull()
    expect(row).not.toHaveProperty('subtitle')
  })
})

describe('sessionAtRow — status comes from the sidebar fold', () => {
  it('marks an actively working session with the pulsing dot', () => {
    const row = atRow(makeSession({ working: true }), 'self')
    expect(row?.status).toBe('working')
    expect(row?.statusText).toBe('Working on a turn')
  })

  it('marks a background-subagent wait as waiting', () => {
    const row = atRow(makeSession({ backgroundSubagentCount: 2 }), 'self')
    expect(row?.status).toBe('waiting')
    expect(row?.statusText).toBe('Waiting for 2 background subagents')
  })

  it('keeps a terminated session pickable and names the reason', () => {
    // The transcript of an ended session is still a valid snapshot, so the row
    // is offered — the dot only explains what the user is referencing.
    const row = atRow(makeSession({ running: false, terminated: true, terminatedReason: 'process_killed' }), 'self')
    expect(row?.status).toBe('ended')
    expect(row?.statusText).toBe('Session ended: process killed')
  })

  it('marks a dormant session with the hollow ring, without a redundant sentence', () => {
    const row = atRow(makeSession({ running: false }), 'self')
    expect(row?.status).toBe('dormant')
    expect(row).not.toHaveProperty('statusText')
  })

  it('keeps the failed-resume sentence on a dormant session that carries an error', () => {
    const row = atRow(makeSession({ running: false, error: 'CLI binary missing' }), 'self')
    expect(row?.status).toBe('dormant')
    expect(row?.statusText).toBe('Resume failed: CLI binary missing')
  })

  it('leaves a live idle session unmarked (no dot or sentence)', () => {
    const row = atRow(makeSession({ running: true, working: false }), 'self')
    expect(row).not.toBeNull()
    expect(row).not.toHaveProperty('status')
    expect(row).not.toHaveProperty('statusText')
  })
})
