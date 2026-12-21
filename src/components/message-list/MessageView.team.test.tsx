import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import type { SdkMessage } from '../../types'
import { ResourceLinkProvider } from '../../resources/ResourceLinkContext'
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
  return render(<ResourceLinkProvider sessionId="s1" baseDir="/repo">{view}</ResourceLinkProvider>)
}

describe('MessageView: Agent Team sources', () => {
  it('renders a team message as a labelled card without the duplicated prefix or user bubble', () => {
    const { container, getByText } = renderTeam(
      teamMessage('team-message', 'worker', 'Team message from worker:\nAudit the parser'),
    )
    expect(getByText('Team message from worker')).toBeTruthy()
    expect(getByText('Audit the parser')).toBeTruthy()
    expect(container.querySelector('.msg.user')).toBeNull()
  })

  it('renders a team notice with its sender label and the notice body without the leading label', () => {
    const { container, getByText } = renderTeam(
      teamMessage('team-notice', 'worker', 'Team notice: teammate "worker" finished a turn.\nDone'),
    )
    expect(getByText('Team notice from worker')).toBeTruthy()
    expect(container.textContent).toContain('teammate "worker" finished a turn.')
    expect(container.textContent).not.toContain('Team notice:')
    expect(container.querySelector('.msg.user')).toBeNull()
  })

  it('renders a coalesced batch as labelled blocks instead of the raw envelope', () => {
    const raw = [
      'Team batch (2 queued messages) [id:ab12cd34]:',
      '--- [1/2] ab12cd34 ---',
      'Team message from lead:\nFirst follow-up',
      '',
      '--- [2/2] ab12cd34 ---',
      'Team notice: teammate "worker" finished a turn.\nDone',
    ].join('\n')
    const { container, getByText } = renderTeam(teamMessage('team-message', 'lead', raw))
    expect(getByText('Team batch (2 queued)')).toBeTruthy()
    expect(getByText('Team message from lead')).toBeTruthy()
    expect(getByText('Team notice from worker')).toBeTruthy()
    expect(getByText('First follow-up')).toBeTruthy()
    expect(container.textContent).toContain('teammate "worker" finished a turn.')
    expect(container.textContent).not.toContain('Team batch (2 queued messages)')
    expect(container.textContent).not.toContain('ab12cd34')
    expect(container.querySelectorAll('.team-batch-block')).toHaveLength(2)
    expect(container.querySelector('.msg.user')).toBeNull()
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
    const first = renderTeam(msg, { searchQuery: 'keyword', activeMatchInItem: 0 })
    const firstBlocks = first.container.querySelectorAll('.team-batch-block')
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
    expect(blocks[0]?.querySelectorAll('mark')).toHaveLength(0)
    expect(blocks[1]?.querySelectorAll('mark')).toHaveLength(0)
    expect(container.querySelector('.search-hl-active')).toBeNull()
  })
})