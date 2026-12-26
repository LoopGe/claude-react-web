import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ReactElement } from 'react'
import { useState } from 'react'
import { render as rtlRender, cleanup, act, fireEvent, screen, waitFor } from '@testing-library/react'
import { Composer } from './Composer'
import { ToastProvider } from './ToastProvider'
import type { PastedImage, SlashCommand } from '../types'
import type { ScheduledSend } from '../../shared/scheduled-send'
import type { TranscriptItem } from '../session-store/types'
import type { ComposerSnippetsApi } from '../hooks/useComposerSnippets'
import type { InputHistoryApi } from '../hooks/useInputHistory'

// ── Rich-editor test helpers ────────────────────────────────────────
// The composer renders a contenteditable <div> (RichPromptInput) rather
// than a <textarea>. These helpers abstract the editor lookup so the same
// test logic works regardless.

/** Find the editor element (textarea or contenteditable div). */
function getEditor(container: HTMLElement): HTMLElement {
  return container.querySelector('textarea')
    ?? container.querySelector('[contenteditable="true"]')!
}

/** Read the current text value of the editor. */
function getEditorValue(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement) return el.value
  return el.textContent ?? ''
}

/** Set the editor text and fire the appropriate event. */
function setEditorText(el: HTMLElement, text: string) {
  if (el instanceof HTMLTextAreaElement) {
    fireEvent.change(el, { target: { value: text } })
    return
  }
  el.textContent = text
  // Put the caret where typing would leave it — inside the last text node, at
  // its end. Without this jsdom keeps its default selection at (root, 0),
  // which is a position no user can reach by typing, and offset-based logic
  // (the slash picker, the history edges) reads the wrong caret.
  const last = el.lastChild
  if (last !== null && last.nodeType === 3) {
    const range = document.createRange()
    range.setStart(last, (last.nodeValue ?? '').length)
    range.collapse(true)
    const selection = document.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }
  fireEvent.input(el)
}


// Cleanup is registered globally in src/test-setup.ts. It is load-bearing here
// regardless: the slash picker portals to <body> and these tests query it
// document-wide, so a picker left open by one test would answer the next test's
// assertions from stale DOM — same explicit cleanup as
// CommandPicker/ContextMenu/ModelPicker tests.
afterEach(() => cleanup())

// Composer calls useToast() for clipboard-fail hints, so every test
// render needs a ToastProvider in scope. Wrapping at the test-helper
// layer keeps the individual cases focused on Composer behaviour.
function render(ui: ReactElement) {
  return rtlRender(<ToastProvider>{ui}</ToastProvider>)
}

const noop = vi.fn()
const noopAsync = async () => {}

const stubSnippets: ComposerSnippetsApi = {
  snippets: [],
  loading: false,
  error: null,
  add: (label, content) => ({ id: 'stub', label, content }),
  update: noop,
  remove: noop,
  move: noop,
  refresh: async () => {},
}

const defaultProps = {
  input: '',
  setInput: noop,
  sending: false,
  disabled: false,
  terminated: false,
  dragOver: false,
  onFilesPicked: noop,
  onDragOver: noop,
  onDragLeave: noop,
  onDrop: noop,
  history: { add: noop, prev: () => null, next: () => null, isBrowsing: () => false, reset: () => {} },
  commands: [] as SlashCommand[],
  pastedImages: [] as never[],
  imagesPending: false,
  files: [] as never[],
  onRemoveFile: noop,
  onRetryFile: noop,
  onPasteImages: noopAsync,
  onPasteFiles: noopAsync,
  onRemovePastedImage: noop,
  // Allocates the reference id for a collapsed paste and stores its content.
  onAddPastedText: () => 1,
  onSend: noop,
  onInterrupt: noop,
  canInterrupt: false,
  focusSignal: 0,
  snippets: stubSnippets,
  onOpenSnippetsManager: noop,
  onSaveCurrentAsSnippet: noop,
}

