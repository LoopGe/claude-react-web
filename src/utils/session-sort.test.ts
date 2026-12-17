import { describe, expect, it } from 'vitest'
import {
  mergeSidebarOrder,
  reorderSidebarIds,
  sameSidebarBand,
  sidebarRank,
  sortSessionsForSidebar,
} from './session-sort'
import type { SessionInfo } from '../types'

function session(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return { id, phase: 'idle', ...overrides } as SessionInfo
}

describe('session-sort', () => {
  it('ranks pinned first, live middle, dormant last', () => {
    expect(sidebarRank(session('p', { pinned: true }))).toBe(0)
    expect(sidebarRank(session('a'))).toBe(1)
    expect(sidebarRank(session('d', { phase: 'dormant' }))).toBe(2)
  })

  it('keeps terminated sessions in the middle band', () => {
    expect(sidebarRank(session('t', { phase: 'terminated', terminated: true, running: false }))).toBe(1)
  })

  it('pinned dormant stays ahead of live and dormant sessions', () => {
    const list = [
      session('a'),
      session('d', { phase: 'dormant' }),
      session('pd', { phase: 'dormant', pinned: true }),
      session('b'),
    ]
    expect(sortSessionsForSidebar(list).map((s) => s.id)).toEqual(['pd', 'a', 'b', 'd'])
  })

  it('compares bands for move/reorder guards', () => {
    expect(sameSidebarBand(session('a'), { ...session('p'), pinned: true })).toBe(false)
    expect(sameSidebarBand(session('a'), { ...session('d'), phase: 'dormant' })).toBe(false)
    expect(sameSidebarBand(session('a'), session('b'))).toBe(true)
  })

  it('keeps dormant slots when reordering live sessions in the raw order', () => {
    const raw = [
      session('a'),
      session('b', { phase: 'dormant' }),
      session('c'),
      session('d'),
    ]
    // Rendered view: pinned -> live (a, c, d) -> dormant (b).
    expect(sortSessionsForSidebar(raw).map((s) => s.id)).toEqual(['a', 'c', 'd', 'b'])
    const ids = mergeSidebarOrder(raw, []).map((s) => s.id)
    const next = reorderSidebarIds(ids, 'd', 'c', 'before')
    // The raw order keeps b at its underlying slot; only c/d swap places.
    expect(next).toEqual(['a', 'b', 'd', 'c'])
    // Waking b restores it between a and d, not at the tail.
    const woke = next!.map((id) => (id === 'b' ? session('b') : session(id)))
    expect(sortSessionsForSidebar(woke).map((s) => s.id)).toEqual(['a', 'b', 'd', 'c'])
  })

  it('mergeSidebarOrder honours the saved order and hides side chats', () => {
    const list = [
      session('a'),
      session('side', { parentId: 'a' }),
      session('b'),
      session('c'),
    ]
    expect(mergeSidebarOrder(list, ['c', 'gone']).map((s) => s.id)).toEqual(['c', 'a', 'b'])
  })

  it('mergeSidebarOrder hides team members but keeps the lead', () => {
    const lead = session('lead', { team: { rootId: 'lead', name: 'lead', role: 'lead', enabled: true } })
    const member = session('worker', {
      team: { rootId: 'lead', name: 'worker', parentId: 'lead', role: 'member', enabled: true },
    })
    const plain = session('plain')
    expect(mergeSidebarOrder([lead, member, plain], ['worker', 'plain', 'lead']).map((s) => s.id))
      .toEqual(['plain', 'lead'])
  })

  it('is stable inside each band', () => {
    const list = [
      session('d1', { phase: 'dormant' }),
      session('a1'),
      session('p1', { pinned: true }),
      session('d2', { phase: 'dormant' }),
      session('a2'),
      session('p2', { pinned: true }),
    ]
    expect(sortSessionsForSidebar(list).map((s) => s.id)).toEqual([
      'p1',
      'p2',
      'a1',
      'a2',
      'd1',
      'd2',
    ])
  })
})
