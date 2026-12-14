import { describe, expect, it } from 'vitest'
import {
  applyUiStateOps,
  arrayEqual,
  coerceUiState,
  coerceUiStateOp,
  diffCollapsedOps,
  diffGroupOps,
  type UiStateSnapshot,
} from './ui-state'

const empty = (): UiStateSnapshot => ({ groups: [], sidebarOrder: [], collapsedGroups: {} })

describe('coerceUiState', () => {
  it('drops unknown fields, duplicate groups/session ids and a stale active id', () => {
    const state = coerceUiState({
      groups: [
        { id: 'g1', name: 'One', sessionIds: ['s1', 's1', 's2'], activeSessionId: 'gone', panelRatios: { s1: 1 } },
        { id: 'g1', name: 'Duplicate', sessionIds: [] },
        { id: 'bad' },
      ],
      sidebarOrder: ['s2', 's2', 3],
      collapsedGroups: { g1: true, g2: 0 },
    })
    expect(state.groups).toEqual([{ id: 'g1', name: 'One', sessionIds: ['s1', 's2'] }])
    expect(state.sidebarOrder).toEqual(['s2'])
    expect(state.collapsedGroups).toEqual({ g1: true, g2: false })
  })

  it('returns an empty snapshot for a non-object', () => {
    expect(coerceUiState(null)).toEqual(empty())
    expect(coerceUiState([])).toEqual(empty())
  })
})

describe('coerceUiStateOp', () => {
  it('accepts each op shape', () => {
    expect(coerceUiStateOp({ type: 'group.add', group: { id: 'g1', name: 'One', sessionIds: ['s1'] }, index: 0 }))
      .toMatchObject({ type: 'group.add', index: 0 })
    expect(coerceUiStateOp({ type: 'group.delete', id: 'g1' })).toEqual({ type: 'group.delete', id: 'g1' })
    expect(coerceUiStateOp({ type: 'group.rename', id: 'g1', name: 'Two' }))
      .toEqual({ type: 'group.rename', id: 'g1', name: 'Two' })
    expect(coerceUiStateOp({ type: 'group.active', id: 'g1' })).toEqual({ type: 'group.active', id: 'g1' })
    expect(coerceUiStateOp({ type: 'group.reorder', ids: ['a', 'a', 'b'] }))
      .toEqual({ type: 'group.reorder', ids: ['a', 'b'] })
    expect(coerceUiStateOp({ type: 'member.add', groupId: 'g1', sessionId: 's1', index: 2 }))
      .toEqual({ type: 'member.add', groupId: 'g1', sessionId: 's1', index: 2 })
    expect(coerceUiStateOp({ type: 'member.remove', groupId: 'g1', sessionId: 's1' }))
      .toEqual({ type: 'member.remove', groupId: 'g1', sessionId: 's1' })
    expect(coerceUiStateOp({ type: 'member.reorder', groupId: 'g1', sessionIds: ['s2', 's1'] }))
      .toEqual({ type: 'member.reorder', groupId: 'g1', sessionIds: ['s2', 's1'] })
    expect(coerceUiStateOp({ type: 'sidebar.order', ids: ['s1'] }))
      .toEqual({ type: 'sidebar.order', ids: ['s1'] })
    expect(coerceUiStateOp({ type: 'collapsed.set', groupId: 'g1', collapsed: true }))
      .toEqual({ type: 'collapsed.set', groupId: 'g1', collapsed: true })
  })

  it('rejects malformed ops', () => {
    expect(coerceUiStateOp(null)).toBeNull()
    expect(coerceUiStateOp({ type: 'group.delete' })).toBeNull()
    expect(coerceUiStateOp({ type: 'group.add', group: { id: 'g1' } })).toBeNull()
    expect(coerceUiStateOp({ type: 'member.add', groupId: 'g1' })).toBeNull()
    expect(coerceUiStateOp({ type: 'collapsed.set', groupId: 'g1', collapsed: 'yes' })).toBeNull()
    expect(coerceUiStateOp({ type: 'unknown' })).toBeNull()
  })
})