describe('Composer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders a textarea', () => {
    const { container } = render(<Composer {...defaultProps} />)
    // The editor is a contenteditable div.
    const editor = getEditor(container)
    expect(editor).not.toBeNull()
  })

  it('renders session controls inside the bottom toolbar', () => {
    const { container, getByRole } = render(
      <Composer
        {...defaultProps}
        composerControls={<button type="button">Permission mode</button>}
      />,
    )
    const control = getByRole('button', { name: 'Permission mode' })
    const controls = container.querySelector('.composer-session-controls')
    expect(controls).not.toBeNull()
    expect(controls!.contains(control)).toBe(true)
    expect(container.querySelector('.composer-bar')!.contains(controls)).toBe(true)
  })

  it('renders the shelf below the composer card, outside it', () => {
    const { container, getByRole } = render(
      <Composer
        {...defaultProps}
        composerShelf={<button type="button">Model</button>}
      />,
    )
    const card = container.querySelector('.composer-card')!
    const shelf = container.querySelector('.composer-shelf')!
    expect(shelf).not.toBeNull()
    expect(getByRole('button', { name: 'Model' })).toBeTruthy()
    expect(shelf.contains(getByRole('button', { name: 'Model' }))).toBe(true)
    expect(card.contains(shelf)).toBe(false)
    expect(container.querySelector('.chat-composer')!.contains(shelf)).toBe(true)
    expect(Array.from(container.querySelector('.chat-composer')!.children).indexOf(card))
      .toBeLessThan(Array.from(container.querySelector('.chat-composer')!.children).indexOf(shelf))
  })

  it('calls onSend on Enter (no shift)', () => {
    const onSend = vi.fn()
    const { container } = render(
      <Composer {...defaultProps} input="hello" onSend={onSend} />,
    )
    const editor = getEditor(container)
    fireEvent.keyDown(editor, { key: 'Enter', shiftKey: false })
    expect(onSend).toHaveBeenCalledOnce()
  })

  it('keeps send disabled when the only file draft failed', () => {
    const { container } = render(
      <Composer
        {...defaultProps}
        input="hello"
        files={[{ key: 'a', status: 'error', loaded: 0, total: 1, error: 'boom' }]}
      />,
    )
    expect(container.querySelector('.composer-send')?.hasAttribute('disabled')).toBe(true)
    expect(container.querySelector('[aria-label="Some attachments failed to upload"]')).not.toBeNull()
  })

  it('keeps command-like submissions sendable despite a failed file', () => {
    const { container } = render(
      <Composer
        {...defaultProps}
        input="!ls"
        files={[{ key: 'a', status: 'error', loaded: 0, total: 1, error: 'boom' }]}
      />,
    )
    expect(container.querySelector('.composer-send')?.hasAttribute('disabled')).toBe(false)
  })

  it('disables the send control while intake is decoding', () => {
    // Enter is gated by Chat's send() after command routing, so `!cmd` and
    // local /commands still work; here we pin the visible control state.
    const { container } = render(
      <Composer {...defaultProps} input="hello" imagesPending />,
    )
    const send = container.querySelector('.composer-send')
    expect(send?.hasAttribute('disabled')).toBe(true)
    expect(container.querySelector('[aria-label="Attachments are still processing"]')).not.toBeNull()
  })

  it('does not call onSend on Shift+Enter', () => {
    const onSend = vi.fn()
    const { container } = render(
      <Composer {...defaultProps} input="hello" onSend={onSend} />,
    )
    const editor = getEditor(container)
    fireEvent.keyDown(editor, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()
  })

  it('calls onSend on Enter even when input is empty (parent guards)', () => {
    const onSend = vi.fn()
    const { container } = render(
      <Composer {...defaultProps} input="" onSend={onSend} />,
    )
    const editor = getEditor(container)
    fireEvent.keyDown(editor, { key: 'Enter', shiftKey: false })
    // Composer always fires onSend; the parent (Chat) decides whether to
    // actually send based on input content.
    expect(onSend).toHaveBeenCalledOnce()
  })

  it('shows the Interrupt button (not Send) while a turn is running', () => {
    const { container } = render(
      <Composer {...defaultProps} canInterrupt />,
    )
    // Send and Interrupt share one slot; canInterrupt (= session.working)
    // swaps Send out for Interrupt.
    expect(container.querySelector('[aria-label="Interrupt the current turn"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Send message"]')).toBeNull()
  })

  it('shows the Send button (not Interrupt) when idle', () => {
    const { container } = render(
      <Composer {...defaultProps} canInterrupt={false} />,
    )
    expect(container.querySelector('[aria-label="Send message"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Interrupt the current turn"]')).toBeNull()
  })

  it('never shows a Background state on the shared control (Alt+B-only entry)', () => {
    // The control is a strict two-state morph: Send (idle) / Interrupt
    // (working). Backgrounding used to be a third button state keyed on the
    // streaming phase, which flickered the control between Interrupt and
    // Background on every phase transition (thinking ↔ writing ↔ tool_use ↔
    // null). It's now reachable only via Alt+B, advertised in the Interrupt
    // tooltip — this test locks in that the button state never reappears.
    const { container } = render(<Composer {...defaultProps} canInterrupt />)
    expect(container.querySelector('[aria-label="Interrupt the current turn"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Background current tasks"]')).toBeNull()
    const btn = container.querySelector<HTMLButtonElement>(
      '[aria-label="Interrupt the current turn"]',
    )!
    // The hint moved from a native title to the shared hover card.
    expect(btn.title).toBe('')
    vi.useFakeTimers()
    try {
      fireEvent.pointerEnter(btn)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('.hover-pop')?.textContent).toContain('Alt+B')
    } finally {
      vi.useRealTimers()
    }
  })

  it('omits the background shortcut advertisement when task control is unsupported', () => {
    const { container } = render(
      <Composer {...defaultProps} canInterrupt backgroundTasksSupported={false} />,
    )
    const btn = container.querySelector<HTMLButtonElement>(
      '[aria-label="Interrupt the current turn"]',
    )!
    vi.useFakeTimers()
    try {
      fireEvent.pointerEnter(btn)
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(document.querySelector('.hover-pop')?.textContent).toContain('Interrupt the current turn')
      expect(document.querySelector('.hover-pop')?.textContent).not.toContain('(Alt+B backgrounds it)')
    } finally {
      vi.useRealTimers()
    }
  })

  it('slash-picker Escape is consumed by the escape stack and never reaches window', () => {
    Element.prototype.scrollIntoView = vi.fn()
    const windowKeydown = vi.fn()
    window.addEventListener('keydown', windowKeydown)
    try {
      const { container } = render(
        <Composer {...defaultProps} commands={[{ name: 'help', description: 'Show help', argumentHint: '' }] as SlashCommand[]} />,
      )
      const editor = getEditor(container)
      // Type '/' — the change handler opens the slash command picker.
      setEditorText(editor, '/he')
      expect(document.querySelector('.cmd-picker')).not.toBeNull()

      // Escape: picker closes…
      fireEvent.keyDown(editor, { key: 'Escape' })
      expect(document.querySelector('.cmd-picker')).toBeNull()
      // …and the keydown never reached window-level bubble listeners.
      expect(windowKeydown).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', windowKeydown)
    }
  })

  it('Enter confirms the command that is actually highlighted', () => {
    Element.prototype.scrollIntoView = vi.fn()
    const commands: SlashCommand[] = [
      { name: 'clear', description: 'Clear chat', argumentHint: '' },
      { name: 'research', description: 'Deep research', argumentHint: '' },
      { name: 'usage', description: 'Show usage', argumentHint: '' },
    ]
    const setInput = vi.fn()
    function Harness() {
      const [input, setLocalInput] = useState('')
      const wrapped = (v: string) => { setInput(v); setLocalInput(v) }
      return <Composer {...defaultProps} input={input} setInput={wrapped} commands={commands} />
    }
    const { container } = render(<Harness />)
    const editor = getEditor(container)

    setEditorText(editor, '/')
    expect(document.querySelector('.cmd-picker')).not.toBeNull()

    // The picker renders the catalog flat, so index 1 = "research".
    fireEvent.keyDown(editor, { key: 'ArrowDown' })
    const active = document.querySelector<HTMLButtonElement>('.cmd-picker-item.active')
    expect(active?.textContent).toContain('research')

    fireEvent.keyDown(editor, { key: 'Enter' })
    // The inserted command is the highlighted one.
    expect(setInput).toHaveBeenLastCalledWith('/research ')
  })

  it('wraps ArrowUp from the first candidate to the bottom, and ArrowDown from the bottom to the top', () => {
    Element.prototype.scrollIntoView = vi.fn()
    const commands: SlashCommand[] = [
      { name: 'clear', description: 'Clear chat', argumentHint: '' },
      { name: 'help', description: 'Show help', argumentHint: '' },
      { name: 'usage', description: 'Show usage', argumentHint: '' },
    ]
    function Harness() {
      const [input, setInput] = useState('')
      return <Composer {...defaultProps} input={input} setInput={setInput} commands={commands} />
    }
    const { container } = render(<Harness />)
    const editor = getEditor(container)

    setEditorText(editor, '/')
    expect(document.querySelector('.cmd-picker')).not.toBeNull()

    const active = () => document.querySelector<HTMLButtonElement>('.cmd-picker-item.active')
    // Freshly opened picker starts on the first candidate.
    expect(active()?.textContent).toContain('clear')

    // ArrowUp at the top wraps to the bottom candidate.
    fireEvent.keyDown(editor, { key: 'ArrowUp' })
    expect(active()?.textContent).toContain('usage')

    // ArrowDown at the bottom wraps back to the top candidate.
    fireEvent.keyDown(editor, { key: 'ArrowDown' })
    expect(active()?.textContent).toContain('clear')
  })

  // Ctrl/Cmd+↑ and Ctrl/Cmd+↓ are the app-level prev/next-turn transcript
  // shortcuts (scroll-nav-shortcuts.ts, allowInInput). The composer's own
  // plain-arrow behaviours — history recall at line edges, slash-picker
  // selection — must not ALSO act on the modifier-held variant, or one
  // keypress both mutates the draft and jumps the transcript behind it.
  it('Ctrl+ArrowUp does not recall history (modifier-held arrows belong to the app-level turn jump)', () => {
    const setInput = vi.fn()
    const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
    const { container } = render(
      <Composer
        {...defaultProps}
        setInput={setInput}
        history={{ add: noop, prev, next: () => null, isBrowsing: () => false, reset: () => {} }}
      />,
    )
    const editor = getEditor(container)
    editor.focus()
    // Empty input, caret on the (only) line: an unguarded ArrowUp hits the
    // caretOnFirstLine branch and recalls the previous draft.
    fireEvent.keyDown(editor, { key: 'ArrowUp', ctrlKey: true })
    expect(prev).not.toHaveBeenCalled()
    expect(setInput).not.toHaveBeenCalled()
  })

  it('Ctrl+ArrowUp with the slash picker open does not move the picker', () => {
    Element.prototype.scrollIntoView = vi.fn()
    const commands: SlashCommand[] = [
      { name: 'clear', description: 'Clear chat', argumentHint: '' },
      { name: 'help', description: 'Show help', argumentHint: '' },
      { name: 'usage', description: 'Show usage', argumentHint: '' },
    ]
    function Harness() {
      const [input, setInput] = useState('')
      return <Composer {...defaultProps} input={input} setInput={setInput} commands={commands} />
    }
    const { container } = render(<Harness />)
    const editor = getEditor(container)

    setEditorText(editor, '/')
    const active = () => document.querySelector<HTMLButtonElement>('.cmd-picker-item.active')
    expect(active()?.textContent).toContain('clear')

    // Unguarded this wraps the selection to 'usage' AND (bubbled to window)
    // jumps the transcript — a double action. The picker must stay put.
    fireEvent.keyDown(editor, { key: 'ArrowUp', ctrlKey: true })
    expect(active()?.textContent).toContain('clear')
  })

  it('shows session ended instead of the editor when terminated', () => {
    const { container } = render(
      <Composer {...defaultProps} terminated />,
    )
    // When terminated, Composer renders a "session ended" div instead of the editor.
    expect(container.textContent).toContain('session has ended')
    expect(container.querySelector('[contenteditable="true"]')).toBeNull()
  })

  it('disables the editor when disabled (no hint line)', () => {
    const { container } = render(
      <Composer {...defaultProps} disabled />,
    )
    // Editor is fully disabled (contenteditable off, aria-disabled on).
    // getEditor can't find it — the disabled editor drops contenteditable —
    // so query by the editor's own class instead.
    const editor = container.querySelector<HTMLElement>('.rich-prompt')!
    expect(editor).not.toBeNull()
    expect(editor.getAttribute('aria-disabled')).toBe('true')
    expect(container.querySelector('[contenteditable="true"]')).toBeNull()
    // Disabled is silent by design: no hint line, the dim style speaks.
    expect(container.querySelector('.composer-disabled-hint')).toBeNull()
  })

  it('calls setInput on textarea change', () => {
    const setInput = vi.fn()
    const { container } = render(
      <Composer {...defaultProps} setInput={setInput} />,
    )
    const editor = getEditor(container)
    setEditorText(editor, 'new text')
    expect(setInput).toHaveBeenCalledWith('new text')
  })

  describe('prompt suggestion placeholder + Tab', () => {
    it('shows the suggestion as placeholder when input is empty', () => {
      const { container } = render(
        <Composer {...defaultProps} suggestion="Explain this code" />,
      )
      const editor = getEditor(container)
      // Rich editor uses data-placeholder; textarea uses placeholder attr.
      const ph = editor instanceof HTMLTextAreaElement
        ? editor.getAttribute('placeholder')
        : editor.getAttribute('data-placeholder')
      expect(ph).toBe('Explain this code')
    })

    it('shows the default placeholder when there is no suggestion', () => {
      const { container } = render(<Composer {...defaultProps} />)
      const editor = getEditor(container)
      const ph = editor instanceof HTMLTextAreaElement
        ? editor.getAttribute('placeholder')
        : editor.getAttribute('data-placeholder')
      expect(ph).toMatch(/^Send a message/)
    })

    it('shows the default placeholder when input is non-empty even with a suggestion', () => {
      const { container } = render(
        <Composer {...defaultProps} input="partial" suggestion="Explain this code" />,
      )
      const editor = getEditor(container)
      const ph = editor instanceof HTMLTextAreaElement
        ? editor.getAttribute('placeholder')
        : editor.getAttribute('data-placeholder')
      expect(ph).toMatch(/^Send a message/)
    })

    it('fills the suggestion on bare Tab when input is empty', () => {
      const setInput = vi.fn()
      const { container } = render(
        <Composer {...defaultProps} suggestion="Explain this code" setInput={setInput} />,
      )
      const editor = getEditor(container)
      fireEvent.keyDown(editor, { key: 'Tab' })
      expect(setInput).toHaveBeenCalledWith('Explain this code')
    })

    it('does not fill the suggestion on Tab when input is non-empty', () => {
      const setInput = vi.fn()
      const { container } = render(
        <Composer {...defaultProps} input="hello" suggestion="Explain this code" setInput={setInput} />,
      )
      const editor = getEditor(container)
      fireEvent.keyDown(editor, { key: 'Tab' })
      expect(setInput).not.toHaveBeenCalled()
    })

    it('does not fill the suggestion on Shift+Tab even when input is empty', () => {
      const setInput = vi.fn()
      const { container } = render(
        <Composer {...defaultProps} suggestion="Explain this code" setInput={setInput} />,
      )
      const editor = getEditor(container)
      fireEvent.keyDown(editor, { key: 'Tab', shiftKey: true })
      expect(setInput).not.toHaveBeenCalled()
    })

    it('does not fill the suggestion on Tab during IME composition', () => {
      const setInput = vi.fn()
      const { container } = render(
        <Composer {...defaultProps} suggestion="Explain this code" setInput={setInput} />,
      )
      const editor = getEditor(container)
      fireEvent.keyDown(editor, { key: 'Tab', isComposing: true })
      expect(setInput).not.toHaveBeenCalled()
    })
  })

  describe('mouse wheel history navigation', () => {
    // The wheel listener is attached natively (React onWheel is passive and
    // can't preventDefault), so dispatch a real cancellable Event with
    // deltaY set — the handler normalizes deltaMode 0 (pixels).
    function wheel(el: Element, deltaY: number) {
      const e = new Event('wheel', { bubbles: true, cancelable: true })
      Object.defineProperty(e, 'deltaY', { value: deltaY })
      Object.defineProperty(e, 'deltaMode', { value: 0 })
      el.dispatchEvent(e)
      return e
    }

    function historyStub(overrides: Partial<InputHistoryApi>) {
      return {
        add: noop,
        prev: () => null,
        next: () => null,
        isBrowsing: () => false,
        reset: () => {},
        ...overrides,
      }
    }

    it('does not navigate when the editor is not focused', () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      // Composer autofocuses on mount, so blur first.
      editor.blur()
      const e = wheel(editor, -120)
      expect(prev).not.toHaveBeenCalled()
      expect(setInput).not.toHaveBeenCalled()
      expect(e.defaultPrevented).toBe(false)
    })

    it('recalls an older history entry on wheel up', () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      const e = wheel(editor, -120)
      expect(prev).toHaveBeenCalledWith('')
      expect(setInput).toHaveBeenCalledWith('older prompt')
      expect(e.defaultPrevented).toBe(true)
    })

    it('recalls a newer history entry on wheel down while browsing', () => {
      const setInput = vi.fn()
      const next = vi.fn(() => ({ text: 'newer prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ next, isBrowsing: () => true })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      wheel(editor, 120)
      expect(next).toHaveBeenCalled()
      expect(setInput).toHaveBeenCalledWith('newer prompt')
    })

    it('navigates on wheel down while the editor height is mid-tween', () => {
      // Regression: the editor tweens its height on typing, so clientHeight is
      // the animated value. A growing box used to read as "still scrollable"
      // and swallow the wheel-down. The box's target is style.height (set by
      // syncEditorHeight), which is where it will settle.
      const setInput = vi.fn()
      const next = vi.fn(() => ({ text: 'newer prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ next, isBrowsing: () => true })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      editor.style.height = '76px' // settled target
      Object.defineProperty(editor, 'scrollHeight', { value: 76, configurable: true })
      Object.defineProperty(editor, 'clientHeight', { value: 40, configurable: true }) // mid-tween
      Object.defineProperty(editor, 'scrollTop', { value: 0, configurable: true })
      const e = wheel(editor, 120)
      expect(next).toHaveBeenCalled()
      expect(setInput).toHaveBeenCalledWith('newer prompt')
      expect(e.defaultPrevented).toBe(true)
    })

    it('does not navigate on wheel down when not browsing history', () => {
      const setInput = vi.fn()
      const next = vi.fn(() => null)
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ next })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      const e = wheel(editor, 120)
      expect(next).toHaveBeenCalled()
      expect(setInput).not.toHaveBeenCalled()
      expect(e.defaultPrevented).toBe(false)
    })

    it('does not navigate when a wheel stays under the step threshold', () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      wheel(editor, -30) // |deltaY| < WHEEL_STEP_PX
      expect(prev).not.toHaveBeenCalled()
      expect(setInput).not.toHaveBeenCalled()
    })

    it('accumulates small deltas across events and steps once at threshold', () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      wheel(editor, -30)
      wheel(editor, -30)
      expect(prev).not.toHaveBeenCalled()
      wheel(editor, -30) // total −90 crosses the threshold
      expect(prev).toHaveBeenCalledTimes(1)
      expect(setInput).toHaveBeenCalledWith('older prompt')
    })

    it('clamps fast consecutive steps to one per time window', async () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      wheel(editor, -120)
      wheel(editor, -120) // within WHEEL_STEP_MS → blocked
      expect(prev).toHaveBeenCalledTimes(1)
      await new Promise((r) => setTimeout(r, 200))
      wheel(editor, -120) // lock expired → steps again
      expect(prev).toHaveBeenCalledTimes(2)
    })

    it('carries surplus delta across a blocked time-gate so fast flings do not lose a step', () => {
      vi.useFakeTimers()
      try {
        const setInput = vi.fn()
        const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
        const { container } = render(
          <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
        )
        const editor = getEditor(container)
        editor.focus()
        // Step 1: first notch navigates.
        wheel(editor, -120)
        expect(prev).toHaveBeenCalledTimes(1)
        // Step 2: an immediate second notch is blocked by the time gate. Its
        // 120px must be carried — not discarded — so the next wheel that lands
        // after the gate opens steps immediately on a sub-threshold nudge.
        wheel(editor, -120)
        expect(prev).toHaveBeenCalledTimes(1)
        // Advance past WHEEL_STEP_MS. The carried −120 + a fresh −30 (below
        // the 80px threshold alone) must now cross and step.
        vi.advanceTimersByTime(200)
        wheel(editor, -30)
        expect(prev).toHaveBeenCalledTimes(2)
        expect(setInput).toHaveBeenCalledWith('older prompt')
      } finally {
        vi.useRealTimers()
      }
    })

    it('lets a scrollable editor scroll internally instead of navigating', () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      Object.defineProperty(editor, 'scrollHeight', { value: 200, configurable: true })
      Object.defineProperty(editor, 'clientHeight', { value: 100, configurable: true })
      Object.defineProperty(editor, 'scrollTop', { value: 50, configurable: true })
      wheel(editor, -120)
      expect(prev).not.toHaveBeenCalled()
    })

    it('navigates when a scrollable editor is at the top scroll edge', () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      Object.defineProperty(editor, 'scrollHeight', { value: 200, configurable: true })
      Object.defineProperty(editor, 'clientHeight', { value: 100, configurable: true })
      Object.defineProperty(editor, 'scrollTop', { value: 0, configurable: true })
      wheel(editor, -120)
      expect(prev).toHaveBeenCalled()
    })

    it('ignores wheel while an IME composition is active', () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      fireEvent.compositionStart(editor)
      wheel(editor, -120)
      expect(prev).not.toHaveBeenCalled()
      fireEvent.compositionEnd(editor)
      wheel(editor, -120)
      expect(prev).toHaveBeenCalledTimes(1)
    })

    it('resets the IME guard on blur so wheel history works again', () => {
      const setInput = vi.fn()
      const prev = vi.fn(() => ({ text: 'older prompt', id: null, isDraft: false }))
      const { container } = render(
        <Composer {...defaultProps} setInput={setInput} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      // Some IMEs never fire compositionend on cancel (Escape / click-away),
      // which would leave the guard stuck on and silently disable wheel
      // history. Focus loss must reset it.
      fireEvent.compositionStart(editor)
      wheel(editor, -120)
      expect(prev).not.toHaveBeenCalled()
      editor.blur()
      editor.focus()
      wheel(editor, -120)
      expect(prev).toHaveBeenCalledTimes(1)
    })

    it('does not preventDefault when there is no older history', () => {
      const prev = vi.fn(() => null)
      const { container } = render(
        <Composer {...defaultProps} history={historyStub({ prev })} />,
      )
      const editor = getEditor(container)
      editor.focus()
      const e = wheel(editor, -120)
      expect(prev).toHaveBeenCalled()
      expect(e.defaultPrevented).toBe(false)
    })
  })

  describe('scheduled send', () => {
    const NOW = 1_700_000_000_000
    const makeSchedule = (overrides: Partial<ScheduledSend>): ScheduledSend => ({
      id: 'sch1',
      sessionId: 's1',
      fireAt: NOW,
      body: { text: 'later' },
      status: 'pending',
      createdAt: NOW,
      ...overrides,
    })
    const scheduledApi = (schedules: ScheduledSend[], cancel = noop, dismiss = noop) => ({
      schedules,
      now: NOW,
      cancel,
      dismiss,
    })

    it('renders a pending chip with a countdown and cancel action', () => {
      const cancel = vi.fn()
      const { container } = render(
        <Composer
          {...defaultProps}
          scheduled={scheduledApi([makeSchedule({ id: 'sch1', fireAt: NOW + 10 * 60_000 })], cancel)}
        />,
      )
      expect(container.querySelector('.scheduled-chip')).not.toBeNull()
      expect(container.textContent).toContain('in 10m')
      fireEvent.click(screen.getByRole('button', { name: 'Cancel scheduled message sch1' }))
      expect(cancel).toHaveBeenCalledWith('sch1')
    })

    it('renders a failed chip with its reason and dismiss action', () => {
      const dismiss = vi.fn()
      const { container } = render(
        <Composer
          {...defaultProps}
          scheduled={scheduledApi(
            [makeSchedule({ id: 'sch2', status: 'failed', error: 'session s1 is terminated' })],
            noop,
            dismiss,
          )}
        />,
      )
      expect(container.querySelector('.scheduled-chip-failed')).not.toBeNull()
      expect(container.textContent).toContain('session s1 is terminated')
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss failed schedule sch2' }))
      expect(dismiss).toHaveBeenCalledWith('sch2')
    })

    it('renders a deferred chip as waiting for the transcript rebuild', () => {
      const cancel = vi.fn()
      const { container } = render(
        <Composer
          {...defaultProps}
          scheduled={scheduledApi(
            [makeSchedule({ id: 'sch3', status: 'deferred', fireAt: NOW - 5_000 })],
            cancel,
          )}
        />,
      )
      const chip = container.querySelector('.scheduled-chip-deferred')
      expect(chip).not.toBeNull()
      expect(chip!.textContent).toContain('Waiting for transcript rebuild')
      fireEvent.click(screen.getByRole('button', { name: 'Cancel scheduled message sch3' }))
      expect(cancel).toHaveBeenCalledWith('sch3')
    })

    it('no longer renders the old clock button', () => {
      const { container } = render(
        <Composer {...defaultProps} input="hello" scheduled={scheduledApi([])} onSendScheduled={noop} />,
      )
      expect(container.querySelector('button[aria-label="Schedule send"]')).toBeNull()
    })

    it('opens the schedule picker on a right-click of the send button without sending', () => {
      const onSend = vi.fn()
      const onSendScheduled = vi.fn()
      const { container } = render(
        <Composer
          {...defaultProps}
          input="hello"
          onSend={onSend}
          scheduled={scheduledApi([])}
          onSendScheduled={onSendScheduled}
        />,
      )
      const send = container.querySelector('.composer-send')!
      // The handler always suppresses the native menu on the send control.
      expect(fireEvent.contextMenu(send, { clientX: 40, clientY: 40 })).toBe(false)
      expect(screen.getByRole('dialog', { name: 'Schedule send' })).not.toBeNull()
      expect(onSend).not.toHaveBeenCalled()
      expect(onSendScheduled).not.toHaveBeenCalled()
    })

    it('passes the picked time from the right-click picker up to the host', () => {
      const onSendScheduled = vi.fn()
      const { container } = render(
        <Composer
          {...defaultProps}
          input="hello"
          scheduled={scheduledApi([])}
          onSendScheduled={onSendScheduled}
        />,
      )
      const before = Date.now()
      fireEvent.contextMenu(container.querySelector('.composer-send')!, { clientX: 40, clientY: 40 })
      fireEvent.click(screen.getByRole('button', { name: /10 minutes/i }))
      expect(onSendScheduled).toHaveBeenCalledOnce()
      const [at] = onSendScheduled.mock.calls[0] as [number]
      expect(at).toBeGreaterThan(before + 9.5 * 60_000)
    })

    const expectNoPicker = (container: HTMLElement) => {
      fireEvent.contextMenu(container.querySelector('.composer-send')!, { clientX: 40, clientY: 40 })
      expect(screen.queryByRole('dialog', { name: 'Schedule send' })).toBeNull()
    }

    it('does not open the picker for an empty draft', () => {
      const { container } = render(
        <Composer {...defaultProps} input="" scheduled={scheduledApi([])} onSendScheduled={noop} />,
      )
      expectNoPicker(container)
    })

    it('does not open the picker while attachments are processing', () => {
      const { container } = render(
        <Composer {...defaultProps} input="hello" imagesPending scheduled={scheduledApi([])} onSendScheduled={noop} />,
      )
      expectNoPicker(container)
    })

    it('does not open the picker when a file attachment is present', () => {
      const { container } = render(
        <Composer
          {...defaultProps}
          input="hello"
          files={[{ key: 'f1', status: 'ready', loaded: 1, total: 1 }]}
          scheduled={scheduledApi([])}
          onSendScheduled={noop}
        />,
      )
      expectNoPicker(container)
    })

    it('opens the picker while a turn is running when the draft is schedulable', () => {
      const onInterrupt = vi.fn()
      const onSendScheduled = vi.fn()
      const { container } = render(
        <Composer
          {...defaultProps}
          input="hello"
          canInterrupt
          onInterrupt={onInterrupt}
          scheduled={scheduledApi([])}
          onSendScheduled={onSendScheduled}
        />,
      )
      fireEvent.contextMenu(container.querySelector('.composer-send')!, { clientX: 40, clientY: 40 })
      expect(screen.getByRole('dialog', { name: 'Schedule send' })).not.toBeNull()
      // Right-click never fires the stop action nor schedules anything itself.
      expect(onInterrupt).not.toHaveBeenCalled()
      expect(onSendScheduled).not.toHaveBeenCalled()
    })

    it('does not open the picker while a turn is running with an empty draft', () => {
      const { container } = render(
        <Composer {...defaultProps} input="" canInterrupt scheduled={scheduledApi([])} onSendScheduled={noop} />,
      )
      expectNoPicker(container)
    })
  })
})

