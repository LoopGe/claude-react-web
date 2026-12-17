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

function renderTeam(msg: SdkMessage) {
  const view = (
    <MessageView
      msg={msg}
      sessionId="s1"
      foldExpanded={false}
      foldSearchHit={false}
      onToggleFold={() => {}}
      consumedKey={msg.uuid!}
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
})