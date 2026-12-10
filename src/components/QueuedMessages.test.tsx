// QueuedMessages dock cards: queued-not-published prompts render above the
// composer instead of the transcript. Pure render tests — the store partition
// (store.test.ts) owns which items arrive here.
import { describe, it, expect } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { QueuedMessages, queuedPreviewOf } from './QueuedMessages'
import type { TranscriptItem } from '../session-store/types'
import type { SdkMessage } from '../types'

function userMsg(uuid: string, content: unknown): SdkMessage {
  return {
    type: 'user',
    uuid,
    parent_tool_use_id: null,
    message: { role: 'user', content },
  } as unknown as SdkMessage
}

function queuedItem(id: string, content: unknown): TranscriptItem {
  return {
    id,
    msg: userMsg(id, content),
    plainText: null,
    isCompactSummary: false,
    hiddenByDefault: false,
    deliveryStatus: 'queued',
  }
}

const imageBlock = { type: 'image', attachment: { id: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }
const fileBlock = { type: 'file', attachment: { id: 'u1', name: 'a.txt', size: 1 } }

describe('QueuedMessages', () => {
  it('attaches the project overlay scrollbar to the capped list', () => {
    const { container } = render(<QueuedMessages items={[queuedItem('q1', 'first')]} />)
    const list = container.querySelector('.queued-messages') as HTMLElement
    expect(list.hasAttribute('data-os-native-hidden')).toBe(true)
    expect(list.parentElement?.querySelector('.os-track-vertical')).not.toBeNull()
  })

  it('renders nothing when empty', () => {
    const { container } = render(<QueuedMessages items={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders one card per queued item in send order with text preview', () => {
    const { container } = render(
      <QueuedMessages items={[queuedItem('q1', 'first'), queuedItem('q2', 'second')]} />,
    )
    const cards = container.querySelectorAll('.queued-msg')
    expect(cards).toHaveLength(2)
    expect(cards[0]!.textContent).toContain('first')
    expect(cards[1]!.textContent).toContain('second')
    const row = container.querySelector('.queued-messages')!
    expect(row.getAttribute('role')).toBe('status')
    expect(row.getAttribute('aria-label')).toBe('2 queued messages')
  })

  it('counts image and file blocks as badges', () => {
    const { container } = render(
      <QueuedMessages items={[queuedItem('q1', [{ type: 'text', text: 'look' }, imageBlock, fileBlock])]} />,
    )
    expect(container.querySelector('.queued-msg-text')!.textContent).toBe('look')
    const badges = container.querySelectorAll('.queued-msg-badge')
    expect(badges).toHaveLength(2)
    expect(badges[0]!.textContent).toBe('1')
    expect(badges[1]!.textContent).toBe('1')
  })

  it('attachment-only message falls back to a summary label', () => {
    const { container } = render(<QueuedMessages items={[queuedItem('q1', [imageBlock])]} />)
    expect(container.querySelector('.queued-msg-text')!.textContent).toBe('1 image')
    // The summary already names the attachments — no redundant badge.
    expect(container.querySelectorAll('.queued-msg-badge')).toHaveLength(0)
  })

  it('labels a still-sending dock card Sending', () => {
    const { container } = render(
      <QueuedMessages items={[{ ...queuedItem('q1', 'hi'), sending: true }]} />,
    )
    expect(container.querySelector('.queued-msg-status')!.textContent).toBe('Sending')
  })

  it('attachment-only summary names every attachment kind', () => {
    const { container } = render(
      <QueuedMessages items={[queuedItem('q1', [imageBlock, fileBlock, fileBlock])]} />,
    )
    expect(container.querySelector('.queued-msg-text')!.textContent).toBe('1 image · 2 files')
  })

  it('per-card cancel: acked cards get a ×, a still-sending card does not', () => {
    const cancelled: string[] = []
    const { container } = render(
      <QueuedMessages
        items={[queuedItem('q1', 'first'), { ...queuedItem('q2', 'second'), sending: true }]}
        onCancel={(uuid) => cancelled.push(uuid)}
      />,
    )
    const buttons = container.querySelectorAll('.queued-msg-cancel')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.getAttribute('aria-label')).toBe('Cancel queued message')
    fireEvent.click(buttons[0]!)
    expect(cancelled).toEqual(['q1'])
  })

  it('renders no × without an onCancel handler', () => {
    const { container } = render(<QueuedMessages items={[queuedItem('q1', 'first')]} />)
    expect(container.querySelector('.queued-msg-cancel')).toBeNull()
  })

  it('per-card steer: an acked text card gets an enabled zap reporting its uuid', () => {
    const steered: string[] = []
    const { container } = render(
      <QueuedMessages
        items={[queuedItem('q1', 'first'), { ...queuedItem('q2', 'second'), sending: true }]}
        onSteer={(uuid) => steered.push(uuid)}
      />,
    )
    const buttons = container.querySelectorAll('.queued-msg-steer')
    // Sending cards have no server uuid yet — no steer action.
    expect(buttons).toHaveLength(1)
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(false)
    expect(buttons[0]!.getAttribute('aria-label')).toBe('Steer into the running turn')
    fireEvent.click(buttons[0]!)
    expect(steered).toEqual(['q1'])
  })

  it('steer is rendered but disabled for attachment and slash prompts (reason in the tooltip)', () => {
    const { container } = render(
      <QueuedMessages
        items={[
          queuedItem('q-img', [imageBlock, fileBlock]),
          queuedItem('q-slash', '/compact keep API decisions'),
        ]}
        onSteer={() => { throw new Error('disabled steer must not fire') }}
      />,
    )
    const buttons = container.querySelectorAll<HTMLButtonElement>('.queued-msg-steer')
    expect(buttons).toHaveLength(2)
    for (const button of buttons) {
      expect(button.disabled).toBe(true)
      expect(button.getAttribute('aria-label')).toBe('Attachments and slash commands can only wait in the queue')
    }
    fireEvent.click(buttons[0]!)
  })

  it('steer treats an injected mention-context prefix as prose, not a slash command', () => {
    const steered: string[] = []
    const { container } = render(
      <QueuedMessages
        items={[queuedItem('q-mention', '[mention-context v1 refs=1]\nUser: other\n[/mention-context]\n\npivot now')]}
        onSteer={(uuid) => steered.push(uuid)}
      />,
    )
    const button = container.querySelector<HTMLButtonElement>('.queued-msg-steer')!
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(steered).toEqual(['q-mention'])
  })

  it('renders no steer action without an onSteer handler', () => {
    const { container } = render(<QueuedMessages items={[queuedItem('q1', 'first')]} />)
    expect(container.querySelector('.queued-msg-steer')).toBeNull()
  })
})

describe('queuedPreviewOf', () => {
  it('string content passes through with zero attachment counts', () => {
    expect(queuedPreviewOf(userMsg('q', 'hello'))).toEqual({ text: 'hello', images: 0, files: 0 })
  })

  it('joins text blocks with newlines and counts attachments', () => {
    const msg = userMsg('q', [
      { type: 'text', text: 'line one' },
      { type: 'text', text: 'line two' },
      imageBlock,
      imageBlock,
      fileBlock,
    ])
    expect(queuedPreviewOf(msg)).toEqual({ text: 'line one\nline two', images: 2, files: 1 })
  })

  it('non-text non-attachment content yields empty text', () => {
    expect(queuedPreviewOf(userMsg('q', [{ type: 'tool_result', tool_use_id: 't1' }]))).toEqual({ text: '', images: 0, files: 0 })
  })
})
