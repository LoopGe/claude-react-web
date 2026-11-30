// @vitest-environment happy-dom
// The mention card row under a sent user message: one compact two-line card
// per deduped @mention, live disk state (dir / Folder / Not found) from the
// session-level mention-stat provider, click-to-preview mirroring
// UserMentionChip, and inert-div behavior without a link context.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { MentionCardRow, type MentionRef } from './MentionCardRow'
import { MentionStatCtx } from './mention-stat-context'
import type { MentionStat, MentionStatValue } from '../../hooks/useMentionStat'
import { parseFileResource } from '../../../shared/resource-address'

// Link-context mock — same hoist pattern as WriteToolView.test.tsx.
const linkState = vi.hoisted(() => ({ value: null as null | Record<string, unknown> }))
vi.mock('../../resources/ResourceLinkContext', () => ({
  useResourceLinkContext: () => linkState.value,
}))

const openResource = vi.fn()

beforeEach(() => {
  openResource.mockClear()
  linkState.value = { sessionId: 's1', baseDir: '/repo', openResource }
})

function statOf(entries: Iterable<[string, MentionStat]>, request = vi.fn()): MentionStatValue & { request: ReturnType<typeof vi.fn> } {
  return { stats: new Map(entries), request }
}

function wrap(mentions: readonly MentionRef[], stat: MentionStatValue) {
  return (
    <MentionStatCtx.Provider value={stat}>
      <MentionCardRow mentions={mentions} />
    </MentionStatCtx.Provider>
  )
}