describe('applyUiStateOps', () => {
  it('applies group, member, order and collapsed ops', () => {
    const next = applyUiStateOps(empty(), [
      { type: 'group.add', group: { id: 'g1', name: 'One', sessionIds: ['s1'] } },
      { type: 'group.add', group: { id: 'g2', name: 'Two', sessionIds: ['s3'] }, index: 0 },
      { type: 'group.rename', id: 'g1', name: 'Renamed' },
      { type: 'group.active', id: 'g1', sessionId: 's1' },
      { type: 'member.add', groupId: 'g1', sessionId: 's2', index: 0 },
      { type: 'member.remove', groupId: 'g1', sessionId: 's1' },
      { type: 'sidebar.order', ids: ['s2', 's1'] },
      { type: 'collapsed.set', groupId: 'g2', collapsed: true },
      { type: 'group.reorder', ids: ['g1', 'g2'] },
    ])
    expect(next.groups).toEqual([
      { id: 'g1', name: 'Renamed', sessionIds: ['s2'] },
      { id: 'g2', name: 'Two', sessionIds: ['s3'] },
    ])
    expect(next.sidebarOrder).toEqual(['s2', 's1'])
    expect(next.collapsedGroups).toEqual({ g2: true })
  })

  it('clears activeSessionId when its member is removed or no longer a member', () => {
    const state = applyUiStateOps(empty(), [
      { type: 'group.add', group: { id: 'g1', name: 'One', sessionIds: ['s1', 's2'], activeSessionId: 's2' } },
      { type: 'member.remove', groupId: 'g1', sessionId: 's2' },
    ])
    expect(state.groups[0]?.activeSessionId).toBeUndefined()
  })

  it('keeps unknown ids out of member reorder but does not drop members', () => {
    const state = applyUiStateOps(
      {
        groups: [{ id: 'g1', name: 'One', sessionIds: ['s1', 's2', 's3'] }],
        sidebarOrder: [],
        collapsedGroups: {},
      },
      [{ type: 'member.reorder', groupId: 'g1', sessionIds: ['s3', 'missing', 's1'] }],
    )
    expect(state.groups[0]?.sessionIds).toEqual(['s3', 's1', 's2'])
  })
})

describe('diffGroupOps', () => {
  it('emits add, rename, active, member and order ops', () => {
    const before = [{ id: 'g1', name: 'One', sessionIds: ['s1', 's2'] }]
    const after = [
      { id: 'g1', name: 'Renamed', sessionIds: ['s2', 's3'], activeSessionId: 's2' },
      { id: 'g2', name: 'Two', sessionIds: [] },
    ]
    expect(diffGroupOps(before, after)).toEqual([
      { type: 'group.rename', id: 'g1', name: 'Renamed' },
      { type: 'group.active', id: 'g1', sessionId: 's2' },
      { type: 'member.remove', groupId: 'g1', sessionId: 's1' },
      { type: 'member.add', groupId: 'g1', sessionId: 's3', index: 1 },
      { type: 'member.reorder', groupId: 'g1', sessionIds: ['s2', 's3'] },
      { type: 'group.add', group: { id: 'g2', name: 'Two', sessionIds: [] }, index: 1 },
      { type: 'group.reorder', ids: ['g1', 'g2'] },
    ])
  })

  it('emits deletes and an explicit clear-active op', () => {
    const before = [
      { id: 'g1', name: 'One', sessionIds: ['s1'], activeSessionId: 's1' },
      { id: 'g2', name: 'Two', sessionIds: [] },
    ]
    const after = [{ id: 'g1', name: 'One', sessionIds: ['s1'] }]
    expect(diffGroupOps(before, after)).toEqual([
      { type: 'group.delete', id: 'g2' },
      { type: 'group.active', id: 'g1' },
      { type: 'group.reorder', ids: ['g1'] },
    ])
  })

  it('returns no ops for identical arrays', () => {
    const groups = [{ id: 'g1', name: 'One', sessionIds: ['s1'] }]
    expect(diffGroupOps(groups, groups.map((group) => ({ ...group, sessionIds: [...group.sessionIds] })))).toEqual([])
  })
})

describe('diffCollapsedOps', () => {
  it('emits changed keys and an explicit false for a removed key', () => {
    expect(diffCollapsedOps({ a: true, b: false }, { a: true, b: true }))
      .toEqual([{ type: 'collapsed.set', groupId: 'b', collapsed: true }])
    expect(diffCollapsedOps({ a: true }, {})).toEqual([{ type: 'collapsed.set', groupId: 'a', collapsed: false }])
    expect(diffCollapsedOps({}, { a: false })).toEqual([])
  })
})

describe('arrayEqual', () => {
  it('compares references and contents', () => {
    expect(arrayEqual(['a'], ['a'])).toBe(true)
    expect(arrayEqual(['a'], ['b'])).toBe(false)
    expect(arrayEqual([], [])).toBe(true)
  })
})