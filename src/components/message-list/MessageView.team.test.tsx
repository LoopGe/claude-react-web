import { useMemo, useState, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import type { SdkMessage } from '../../types'
import { ResourceLinkProvider } from '../../resources/ResourceLinkContext'
import { TeamFoldProvider, type TeamFoldState } from './team-fold-context'
import { MessageView } from './MessageView'

function teamMessage(kind: 'team-message' | 'team-notice', from: string, content: string): SdkMessage {
  return {
    type: 'user',
    uuid: `user-${kind}`,
    parent_tool_use_id: null,
    message: { role: 'user', content },
    origin: { kind, from },
  } as unknown as SdkMessage
}

function flipKey(prev: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(prev)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/** Stateful TeamFoldProvider harness mirroring MessageList's lifted state
 *  (batch-choice Map + block Set), so header and block toggles flip the real
 *  context state. */
function TeamFoldHarness({ children }: { children: ReactNode }) {
  const [batchChoice, setBatchChoice] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [blockOpen, setBlockOpen] = useState<ReadonlySet<string>>(() => new Set())
  const value = useMemo<TeamFoldState>(() => ({
    batchChoice,
    blockOpen,
    setBatchOpen: (key, open) => setBatchChoice((prev) => {
      const next = new Map(prev)
      next.set(key, open)
      return next
    }),
    toggleBlock: (key) => setBlockOpen((prev) => flipKey(prev, key)),
  }), [batchChoice, blockOpen])
  return <TeamFoldProvider value={value}>{children}</TeamFoldProvider>
}

function renderTeam(
  msg: SdkMessage,
  extra: { searchQuery?: string; activeMatchInItem?: number } = {},
) {
  const view = (
    <MessageView
      msg={msg}
      sessionId="s1"
      foldExpanded={false}
      foldSearchHit={false}
      onToggleFold={() => {}}
      consumedKey={msg.uuid!}
      {...extra}
    />
  )
  return render(
    <ResourceLinkProvider sessionId="s1" baseDir="/repo">
      <TeamFoldHarness>{view}</TeamFoldHarness>
    </ResourceLinkProvider>,
  )
}

describe('MessageView: Agent Team sources', () => {
  it('renders a team message as a labelled card without the duplicated prefix or user bubble', () => {
    const { container, getByText } = renderTeam(
      teamMessage('team-message', 'worker', 'Team message from worker:\nAudit the parser'),
    )
    expect(getByText('Team message from worker')).toBeTruthy()
    expect(getByText('Audit the parser')).toBeTruthy()
    expect(container.querySelector('.msg.user')).toBeNull()
    expect(container.querySelector('.fold-clamped')).toBeNull()
  })

  it('renders a team notice summary without the repeated completion boilerplate', () => {
    const { container, getByText } = renderTeam(
      teamMessage('team-notice', 'worker', 'Team notice: teammate "worker" finished a turn.\nDone'),
    )
    expect(getByText('Team notice from worker')).toBeTruthy()
    expect(container.textContent).toContain('Done')
    // The card label already names the sender and the notice kind.
    expect(container.textContent).not.toContain('finished a turn')
    expect(container.textContent).not.toContain('Team notice:')
    expect(container.querySelector('.msg.user')).toBeNull()
  })

  it('keeps the completion line for a bare notice without a summary', () => {
    const { container, getByText } = renderTeam(
      teamMessage('team-notice', 'worker', 'Team notice: teammate "worker" finished a turn.'),
    )
    expect(getByText('Team notice from worker')).toBeTruthy()
    expect(container.textContent).toContain('teammate "worker" finished a turn.')
  })

  it('renders a coalesced batch collapsed to its summary header and expands on click', () => {
    const raw = [
      'Team batch (2 queued messages) [id:ab12cd34]:',
      '--- [1/2] ab12cd34 ---',
      'Team message from lead:\nFirst follow-up',
      '',
      '--- [2/2] ab12cd34 ---',
      'Team notice: teammate "worker" finished a turn.\nDone',
    ].join('\n')
    const { container, getByText, queryByText } = renderTeam(teamMessage('team-message', 'lead', raw))

    expect(getByText('Team messages · 2')).toBeTruthy()
    expect(getByText('lead, worker')).toBeTruthy()
    const header = container.querySelector('.tool-card-header-toggle') as HTMLElement
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelectorAll('.team-batch-block')).toHaveLength(0)
    expect(queryByText('First follow-up')).toBeNull()

    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelectorAll('.team-batch-block')).toHaveLength(2)
    expect(getByText('Team message from lead')).toBeTruthy()
    expect(getByText('Team notice from worker')).toBeTruthy()
    expect(getByText('First follow-up')).toBeTruthy()
    expect(container.textContent).toContain('Done')
    expect(container.textContent).not.toContain('finished a turn')
    expect(container.textContent).not.toContain('Team batch (2 queued messages)')
    expect(container.textContent).not.toContain('ab12cd34')
    expect(container.querySelector('.msg.user')).toBeNull()

    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelectorAll('.team-batch-block')).toHaveLength(0)
  })

  it('opens a collapsed batch from the keyboard (Enter on the header)', () => {
    const raw = [
      'Team batch (2 queued messages) [id:ab12cd34]:',
      '--- [1/2] ab12cd34 ---',
      'Team message from lead:\nFirst follow-up',
      '',
      '--- [2/2] ab12cd34 ---',
      'Team message from lead:\nSecond follow-up',
    ].join('\n')
    const { container } = renderTeam(teamMessage('team-message', 'lead', raw))
    const header = container.querySelector('.tool-card-header-toggle') as HTMLElement
    fireEvent.keyDown(header, { key: 'Enter' })
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelectorAll('.team-batch-block')).toHaveLength(2)
  })

  it('falls back to the single team card when a batch envelope is malformed', () => {
    const raw = [
      'Team batch (2 queued messages) [id:ab12cd34]:',
      '--- [1/2] ab12cd34 ---',
      'Team message from lead:\nFirst follow-up',
      '',
      '--- [2/2] deadbeef ---',
      'Team message from lead:\nSecond follow-up',
    ].join('\n')
    const { container } = renderTeam(teamMessage('team-message', 'lead', raw))
    expect(container.querySelectorAll('.team-batch-block')).toHaveLength(0)
    expect(container.textContent).toContain('First follow-up')
    expect(container.textContent).toContain('Second follow-up')
    expect(container.querySelector('.msg.user')).toBeNull()
  })

  it('routes active search matches to the owning batch block', () => {
    const raw = [
      'Team batch (2 queued messages) [id:ab12cd34]:',
      '--- [1/2] ab12cd34 ---',
      'Team message from lead:\nAlpha keyword',
      '',
      '--- [2/2] ab12cd34 ---',
      'Team message from lead:\nBeta keyword',
    ].join('\n')
    const msg = teamMessage('team-message', 'lead', raw)
    // A matching query force-opens the collapsed batch without a header click.
    const first = renderTeam(msg, { searchQuery: 'keyword', activeMatchInItem: 0 })
    const firstBlocks = first.container.querySelectorAll('.team-batch-block')
    expect(firstBlocks).toHaveLength(2)
    expect(firstBlocks[0]?.querySelectorAll('mark')).toHaveLength(1)
    expect(firstBlocks[1]?.querySelectorAll('mark')).toHaveLength(1)
    expect(firstBlocks[0]?.querySelector('.search-hl-active')).toBeTruthy()
    expect(firstBlocks[1]?.querySelector('.search-hl-active')).toBeNull()
    first.unmount()

    const second = renderTeam(msg, { searchQuery: 'keyword', activeMatchInItem: 1 })
    const secondBlocks = second.container.querySelectorAll('.team-batch-block')
    expect(secondBlocks[0]?.querySelectorAll('mark')).toHaveLength(1)
    expect(secondBlocks[0]?.querySelector('.search-hl-active')).toBeNull()
    expect(secondBlocks[1]?.querySelectorAll('mark')).toHaveLength(1)
    expect(secondBlocks[1]?.querySelector('.search-hl-active')).toBeTruthy()
  })

  it('leaves the active mark off body blocks when the match falls on a sender prefix', () => {
    const raw = [
      'Team batch (2 queued messages) [id:ab12cd34]:',
      '--- [1/2] ab12cd34 ---',
      'Team message from lead:\nAlpha body',
      '',
      '--- [2/2] ab12cd34 ---',
      'Team message from lead:\nBeta body',
    ].join('\n')
    const msg = teamMessage('team-message', 'lead', raw)
    // The query matches the sender prefix of both blocks (indexed, but the
    // label is not markdown), so no body mark is highlighted.
    const { container } = renderTeam(msg, { searchQuery: 'lead', activeMatchInItem: 1 })
    const blocks = container.querySelectorAll('.team-batch-block')
    expect(blocks).toHaveLength(2)
    expect(blocks[0]?.querySelectorAll('mark')).toHaveLength(0)
    expect(blocks[1]?.querySelectorAll('mark')).toHaveLength(0)
    expect(container.querySelector('.search-hl-active')).toBeNull()
  })
})