describe('Composer pasted-text references', () => {
  // 30 lines → 29 newlines, comfortably past the collapse threshold.
  const LONG_PASTE = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n')
  const REF = '[Pasted text #1 +29 lines]'

  /** Controlled harness: most assertions are about the resulting input value. */
  function Harness({
    initial,
    onAddPastedText,
    setInput: externalSetInput,
  }: {
    initial: string
    onAddPastedText: (content: string) => number
    setInput?: (v: string) => void
  }) {
    const [value, setValue] = useState(initial)
    const wrapped = (v: string) => { setValue(v); externalSetInput?.(v) }
    return (
      <Composer {...defaultProps} input={value} setInput={wrapped} onAddPastedText={onAddPastedText} />
    )
  }

  function setup(initial: string, onAddPastedText: (content: string) => number = () => 1) {
    const setInput = vi.fn()
    const utils = render(<Harness initial={initial} onAddPastedText={onAddPastedText} setInput={setInput} />)
    const editor = getEditor(utils.container)
    return { ...utils, editor, setInput }
  }

  it('collapses a long paste into a reference and hands over the content', () => {
    const onAddPastedText = vi.fn(() => 1)
    const { editor, setInput } = setup('', onAddPastedText)

    fireEvent.paste(editor, { clipboardData: { getData: () => LONG_PASTE } })

    expect(onAddPastedText).toHaveBeenCalledWith(LONG_PASTE)
    // setInput should have been called with the reference + chip trailing space.
    expect(setInput).toHaveBeenCalledWith(`${REF} `)
  })

  it('inserts a short paste inline without collapsing', () => {
    const onAddPastedText = vi.fn(() => 1)
    const { editor, setInput } = setup('', onAddPastedText)

    fireEvent.paste(editor, { clipboardData: { getData: () => 'one\ntwo' } })

    // Short pastes go through onPasteText → placePastedText → insert verbatim.
    expect(onAddPastedText).not.toHaveBeenCalled()
    expect(setInput).toHaveBeenCalledWith('one\ntwo')
  })

  // The remaining 8 tests (Backspace/Delete/ArrowLeft/ArrowRight/double-click
  // on reference chips) tested textarea-specific offset bookkeeping that
  // usePastedTextEditing.handleRefKeyDown / widenToRef performed. With the
  // rich editor, chips are real DOM elements — the browser's native caret and
  // Backspace treat them as one unit.  These behaviours cannot be tested in
  // jsdom because it does not implement contenteditable editing operations.
  // They are UNVERIFIED until the Step 7 manual browser pass runs — the pass
  // is outstanding, not done. Do not treat them as already covered.
})

