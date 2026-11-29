import { describe, expect, it } from 'vitest'
import type { TaskOutputPage } from '../../shared/task-output'
import {
  OUTPUT_RENDER_CAP_CHARS,
  applyTaskOutputFrame,
  applyTaskOutputPage,
  renderTaskOutput,
  type TaskOutputState,
} from './useTaskOutputStore'

const EMPTY: TaskOutputState = {
  chunks: [], headAt: 0, total: 0, live: true, pruned: false,
  truncatedHead: false, capReached: false, loadingEarlier: false,
  exhausted: false, error: null,
}

const chunk = (at: number, text: string, channel: 'stdout' | 'stderr' = 'stdout') => ({
  at, bytes: text.length, channel, text,
})

const page = (over: Partial<TaskOutputPage> = {}): TaskOutputPage => ({
  available: true,
  taskId: 't1',
  earliest: 0,
  total: 0,
  pageStart: 0,
  chunks: [],
  pruned: false,
  complete: true,
  ...over,
})

describe('applyTaskOutputFrame', () => {
  it('appends increments in order and keeps the stream live', () => {
    const a = applyTaskOutputFrame(EMPTY, { reset: false, earliest: 0, total: 4, chunks: [chunk(0, 'one\n')] })
    const b = applyTaskOutputFrame(a, { reset: false, earliest: 0, total: 8, chunks: [chunk(4, 'two\n', 'stderr')] })
    expect(renderTaskOutput(b.chunks)).toBe('one\ntwo\n')
    expect(b.total).toBe(8)
    expect(b.live).toBe(true)
  })

  it('replaces the live segment on a reset but keeps spool history below its earliest', () => {
    // A wait-then-long-run window: the ring opens at byte 100 (the first 100
    // bytes already fell out of it), and the user pages the spool head in.
    const anchored = applyTaskOutputFrame(EMPTY, { reset: true, earliest: 100, total: 104, chunks: [chunk(100, 'tail')] })
    const paged = applyTaskOutputPage(anchored, page({
      earliest: 0, total: 104, pageStart: 4, chunks: [chunk(4, 'x'.repeat(96))],
    }))
    expect(paged.headAt).toBe(4)
    // Reconnect: the ring re-anchors at byte 100, which does not cover the
    // paged head — that head is below `earliest` and must survive untouched.
    const snap = applyTaskOutputFrame(paged, { reset: true, earliest: 100, total: 108, chunks: [chunk(100, 'fresh')] })
    expect(snap.headAt).toBe(4)
    expect(snap.chunks[0].at).toBe(4)
    expect(renderTaskOutput(snap.chunks)).toContain('fresh')
    expect(snap.pruned).toBe(true)
  })

  it('skips an increment that starts inside bytes the window already covers', () => {
    const a = applyTaskOutputFrame(EMPTY, { reset: true, earliest: 0, total: 10, chunks: [chunk(0, '0123456789')] })
    const b = applyTaskOutputFrame(a, { reset: false, earliest: 0, total: 12, chunks: [chunk(5, 'OVERLAP'), chunk(10, 'ab')] })
    expect(renderTaskOutput(b.chunks)).toBe('0123456789ab')
  })

  it('marks an `at` discontinuity as a gap on render', () => {
    const a = applyTaskOutputFrame(EMPTY, { reset: true, earliest: 0, total: 8, chunks: [chunk(0, 'aaaa')] })
    const b = applyTaskOutputFrame(a, { reset: false, earliest: 0, total: 12, chunks: [chunk(8, 'bbbb')] })
    expect(renderTaskOutput(b.chunks)).toMatch(/aaaa\n…\[output gap\]…\nbbbb$/)
  })

  it('ends the live indicator on closed without dropping the text', () => {
    const a = applyTaskOutputFrame(EMPTY, { reset: false, earliest: 0, total: 4, chunks: [chunk(0, 'done')] })
    const b = applyTaskOutputFrame(a, { reset: false, earliest: 0, total: 4, chunks: [], closed: true })
    expect(renderTaskOutput(b.chunks)).toBe('done')
    expect(b.live).toBe(false)
  })

  it('drops the head past the render cap and latches truncatedHead', () => {
    let state = applyTaskOutputFrame(EMPTY, { reset: true, earliest: 0, total: 0, chunks: [] })
    const big = 'y'.repeat(300 * 1024)
    for (let i = 0; i < 4; i++) {
      const at = i * big.length
      state = applyTaskOutputFrame(state, { reset: false, earliest: 0, total: at + big.length, chunks: [chunk(at, big)] })
    }
    expect(renderTaskOutput(state.chunks).length).toBeLessThanOrEqual(OUTPUT_RENDER_CAP_CHARS)
    expect(state.truncatedHead).toBe(true)
    // The newest chunk is always kept: the live tail is what matters.
    expect(state.chunks.at(-1)!.at).toBe(3 * big.length)
    expect(state.headAt).toBeGreaterThan(0)
  })
})

describe('applyTaskOutputPage', () => {
  it('prepends a page in front of the window and moves the head', () => {
    const live = applyTaskOutputFrame(EMPTY, { reset: true, earliest: 10, total: 14, chunks: [chunk(10, 'tail')] })
    const next = applyTaskOutputPage(live, page({ earliest: 0, total: 14, pageStart: 4, chunks: [chunk(4, 'older\n')] }))
    expect(next.headAt).toBe(4)
    expect(next.exhausted).toBe(false)
    expect(renderTaskOutput(next.chunks)).toBe('older\ntail')
  })

  it('marks the pane exhausted when the page holds nothing older', () => {
    const live = applyTaskOutputFrame(EMPTY, { reset: true, earliest: 0, total: 4, chunks: [chunk(0, 'all')] })
    const next = applyTaskOutputPage(live, page({ pageStart: 0, chunks: [] }))
    expect(next.exhausted).toBe(true)
    expect(next.chunks).toEqual(live.chunks)
  })

  it('refuses a page that would cross the render cap instead of truncating it', () => {
    // 1.2 MiB of live text forces the head out, leaving a 600 KiB window that
    // starts at byte 600 KiB — so a 500 KiB page fits in front of it, yet
    // taking it whole would cross the 1 MiB cap.
    const big = 'z'.repeat(600 * 1024)
    const state = applyTaskOutputFrame(EMPTY, {
      reset: true, earliest: 0, total: 2 * big.length, chunks: [chunk(0, big), chunk(big.length, big)],
    })
    expect(state.truncatedHead).toBe(true)
    const headAt = state.headAt
    expect(headAt).toBe(big.length)
    const next = applyTaskOutputPage(state, page({
      total: 2 * big.length, pageStart: 0, chunks: [chunk(0, 'p'.repeat(500 * 1024))],
    }))
    expect(next.capReached).toBe(true)
    expect(next.chunks).toBe(state.chunks)
    expect(next.headAt).toBe(headAt)
  })

  it('carries pruned / total / write-error facts from the page', () => {
    const live = applyTaskOutputFrame(EMPTY, { reset: true, earliest: 100, total: 104, chunks: [chunk(100, 'tail')] })
    const next = applyTaskOutputPage(live, page({
      earliest: 50, total: 104, chunks: [chunk(96, 'mid\n')], pruned: true, error: 'ENOSPC',
    }))
    expect(next.pruned).toBe(true)
    expect(next.error).toBe('ENOSPC')
    expect(next.total).toBe(104)
    expect(renderTaskOutput(next.chunks)).toBe('mid\ntail')
  })
})
