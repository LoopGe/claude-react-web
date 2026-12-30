import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { SdkMessage } from '../../types'
import type { PromptCommentMetadata } from '../../../shared/prompt-comments'
import { MessageMetadataProvider } from '../../hooks/useMessageMetadata'
import { api } from '../../hooks/useApi'
import { MessageView } from './MessageView'

vi.stubGlobal('matchMedia', () => ({
  matches: false,
  media: '',
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
}))
class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverMock)

const putSpy = vi.spyOn(api, 'put').mockResolvedValue({ ok: true } as never)
afterEach(() => {
  cleanup()
  putSpy.mockClear()
})

const RAW_TEXT = '> quoted passage\n\nmake it tighter\n\nplease tighten this'

function userMessage(content: string): SdkMessage {
  return {
    type: 'user',
    uuid: 'u-1',
    parent_tool_use_id: null,
    message: { role: 'user', content },
  } as unknown as SdkMessage
}

function renderUser(content: string, metadata?: PromptCommentMetadata) {
  return render(
    <MessageMetadataProvider value={{ sessionId: 's1', metadata: metadata === undefined ? undefined : { 'u-1': metadata } }}>
      <MessageView
        msg={userMessage(content)}
        sessionId="s1"
        foldExpanded
        foldSearchHit={false}
        onToggleFold={() => {}}
        consumedKey="u-1"
      />
    </MessageMetadataProvider>,
  )
}

describe('MessageView: prompt-comment metadata cards', () => {
  it('renders the display body and one-piece quote/comment cards instead of text-parsed quotes', () => {
    const { container } = renderUser(RAW_TEXT, {
      body: 'please tighten this',
      comments: [{ type: 'quote', text: 'quoted passage', comment: 'make it tighter' }],
    })
    // Legacy quote chip path is not used when metadata exists.
    expect(container.querySelector('.quote-chip')).toBeNull()
    expect(container.textContent).toContain('please tighten this')
    const card = container.querySelector('.prompt-comment-card')!
    expect(card).not.toBeNull()
    expect(card.textContent).toContain('quoted passage')
    expect(card.textContent).toContain('make it tighter')
  })

  it('renders a quote-only message (empty body) with the cards as the first body content', () => {
    const { container } = renderUser(RAW_TEXT, {
      body: '',
      comments: [{ type: 'quote', text: 'quoted passage', comment: 'make it tighter' }],
    })
    const measure = container.querySelector('.fold-measure')!
    expect(measure.firstElementChild?.classList.contains('prompt-comments')).toBe(true)
    // No stray empty Markdown block above the cards.
    const emptyMd = [...measure.children].filter(
      (el) => el.classList.contains('md') && (el.textContent ?? '').trim() === '',
    )
    expect(emptyMd).toHaveLength(0)
  })

  it('renders file and note records as compact source rows', () => {
    const { container } = renderUser('see attached', {
      body: 'see attached',
      comments: [
        { type: 'file', path: 'src/a.ts', selection: { startLine: 3, endLine: 5 }, comment: 'why here?' },
        { type: 'note', origin: 'browser', label: 'Page', subject: 'example.com', comment: 'look', title: 'Example' },
      ],
    })
    const cards = [...container.querySelectorAll('.prompt-comment-card')]
    expect(cards).toHaveLength(2)
    expect(cards[0]!.textContent).toContain('src/a.ts')
    expect(cards[0]!.textContent).toContain(':3-5')
    expect(cards[1]!.textContent).toContain('Example')
    expect(cards[1]!.textContent).toContain('look')
  })

  it('keeps the legacy text path when no metadata exists', () => {
    const { container } = renderUser(RAW_TEXT)
    expect(container.querySelector('.prompt-comments')).toBeNull()
    expect(container.querySelector('.quote-chip')).not.toBeNull()
  })

  it('opens the shared comment popover on card click and PUTs the edited comments', () => {
    const comments = [
      { type: 'quote' as const, text: 'quoted passage', comment: 'make it tighter' },
      { type: 'quote' as const, text: 'second passage', comment: 'keep' },
    ]
    const { container } = renderUser(RAW_TEXT, { body: 'please tighten this', comments })
    const card = container.querySelector('.prompt-comment-card') as HTMLElement
    fireEvent.click(card)
    const popover = document.querySelector('.annotation-popover') as HTMLElement
    expect(popover).not.toBeNull()
    const textarea = popover.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.value).toBe('make it tighter')
    fireEvent.change(textarea, { target: { value: 'much tighter' } })
    const save = [...popover.querySelectorAll('button')].find((b) => b.textContent === 'Save')!
    fireEvent.click(save)
    expect(putSpy).toHaveBeenCalledWith('/sessions/s1/messages/u-1/comments', {
      comments: [
        { type: 'quote', text: 'quoted passage', comment: 'much tighter' },
        { type: 'quote', text: 'second passage', comment: 'keep' },
      ],
    })
    // Optimistic local copy re-renders the card before the broadcast lands.
    expect(container.textContent).toContain('much tighter')
  })

  it('deletes a card through the same route', () => {
    const { container } = renderUser(RAW_TEXT, {
      body: 'please tighten this',
      comments: [{ type: 'quote', text: 'quoted passage', comment: 'make it tighter' }],
    })
    fireEvent.click(container.querySelector('.prompt-comment-card') as HTMLElement)
    const popover = document.querySelector('.annotation-popover') as HTMLElement
    const del = [...popover.querySelectorAll('button')].find((b) => b.textContent === 'Delete')!
    fireEvent.click(del)
    expect(putSpy).toHaveBeenCalledWith('/sessions/s1/messages/u-1/comments', { comments: [] })
    expect(container.querySelector('.prompt-comment-card')).toBeNull()
  })
})