describe('Composer context-menu Cut/Copy/Paste/Select-all', () => {
  // jsdom has no navigator.clipboard — mock it for the context-menu tests.
  let origClipboard: typeof navigator.clipboard
  beforeEach(() => {
    origClipboard = navigator.clipboard
    Object.defineProperty(navigator, 'clipboard', {
      value: { readText: async () => '', writeText: async () => {} },
      configurable: true,
      writable: true,
    })
  })
  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', { value: origClipboard, configurable: true, writable: true })
  })

  function Harness({ initial }: { initial: string }) {
    const [value, setValue] = useState(initial)
    return (
      <Composer
        {...defaultProps}
        input={value}
        setInput={setValue}
        onAddPastedText={() => 1}
      />
    )
  }

  /** Right-click the editor at the given position to open the context
   *  menu and snapshot the selection.  Returns the editor element. */
  function rightClick(
    container: HTMLElement,
    selectionStart: number,
    selectionEnd: number,
  ): HTMLElement {
    const editor = getEditor(container)
    editor.focus()
    if (editor instanceof HTMLTextAreaElement) {
      editor.setSelectionRange(selectionStart, selectionEnd)
    } else {
      // Contenteditable: set selection via the Selection API.
      const doc = editor.ownerDocument
      const sel = doc.getSelection()
      if (sel) {
        const range = doc.createRange()
        let startNode: Node | null = null
        let startOff = 0
        let endNode: Node | null = null
        let endOff = 0
        let current = 0
        for (const node of Array.from(editor.childNodes)) {
          const len = (node.textContent ?? '').length
          if (!startNode && current + len >= selectionStart) {
            startNode = node
            startOff = selectionStart - current
          }
          if (!endNode && current + len >= selectionEnd) {
            endNode = node
            endOff = selectionEnd - current
            break
          }
          current += len
        }
        if (startNode && endNode) {
          range.setStart(startNode, startOff)
          range.setEnd(endNode, endOff)
          sel.removeAllRanges()
          sel.addRange(range)
        }
      }
    }
    fireEvent.contextMenu(editor, { clientX: 100, clientY: 100 })
    return editor
  }

  /** Click a context-menu item by its label text. */
  function clickMenuItem(label: string) {
    const buttons = document.querySelectorAll('.ctx-menu-item')
    for (const btn of Array.from(buttons)) {
      if (btn.textContent?.includes(label)) {
        fireEvent.click(btn)
        return
      }
    }
    throw new Error(`Menu item "${label}" not found`)
  }

  // Cut/Paste settle across an awaited `navigator.clipboard` call, so the
  // assertion has to wait for the OUTCOME rather than for a fixed number of
  // frames. These three used `await requestAnimationFrame` as a stand-in for
  // "let React commit", which silently depended on the environment: jsdom
  // schedules rAF on a real ~16ms timer (long enough by luck), happy-dom
  // resolves it in ~0ms (not long enough — measured). `waitFor` polls the real
  // condition, so it is correct under both and has no latent flake margin.
  it('Paste inserts text at a collapsed caret (non-zero position)', async () => {
    navigator.clipboard.readText = async () => 'XYZ'
    const { container } = render(<Harness initial="hello" />)
    rightClick(container, 3, 3)
    await new Promise((r) => requestAnimationFrame(r))
    clickMenuItem('Paste')
    await waitFor(() => expect(getEditorValue(getEditor(container))).toBe('helXYZlo'))
  })

  it('Paste replaces a selection and does not double-apply', async () => {
    navigator.clipboard.readText = async () => 'XX'
    const { container } = render(<Harness initial="hello" />)
    rightClick(container, 1, 4)
    await new Promise((r) => requestAnimationFrame(r))
    clickMenuItem('Paste')
    await waitFor(() => expect(getEditorValue(getEditor(container))).toBe('hXXo'))
  })

  it('Cut removes the selected text and copies it', async () => {
    const written: string[] = []
    navigator.clipboard.writeText = async (t: string) => { written.push(t) }
    const { container } = render(<Harness initial="hello" />)
    rightClick(container, 1, 4)
    await new Promise((r) => requestAnimationFrame(r))
    clickMenuItem('Cut')
    await waitFor(() => expect(getEditorValue(getEditor(container))).toBe('ho'))
    expect(written).toEqual(['ell'])
  })

  it('Copy does not change the editor value', async () => {
    const written: string[] = []
    navigator.clipboard.writeText = async (t: string) => { written.push(t) }
    const { container } = render(<Harness initial="hello" />)
    rightClick(container, 1, 4)
    await new Promise((r) => requestAnimationFrame(r))
    clickMenuItem('Copy')
    const editor = getEditor(container)
    expect(getEditorValue(editor)).toBe('hello')
    expect(written).toEqual(['ell'])
  })
})

