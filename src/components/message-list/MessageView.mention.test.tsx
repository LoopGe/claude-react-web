import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import type { SdkMessage } from '../../types'
import { fileResource } from '../../../shared/resource-address'
import { ResourceLinkProvider } from '../../resources/ResourceLinkContext'
import { MentionStatCtx } from './mention-stat-context'
import type { MentionStat } from '../../hooks/useMentionStat'
import { MessageView } from './MessageView'

// The transcript's link context resolves through useOptionalOpenResource;
// mock the opener so a chip click is observable without the App pane store.
const mockOpenResource = vi.hoisted(() => vi.fn())
vi.mock('../../resources/context', () => ({ useOptionalOpenResource: () => mockOpenResource }))

function userMessage(content: string): SdkMessage {
  return {
    type: 'user',
    uuid: 'user-mention',
    parent_tool_use_id: null,
    message: { role: 'user', content },
  } as unknown as SdkMessage
}

function renderUser(
  content: string,
  search: { query?: string; activeMatchInItem?: number } = {},
  withLinkContext = true,
) {
  const view = (
    <MessageView
      msg={userMessage(content)}
      sessionId="s1"
      searchQuery={search.query}
      activeMatchInItem={search.activeMatchInItem}
      foldExpanded={false}
      foldSearchHit={false}
      onToggleFold={() => {}}
      consumedKey="user-mention"
    />
  )
  return render(
    withLinkContext ? (
      <ResourceLinkProvider sessionId="s1" baseDir="/repo">
        {view}
      </ResourceLinkProvider>
    ) : (
      view
    ),
  )
}

/** User message under the full provider stack the wired feature needs:
 *  ResourceLinkProvider (chips/cards clickable) + a stub MentionStatCtx —
 *  empty stats, request() captured, so the row renders the unknown-state
 *  fallback with NO fetch. Mirrors the real user branch of MessageView. */
function renderUserWithStats(content: string) {
  const request = vi.fn()
  const stat = { stats: new Map<string, MentionStat>(), request }
  const view = (
    <MessageView
      msg={userMessage(content)}
      sessionId="s1"
      foldExpanded={false}
      foldSearchHit={false}
      onToggleFold={() => {}}
      consumedKey="user-mention"
    />
  )
  const utils = render(
    <MentionStatCtx.Provider value={stat}>
      <ResourceLinkProvider sessionId="s1" baseDir="/repo">
        {view}
      </ResourceLinkProvider>
    </MentionStatCtx.Provider>,
  )
  return { ...utils, request }
}

describe('MessageView: mention card row wiring', () => {
  it('a sent message with mentions renders one card row below the prose, deduped, quote mentions excluded', () => {
    // Grammar note: a quote SEGMENT is a line-leading `>` run (the select-to-
    // quote opaque form) — an inline `"` span is not one; @nope.md inside the
    // blockquote must yield neither a card nor a probe.
    const { container, request } = renderUserWithStats('see @docs/a.md and @docs/a.md plus:\n> quoted @nope.md')
    const cards = container.querySelectorAll('.mention-card')
    expect(cards).toHaveLength(1)
    expect(cards[0]!.querySelector('.file-card-name')!.textContent).toBe('a.md')
    // The quoted @nope.md displays (as quote chrome) but never yields a card.
    const cardNames = [...container.querySelectorAll('.mention-card .file-card-name')].map((n) => n.textContent)
    expect(cardNames).not.toContain('nope.md')
    // Dedup happens inside MentionCardRow, so only the single docs/a.md path
    // is ever probed.
    expect(request).toHaveBeenCalledWith(['docs/a.md'])
    const row = container.querySelector('.msg-mention-row')!
    expect(row.parentElement!.classList.contains('msg-body')).toBe(true)
    const chip = container.querySelector('.msg-mention-chip')!
    // Double display: the inline prose chips survive untouched.
    expect(container.querySelectorAll('.msg-mention-chip')).toHaveLength(2)
    // Document order: every chip precedes the card row.
    expect(chip.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('a message without mentions renders no .msg-mention-row', () => {
    const { container } = renderUserWithStats('plain prose, no references at all')
    expect(container.querySelector('.msg-mention-row')).toBeNull()
  })

  it('bash-mode messages render no card row', () => {
    // Two text blocks: a single block containing <bash-input> is left whole by
    // the mention splitter (the bash guard), so the chip path needs a
    // separate leading block. userContent still detects bash mode.
    const msg = {
      type: 'user',
      uuid: 'user-mention',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'note @docs/a.md\n' },
          { type: 'text', text: '<bash-input>ls @docs/a.md</bash-input>' },
        ],
      },
    } as unknown as SdkMessage
    const request = vi.fn()
    const { container } = render(
      <MentionStatCtx.Provider value={{ stats: new Map<string, MentionStat>(), request }}>
        <ResourceLinkProvider sessionId="s1" baseDir="/repo">
          <MessageView
            msg={msg}
            sessionId="s1"
            foldExpanded={false}
            foldSearchHit={false}
            onToggleFold={() => {}}
            consumedKey="user-mention"
          />
        </ResourceLinkProvider>
      </MentionStatCtx.Provider>,
    )
    // Chips may still render per current behavior; cards must NOT, and the
    // excluded mentions must never reach the probe.
    expect(container.querySelector('.msg-mention-row')).toBeNull()
    expect(container.querySelector('.mention-card')).toBeNull()
    expect(container.querySelector('.msg-mention-chip')).toBeTruthy()
    expect(request).not.toHaveBeenCalled()
  })
})

