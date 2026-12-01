import { describe, expect, it } from 'vitest'
import { mergeOutlineRows, type LoadedUserRow } from './outline-merge'
import type { SessionOutlineSnapshot } from '../../shared/session-outline'

function outline(entries: SessionOutlineSnapshot['entries']): SessionOutlineSnapshot {
  const last = entries.length ? entries[entries.length - 1].seq : -1
  return { generation: 0, asOfSeq: last, ownerSeq: last < 0 ? null : last, entries, totalCount: entries.length, omittedCount: 0 }
}

function e(seq: number, uuid: string | null, preview: string, response = '') {
  return { seq, uuid, preview, truncated: false, response, responseTruncated: false }
}

function loaded(index: number, id: string, uuid: string | null, text: string): LoadedUserRow {
  return { id, uuid, text, index }
}

describe('mergeOutlineRows', () => {
  it('lists outline entries before any transcript page is loaded', () => {
    const rows = mergeOutlineRows(outline([e(0, 'u0', 'q1', 'a1'), e(4, 'u4', 'q2')]), [])
    expect(rows.map((r) => [r.text, r.response, r.loaded, r.index])).toEqual([
      ['q1', 'a1', false, null],
      ['q2', '', false, null],
    ])
  })

  it('joins a loaded row by uuid and keeps its navigable id/index', () => {
    const rows = mergeOutlineRows(
      outline([e(0, 'u0', 'q1', 'a1'), e(4, 'u4', 'q2')]),
      [loaded(3, 'item-1', 'u0', 'q1')],
    )
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ id: 'item-1', uuid: 'u0', seq: 0, loaded: true, index: 3, response: 'a1' })
    expect(rows[1]).toMatchObject({ id: 'u4', loaded: false, index: null })
  })

  it("carries the loaded row's window seq, falling back to the outline seq", () => {
    const rows = mergeOutlineRows(outline([e(0, 'u0', 'q1'), e(4, 'u4', 'q2')]), [
      { ...loaded(1, 'item-1', 'u0', 'q1'), seq: 0 },
      { ...loaded(2, 'item-2', 'u4', 'q2'), seq: null },
    ])
    expect(rows.map((r) => r.seq)).toEqual([0, 4])
  })

  it('never lets a loaded row overwrite the outline response', () => {
    const rows = mergeOutlineRows(outline([e(0, 'u0', 'q1', 'server answer')]), [loaded(1, 'item-1', 'u0', 'q1')])
    expect(rows[0].response).toBe('server answer')
  })

  it('never appends a loaded row the outline does not know (the outline orders)', () => {
    const rows = mergeOutlineRows(outline([e(0, 'u0', 'q1')]), [
      loaded(1, 'item-1', 'u0', 'q1'),
      loaded(2, 'item-2', 'u2', 'older than the outline tail cap'),
    ])
    expect(rows.map((r) => [r.id, r.loaded])).toEqual([['item-1', true]])
  })

  it('previews long loaded text even without an outline', () => {
    const long = 'z'.repeat(200)
    const rows = mergeOutlineRows(null, [loaded(0, 'item-0', null, long)])
    expect(rows[0].text).toBe(`${'z'.repeat(80)}…`)
    expect(rows[0].loaded).toBe(true)
    expect(rows[0].seq).toBeNull()
  })

  it('falls back to the loaded rows when the outline is null or empty', () => {
    expect(mergeOutlineRows(null, [loaded(0, 'a', 'ua', 'qa'), loaded(1, 'b', 'ub', 'qb')]).map((r) => r.id)).toEqual(['a', 'b'])
    expect(mergeOutlineRows(outline([]), [loaded(0, 'a', 'ua', 'qa')]).map((r) => r.id)).toEqual(['a'])
    expect(mergeOutlineRows(null, [])).toEqual([])
  })

  it('does not duplicate a null-uuid loaded row against its outline entry', () => {
    // A uuid-less live row still joins by nothing; it must appear once (from
    // the loaded side), never twice.
    const rows = mergeOutlineRows(outline([e(0, null, 'q1')]), [loaded(1, 'item-1', null, 'q1')])
    expect(rows).toHaveLength(1)
    expect(rows[0].loaded).toBe(true)
  })
})