// ── Tasks button (composer-bar entry to the TasksPanel) ─────────────
//
// Moved here from WorkingBubble: the pill lived on the working bar, which
// only mounts mid-turn, so the Tasks overlay had no entry point while idle.
// The composer button is always mounted (when the host wires onOpenTasks),
// so the panel is reachable at any time.

describe('Composer tasks button', () => {
  it('renders when onOpenTasks is provided, even with no tasks', () => {
    const { container } = render(<Composer {...defaultProps} onOpenTasks={noop} />)
    expect(container.querySelector('.composer-tasks')).not.toBeNull()
  })

  it('hides when onOpenTasks is absent (host owns the Tasks overlay)', () => {
    const { container } = render(<Composer {...defaultProps} />)
    expect(container.querySelector('.composer-tasks')).toBeNull()
  })

  it('dims to the idle modifier with no digit when no tasks exist', () => {
    const { container } = render(
      <Composer {...defaultProps} onOpenTasks={noop} taskCount={0} totalTaskCount={0} />,
    )
    const btn = container.querySelector('.composer-tasks')!
    expect(btn.classList.contains('composer-tasks-idle')).toBe(true)
    expect(btn.textContent).not.toMatch(/\d/)
  })

  it('stays lit without a digit for ambient-only housekeeping', () => {
    // indicator 0 + total 2 = ambient-only. The digit must not claim
    // housekeeping as activity — same invariant the WorkingBubble pill had:
    // this number and the TasksPanel header cannot disagree.
    const { container } = render(
      <Composer {...defaultProps} onOpenTasks={noop} taskCount={0} totalTaskCount={2} />,
    )
    const btn = container.querySelector('.composer-tasks')!
    expect(btn.classList.contains('composer-tasks-idle')).toBe(false)
    expect(btn.textContent).not.toMatch(/\d/)
    expect(btn.getAttribute('aria-label')).toContain('housekeeping')
  })

  it('shows the indicator count (not the ambient-inclusive total)', () => {
    const { container } = render(
      <Composer {...defaultProps} onOpenTasks={noop} taskCount={1} totalTaskCount={4} />,
    )
    const btn = container.querySelector('.composer-tasks')!
    expect(btn.textContent).toContain('1')
    expect(btn.textContent).not.toContain('4')
  })

  it('stacks the digit over the icon in one fixed slot when tasks run', () => {
    // The digit REPLACES the icon (fixed 18×18 grid cell) instead of sitting
    // beside it — the button's width must not change when tasks appear.
    const { container } = render(
      <Composer {...defaultProps} onOpenTasks={noop} taskCount={2} totalTaskCount={2} />,
    )
    const face = container.querySelector('.composer-tasks-face')!
    expect(face).not.toBeNull()
    expect(container.querySelector('.composer-tasks-icon')).not.toBeNull()
    expect(container.querySelector('.composer-tasks-count')!.textContent).toBe('2')
    expect(container.querySelector('.composer-tasks')!.classList.contains('composer-tasks-live')).toBe(
      true,
    )
  })

  it('never reads 0 while lit: the first task start clamps the gliding digit to 1', () => {
    // useCountUp snaps to the target on MOUNT but glides on RETARGET. On the
    // 0→1 start the tween eases from the previous value 0, so for the first
    // ~60ms of the 300ms ramp Math.round(value) still reads 0 while the digit
    // is already mounted (tasksIndicator > 0 mounts it). The Math.max(1, …)
    // clamp on shownCount is the only thing keeping the digit from flashing
    // "0" against the lit state — this test pins that invariant, so removing
    // the clamp must fail here (the mount-time tests above never retarget,
    // so they cannot catch it).
    const { container, rerender } = render(
      <Composer {...defaultProps} onOpenTasks={noop} taskCount={0} totalTaskCount={0} />,
    )
    expect(container.querySelector('.composer-tasks-count')).toBeNull()

    // First task starts. Assert synchronously after the rerender — before any
    // rAF tick of the glide can ease the value above 0 (act flushes the
    // retarget effect, but the tween's first tick is async).
    rerender(
      <ToastProvider>
        <Composer {...defaultProps} onOpenTasks={noop} taskCount={1} totalTaskCount={1} />
      </ToastProvider>,
    )
    const digit = container.querySelector('.composer-tasks-count')!
    expect(digit.textContent).toBe('1')
  })

  it('calls onOpenTasks on click', () => {
    const onOpenTasks = vi.fn()
    const { container } = render(
      <Composer {...defaultProps} onOpenTasks={onOpenTasks} taskCount={1} totalTaskCount={1} />,
    )
    fireEvent.click(container.querySelector('.composer-tasks')!)
    expect(onOpenTasks).toHaveBeenCalledTimes(1)
  })
})