describe('MessageView: sent @file/@folder mentions', () => {
  it('renders mention chips inline with the surrounding text', () => {
    const { container } = renderUser('see @src/a.ts and @bob')
    const chips = container.querySelectorAll('.msg-mention-chip')
    expect(chips).toHaveLength(2)
    expect(chips[0]!.textContent).toBe('@src/a.ts')
    expect(chips[1]!.textContent).toBe('@bob')
    // The prose around the chips stays ordinary markdown text.
    expect(container.textContent).toContain('see ')
    expect(container.textContent).toContain(' and ')
  })

  it('renders a mention-only message (no surrounding text)', () => {
    const { container } = renderUser('@src/a.ts')
    expect(container.querySelector('.msg-mention-chip')?.textContent).toBe('@src/a.ts')
  })

  it('opens the resolved absolute file resource when a chip is clicked', () => {
    const { container } = renderUser('see @src/a.ts')
    const chip = container.querySelector('button.msg-mention-chip')!
    expect(chip).toBeTruthy()
    fireEvent.click(chip)
    expect(mockOpenResource).toHaveBeenCalledTimes(1)
    expect(mockOpenResource).toHaveBeenCalledWith('s1', fileResource('s1', '/repo/src/a.ts'))
  })

  it('opens a quoted directory mention at its resolved path', () => {
    const { container } = renderUser('look at @"my dir/" please')
    const chip = container.querySelector('button.msg-mention-chip')!
    expect(chip.textContent).toBe('@"my dir/"')
    fireEvent.click(chip)
    expect(mockOpenResource).toHaveBeenCalledWith('s1', fileResource('s1', '/repo/my dir'))
  })

  it('renders a plain (non-clickable) chip when no link context is in scope', () => {
    const { container } = renderUser('see @src/a.ts', {}, false)
    expect(container.querySelector('.msg-mention-chip')).toBeTruthy()
    expect(container.querySelector('button.msg-mention-chip')).toBeNull()
  })
})

describe('MessageView: mention search addressing', () => {
  it('counts mention matches and lights the active chip mark', () => {
    const { container } = renderUser('@src/a.ts and @src/b.ts', { query: 'src', activeMatchInItem: 0 })
    const marks = container.querySelectorAll('.msg-mention-chip mark.search-hl')
    expect(marks).toHaveLength(2)
    const active = container.querySelectorAll('mark.search-hl-active')
    expect(active).toHaveLength(1)
    expect(active[0]!.closest('.msg-mention-chip')?.textContent).toBe('@src/a.ts')
  })

  it('routes the second ordinal to the second chip', () => {
    const { container } = renderUser('@src/a.ts and @src/b.ts', { query: 'src', activeMatchInItem: 1 })
    const active = container.querySelectorAll('mark.search-hl-active')
    expect(active).toHaveLength(1)
    expect(active[0]!.closest('.msg-mention-chip')?.textContent).toBe('@src/b.ts')
  })

  it('keeps text ordinals before the chip and shifts the chip ordinal after the text', () => {
    const msg = 'src intro @src/a.ts'
    const text = renderUser(msg, { query: 'src', activeMatchInItem: 0 })
    expect(text.container.querySelector('.md mark.search-hl-active')).toBeTruthy()
    expect(text.container.querySelector('.msg-mention-chip mark.search-hl-active')).toBeNull()
    text.unmount()

    const chip = renderUser(msg, { query: 'src', activeMatchInItem: 1 })
    expect(chip.container.querySelector('.md mark.search-hl-active')).toBeNull()
    expect(chip.container.querySelector('.msg-mention-chip mark.search-hl-active')).toBeTruthy()
  })
})