describe('MentionCardRow', () => {
  it('renders one card per deduped mention, dir marker from the first occurrence', () => {
    const { container } = render(
      wrap([{ path: 'a.md', dir: false }, { path: 'b.txt', dir: true }, { path: 'a.md', dir: true }], statOf([])),
    )
    const cards = container.querySelectorAll('.mention-card')
    expect(cards.length).toBe(2)
    expect(cards[0]!.querySelector('.file-card-name')!.textContent).toBe('a.md')
    // a.md renders its OWN drawn markdown mark (FileGlyph's drawn glyphs
    // replaced the extension letter tile, 8d0a37e2), never the folder glyph.
    expect(cards[0]!.querySelector('.file-glyph svg.file-glyph-svg')).not.toBeNull()
    // First occurrence wins for the dir marker: a.md's second (dir:true) hit
    // is dropped, so a.md stays a plain file card and b.txt (dir:true) carries
    // the state marker + the folder glyph.
    expect(cards[0]!.className).not.toContain('mention-card-dir')
    expect(cards[1]!.className).toContain('mention-card-dir')
    expect(cards[1]!.querySelector('.file-glyph svg.lucide-folder')).not.toBeNull()
  })

  it('known-existing file: dir subtitle; known dir: folder glyph + parent subtitle; missing: Not found + muted', () => {
    const stat = statOf([
      ['a.md', { exists: true, isDir: false }],
      ['docs/deep', { exists: true, isDir: true }],
      ['gone.md', { exists: false, isDir: false }],
      ['dead-dir.md', { exists: false, isDir: true }],
    ])
    const { container } = render(
      wrap(
        [
          { path: 'a.md', dir: false },
          { path: 'docs/deep', dir: false },
          { path: 'gone.md', dir: false },
          { path: 'dead-dir.md', dir: true },
        ],
        stat,
      ),
    )
    const cards = container.querySelectorAll('.mention-card')
    expect(cards.length).toBe(4)
    // a.md sits at the cwd root (no dir segment) → '.' fallback subtitle,
    // its own file mark, no state classes.
    expect(cards[0]!.querySelector('.file-card-sub')!.textContent).toBe('.')
    expect(cards[0]!.querySelector('.file-glyph svg.file-glyph-svg')).not.toBeNull()
    expect(cards[0]!.className).not.toContain('mention-card-dir')
    expect(cards[0]!.className).not.toContain('mention-card-missing')
    // docs/deep is a known dir → folder glyph and its PARENT ('docs', not
    // 'docs/deep') as the subtitle — the folder REPLACES the file mark.
    expect(cards[1]!.className).toContain('mention-card-dir')
    expect(cards[1]!.querySelector('.file-glyph svg.lucide-folder')).not.toBeNull()
    expect(cards[1]!.querySelector('.file-glyph svg.file-glyph-svg')).toBeNull()
    expect(cards[1]!.querySelector('.file-card-sub')!.textContent).toBe('docs')
    // gone.md is known-missing → muted state, 'Not found', and the file mark
    // is KEPT (the folder suppression only applies to live dirs).
    expect(cards[2]!.className).toContain('mention-card-missing')
    expect(cards[2]!.className).not.toContain('mention-card-dir')
    expect(cards[2]!.querySelector('.file-card-sub')!.textContent).toBe('Not found')
    expect(cards[2]!.querySelector('.file-glyph svg.file-glyph-svg')).not.toBeNull()
    expect(cards[2]!.querySelector('.file-glyph svg.lucide-folder')).toBeNull()
    // The Task 3 deferred combo: probed { exists: false, isDir: true } on a
    // dir-marked mention must render NOT-FOUND behavior, not the folder glyph
    // — the dir suppression branches on `!missing`.
    expect(cards[3]!.className).toContain('mention-card-missing')
    expect(cards[3]!.className).not.toContain('mention-card-dir')
    expect(cards[3]!.querySelector('.file-glyph svg.lucide-folder')).toBeNull()
    expect(cards[3]!.querySelector('.file-glyph svg.file-glyph-svg')).not.toBeNull()
    expect(cards[3]!.querySelector('.file-card-sub')!.textContent).toBe('Not found')
  })

  it('unknown paths request() themselves once per path-key and show the dir fallback', () => {
    const stat = statOf([])
    const { container, rerender } = render(wrap([{ path: 'a.md', dir: false }], stat))
    expect(stat.request).toHaveBeenCalledTimes(1)
    expect(stat.request).toHaveBeenCalledWith(['a.md'])
    // Same path set, fresh array identity → same memo key → no re-register.
    rerender(wrap([{ path: 'a.md', dir: false }], stat))
    expect(stat.request).toHaveBeenCalledTimes(1)
    // Unknown is the graceful pre-state: the dir fallback already shows.
    expect(container.querySelector('.file-card-sub')!.textContent).toBe('.')
  })

  it('click dispatches openMentionResource for a present AND a missing mention (missing → read-failed frame is the answer)', () => {
    const stat = statOf([
      ['a.md', { exists: true, isDir: false }],
      ['gone.md', { exists: false, isDir: false }],
    ])
    const { container } = render(wrap([{ path: 'a.md', dir: false }, { path: 'gone.md', dir: false }], stat))
    const cards = container.querySelectorAll('.mention-card')
    expect(cards[0]!.tagName).toBe('BUTTON')
    fireEvent.click(cards[0]!)
    expect(openResource).toHaveBeenCalledTimes(1)
    const [sessionId, address] = openResource.mock.calls[0]!
    expect(sessionId).toBe('s1')
    expect(parseFileResource(address as string)).toEqual({ sessionId: 's1', path: '/repo/a.md' })
    // The Not found card is clickable on purpose — the preview's read-failed
    // frame IS the answer to a dead reference (mirrors UserMentionChip).
    fireEvent.click(cards[1]!)
    expect(openResource).toHaveBeenCalledTimes(2)
    const [, missingAddress] = openResource.mock.calls[1]!
    expect(parseFileResource(missingAddress as string)).toEqual({ sessionId: 's1', path: '/repo/gone.md' })
  })

  it('renders nothing for an empty mention list', () => {
    const stat = statOf([])
    const { container } = render(wrap([], stat))
    expect(container.innerHTML).toBe('')
    expect(stat.request).not.toHaveBeenCalled()
  })

  it('is inert (div, no fetch request path needed) without a link context', () => {
    linkState.value = null
    const { container } = render(wrap([{ path: 'a.md', dir: false }], statOf([])))
    const card = container.querySelector('.mention-card')!
    expect(card.tagName).toBe('DIV')
    fireEvent.click(card)
    expect(openResource).not.toHaveBeenCalled()
  })

  it('carries data-text-interaction-exclude on the row (selection projection must skip card chrome)', () => {
    const { container } = render(wrap([{ path: 'a.md', dir: false }], statOf([])))
    const row = container.querySelector('.msg-mention-row')!
    expect(row.getAttribute('data-text-interaction-exclude')).toBe('')
  })

  it('title attribute carries the original full mention path', () => {
    const { container } = render(wrap([{ path: 'docs/deep/a.md', dir: false }], statOf([])))
    expect(container.querySelector('.mention-card')!.getAttribute('title')).toBe('docs/deep/a.md')
  })
})