describe('Composer history image recall', () => {
  function img(): PastedImage {
    return {
      id: 'img-1', data: 'AAAA', mediaType: 'image/png',
      width: 1, height: 2, size: 3, previewUrl: 'blob:live',
    }
  }

  function recallApiStub() {
    return { recallEntry: vi.fn(), restoreDraft: vi.fn(), invalidate: vi.fn() }
  }

  function historyStub(overrides: Partial<InputHistoryApi> = {}) {
    return {
      add: noop, prev: () => null, next: () => null,
      isBrowsing: () => false, reset: () => {},
      ...overrides,
    }
  }

  function wheel(el: Element, deltaY: number) {
    const e = new Event('wheel', { bubbles: true, cancelable: true })
    Object.defineProperty(e, 'deltaY', { value: deltaY })
    Object.defineProperty(e, 'deltaMode', { value: 0 })
    el.dispatchEvent(e)
  }

  it('forwards an entry recall to onRecallImages with the entry id', () => {
    const onRecallImages = recallApiStub()
    const setInput = vi.fn()
    const prev = vi.fn(() => ({ text: 'old', id: 'entry-1', isDraft: false }))
    const { container } = render(
      <Composer
        {...defaultProps}
        setInput={setInput}
        pastedImages={[img()]}
        onRecallImages={onRecallImages}
        history={historyStub({ prev })}
      />,
    )
    const editor = getEditor(container)
    editor.focus()
    wheel(editor, -120)
    expect(prev).toHaveBeenCalledWith('')
    expect(onRecallImages.recallEntry).toHaveBeenCalledWith('entry-1')
    expect(setInput).toHaveBeenCalledWith('old')
  })

  it('a text-only entry recall hands a null id (images cleared)', () => {
    const onRecallImages = recallApiStub()
    const prev = vi.fn(() => ({ text: 'old', id: null, isDraft: false }))
    const { container } = render(
      <Composer
        {...defaultProps}
        pastedImages={[img()]}
        onRecallImages={onRecallImages}
        history={historyStub({ prev })}
      />,
    )
    const editor = getEditor(container)
    editor.focus()
    wheel(editor, -120)
    expect(onRecallImages.recallEntry).toHaveBeenCalledWith(null)
  })

  it('stashes pending images on entering browse, restores them on draft return', () => {
    const onRecallImages = recallApiStub()
    let browsing = false
    const history = {
      add: noop,
      reset: () => {},
      isBrowsing: () => browsing,
      prev: vi.fn(() => {
        browsing = true
        return { text: 'entry', id: 'entry-1', isDraft: false }
      }),
      next: vi.fn(() => {
        browsing = false
        return { text: 'my draft', id: null, isDraft: true }
      }),
    }
    const { container } = render(
      <Composer
        {...defaultProps}
        pastedImages={[img()]}
        onRecallImages={onRecallImages}
        history={history as unknown as InputHistoryApi}
      />,
    )
    const editor = getEditor(container)
    editor.focus()
    vi.useFakeTimers()
    try {
      wheel(editor, -120) // enter browse — stash + load entry images
      expect(onRecallImages.recallEntry).toHaveBeenLastCalledWith('entry-1')
      // The wheel handler gates one step per WHEEL_STEP_MS — cross the gate.
      vi.advanceTimersByTime(1000)
      wheel(editor, 120) // back to the draft — restore the stash
    } finally {
      vi.useRealTimers()
    }
    expect(onRecallImages.restoreDraft).toHaveBeenLastCalledWith([
      { data: 'AAAA', mediaType: 'image/png', width: 1, height: 2, size: 3 },
    ])
  })

  it('Ctrl+P routes through the same recall path', () => {
    const onRecallImages = recallApiStub()
    const prev = vi.fn(() => ({ text: 'old', id: 'entry-2', isDraft: false }))
    const { container } = render(
      <Composer
        {...defaultProps}
        onRecallImages={onRecallImages}
        history={historyStub({ prev })}
      />,
    )
    const editor = getEditor(container)
    editor.focus()
    fireEvent.keyDown(editor, { key: 'p', ctrlKey: true })
    expect(onRecallImages.recallEntry).toHaveBeenCalledWith('entry-2')
  })
})

