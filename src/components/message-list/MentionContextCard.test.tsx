import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { MentionContextCard } from './MentionContextCard'

const CONTEXT = '[mention-context v1 refs=1 kept=12/12 bytes=2048]\nreferenced body\n[/mention-context]'

describe('MentionContextCard', () => {
  it('summarizes refs and payload size from the envelope header', () => {
    const { container } = render(<MentionContextCard context={CONTEXT} />)
    expect(container.querySelector('.mention-context-card-title')?.textContent).toBe('Mention context')
    expect(container.querySelector('.mention-context-card-summary .file-card-sub')?.textContent).toBe(
      'Referenced 1 item · 2 KB',
    )
  })

  it('uses the project overlay scrollbar, not the native one', () => {
    const { container } = render(<MentionContextCard context={CONTEXT} />)
    const card = container.querySelector('.mention-context-card')!
    const body = container.querySelector('.mention-context-card-body') as HTMLElement
    // attachOverlayScrollbar hides the native bar via the attribute and appends
    // its track to the scroller's parent (the details card here).
    expect(body.hasAttribute('data-os-native-hidden')).toBe(true)
    expect(card.querySelector('.os-track-vertical')).not.toBeNull()
    expect(body.parentElement).toBe(card)
  })
})