describe('Composer transcript recovery banner (spec §10)', () => {
  it('degraded shows a Retry rebuild button that calls onRetryReconcile', () => {
    const onRetryReconcile = vi.fn()
    const { getByRole } = render(
      <Composer {...defaultProps} disabled recovery={{ kind: 'degraded' }} onRetryReconcile={onRetryReconcile} />,
    )
    const btn = getByRole('button', { name: 'Retry rebuild' })
    fireEvent.click(btn)
    expect(onRetryReconcile).toHaveBeenCalledOnce()
  })

  it('blocked shows a passive notice without a Retry button AND keeps the editor enabled', () => {
    const { container, queryByRole } = render(
      <Composer {...defaultProps} recovery={{ kind: 'blocked' }} />,
    )
    expect(container.querySelector('.transcript-recovery')).not.toBeNull()
    expect(queryByRole('button', { name: 'Retry rebuild' })).toBeNull()
    // Capable tabs keep working on the old generation: the editor must still
    // render and be enabled (blocked never disables send).
    const editor = getEditor(container)
    expect(editor).not.toBeNull()
    expect(editor.getAttribute('contenteditable')).not.toBe('false')
  })

  it('no recovery renders no banner', () => {
    const { container } = render(<Composer {...defaultProps} />)
    expect(container.querySelector('.transcript-recovery')).toBeNull()
  })
})

describe('Composer rebuild-waiting banner (spec §8.1, Task 6)', () => {
  it('renders the three actions (task-stop / Retry / defer) and each fires its handler', () => {
    const onRetryReconcile = vi.fn()
    const onDeferRebuild = vi.fn()
    const onStopBackgroundTasks = vi.fn()
    const { getByRole, container } = render(
      <Composer
        {...defaultProps}
        rebuildWaiting={{ blockers: ['background-task'], pendingOperationCount: 1 }}
        onRetryReconcile={onRetryReconcile}
        onDeferRebuild={onDeferRebuild}
        onStopBackgroundTasks={onStopBackgroundTasks}
      />,
    )
    expect(container.querySelector('.transcript-recovery-waiting')).not.toBeNull()
    fireEvent.click(getByRole('button', { name: 'Stop tasks' }))
    expect(onStopBackgroundTasks).toHaveBeenCalledOnce()
    fireEvent.click(getByRole('button', { name: 'Retry rebuild' }))
    expect(onRetryReconcile).toHaveBeenCalledOnce()
    fireEvent.click(getByRole('button', { name: 'Defer' }))
    expect(onDeferRebuild).toHaveBeenCalledOnce()
  })

  it('hides Stop tasks when no background-task blocker is present', () => {
    const { queryByRole, getByRole } = render(
      <Composer
        {...defaultProps}
        rebuildWaiting={{ blockers: ['plugin-invocation'], pendingOperationCount: 1 }}
        onRetryReconcile={vi.fn()}
        onDeferRebuild={vi.fn()}
        onStopBackgroundTasks={vi.fn()}
      />,
    )
    expect(queryByRole('button', { name: 'Stop tasks' })).toBeNull()
    expect(getByRole('button', { name: 'Retry rebuild' })).not.toBeNull()
    expect(getByRole('button', { name: 'Defer' })).not.toBeNull()
  })

  it('keeps the editor enabled (waiting never disables send)', () => {
    const { container } = render(
      <Composer {...defaultProps} rebuildWaiting={{ blockers: ['turn'], pendingOperationCount: 1 }} onDeferRebuild={vi.fn()} />,
    )
    const editor = getEditor(container)
    expect(editor).not.toBeNull()
    expect(editor.getAttribute('contenteditable')).not.toBe('false')
  })

  it('no rebuild-waiting renders no waiting banner', () => {
    const { container } = render(<Composer {...defaultProps} rebuildWaiting={null} />)
    expect(container.querySelector('.transcript-recovery-waiting')).toBeNull()
  })
})

describe('Composer queued messages row', () => {
  const queuedItem = (id: string, text: string): TranscriptItem => ({
    id,
    msg: {
      type: 'user',
      uuid: id,
      parent_tool_use_id: null,
      message: { role: 'user', content: text },
    } as unknown as TranscriptItem['msg'],
    plainText: null,
    isCompactSummary: false,
    hiddenByDefault: false,
    deliveryStatus: 'queued',
  })
  const pendingSchedule: ScheduledSend = {
    id: 'sch1',
    sessionId: 's1',
    fireAt: Date.now() + 10 * 60_000,
    body: { text: 'later' },
    status: 'pending',
    createdAt: Date.now(),
  }

  it('renders queued cards above the scheduled-sends row', () => {
    const { container } = render(
      <Composer
        {...defaultProps}
        queuedMessages={[queuedItem('q1', 'hello')]}
        scheduled={{ schedules: [pendingSchedule], now: Date.now(), cancel: noop, dismiss: noop }}
      />,
    )
    const cards = container.querySelectorAll('.queued-msg')
    expect(cards).toHaveLength(1)
    expect(cards[0]!.textContent).toContain('hello')
    const queuedRow = container.querySelector('.queued-messages')!
    const scheduledRow = container.querySelector('.scheduled-sends')!
    // DOCUMENT_POSITION_FOLLOWING: scheduledRow comes after queuedRow.
    expect(queuedRow.compareDocumentPosition(scheduledRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders no queued row when the prop is empty/absent', () => {
    const { container } = render(<Composer {...defaultProps} />)
    expect(container.querySelector('.queued-messages')).toBeNull()
  })

  it('forwards onCancelQueuedMessage to the card ×', () => {
    const onCancelQueuedMessage = vi.fn()
    const { container } = render(
      <Composer
        {...defaultProps}
        queuedMessages={[queuedItem('q1', 'hello')]}
        onCancelQueuedMessage={onCancelQueuedMessage}
      />,
    )
    fireEvent.click(container.querySelector('.queued-msg-cancel')!)
    expect(onCancelQueuedMessage).toHaveBeenCalledWith('q1')
  })

  it('forwards onSteerQueuedMessage to the card zap', () => {
    const onSteerQueuedMessage = vi.fn()
    const { container } = render(
      <Composer
        {...defaultProps}
        queuedMessages={[queuedItem('q1', 'hello')]}
        onSteerQueuedMessage={onSteerQueuedMessage}
      />,
    )
    fireEvent.click(container.querySelector('.queued-msg-steer')!)
    expect(onSteerQueuedMessage).toHaveBeenCalledWith('q1')
  })

  it('unmounts the queued row immediately when the queue clears (no exit tween)', () => {
    // The dock card and the materialized transcript bubble must swap in ONE
    // commit: a collapse exit tween keeping the card mounted would render the
    // prompt in both places for the tween's duration.
    const { container, rerender } = render(
      <Composer {...defaultProps} queuedMessages={[queuedItem('q1', 'hello')]} />,
    )
    expect(container.querySelector('.queued-msg')).toBeTruthy()
    // Structural pin: the collapse's exit tween keeps its CHILDREN mounted for
    // the tween, so the queued slot must not be one of them (happy-dom never
    // runs the tween, so only the structure discriminates here; the browser
    // probe pins the timing).
    expect(container.querySelector('.composer-rows .queued-messages')).toBeNull()
    expect(container.querySelector('.composer-main > .queued-messages')).toBeTruthy()
    rerender(<ToastProvider><Composer {...defaultProps} queuedMessages={[]} /></ToastProvider>)
    expect(container.querySelector('.queued-msg')).toBeNull()
  })
})

describe('Composer initialSelection', () => {
  it('selects the seeded example text after mount focus', () => {
    const text = '/automation 每天上午 9 点总结下项目进展'
    const { container } = render(
      <Composer {...defaultProps} input={text} initialSelection={{ start: 12, end: text.length }} />,
    )
    expect(getEditorValue(getEditor(container))).toBe(text)
    expect(window.getSelection()?.toString()).toBe('每天上午 9 点总结下项目进展')
  })
})
