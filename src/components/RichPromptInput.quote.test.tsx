import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createRef, useRef, useState } from 'react'
import { render, fireEvent, createEvent, act } from '@testing-library/react'
import { RichPromptInput, type RichPromptHandle } from './RichPromptInput'
import {
  QUOTE_REF_ATTR,
  QUOTE_CHIP_SELECTOR,
  QUOTE_REMOVE_ATTR,
  MENTION_CHIP_SELECTOR,
  serializeTokens,
} from '../utils/richPromptDom'
import { placeCaretAtOffset, offsetOf } from './richPromptCaret'
import { joinTokens, formatQuoteRef } from '../utils/pastedText'
import { pasteAtCaret } from './richPromptApi'
import { usePastedTexts } from '../hooks/usePastedTexts'
import { usePastedTextEditing } from '../hooks/usePastedTextEditing'
import { composeOutgoing } from '../utils/outgoing-text'

// RTL cleanup is registered globally in src/test-setup.ts (globals: false means
// it never self-registers); no per-file afterEach here.

// The quote model: the value carries only the inline `[Quote #N]` label; the
// formatted blockquote run lives in a side map (addQuote / quoteContentOf).
// Line-level Markdown guards are applied at SEND-time expansion, never in the
// value — so nothing here expects inserted `\n` separators around a chip.

const LABEL1 = formatQuoteRef(1) // '[Quote #1]' — 10 chars

function editor(container: HTMLElement): HTMLDivElement {
  return container.querySelector('[role="textbox"]') as HTMLDivElement
}

/** Simulate the browser setting the editor's text and leaving the caret at its
 *  end, then firing `input` (what a keystroke does). */
function typeText(el: HTMLDivElement, text: string) {
  el.textContent = text
  placeCaretAtOffset(el, text.length)
  fireEvent.input(el)
}

/** Insert `text` at the LIVE DOM selection (wherever the caret currently sits),
 *  leave the caret after it, and fire `input` — what a real keystroke does. Used
 *  to exercise typing immediately after a settled chip, where the browser appends
 *  separator-less text next to the chip. */
function typeAtCaret(el: HTMLDivElement, text: string) {
  const doc = el.ownerDocument
  const sel = doc.getSelection()!
  const range = sel.getRangeAt(0)
  range.deleteContents()
  const node = doc.createTextNode(text)
  range.insertNode(node)
  range.setStartAfter(node)
  range.collapse(true)
  sel.removeAllRanges()
  sel.addRange(range)
  fireEvent.input(el)
}

/** Current caret offset in VALUE space (the string `onChange` reports). */
function caretValueOffset(el: HTMLDivElement): number {
  const sel = el.ownerDocument.getSelection()!
  return offsetOf(el, sel.anchorNode!, sel.anchorOffset)
}

beforeEach(() => {
  document.getSelection()?.removeAllRanges()
})

/** Mount with an in-memory quote side map. `bodies` seeds restored entries;
 *  `addQuote` allocates the next id and stores the formatted run. The
 *  quoteContentOf closure is rebuilt per render (like a host's inline arrow),
 *  so a rerender always re-runs the reconcile effect. */
function mountQuote(
  initial: string,
  opts: {
    bodies?: Record<number, string>
    comments?: Record<number, string>
    disabled?: boolean
    withAddQuote?: boolean
    onQuoteChipClick?: (id: number, trigger: HTMLElement) => void
  } = {},
) {
  const bodies = new Map<number, string>(
    Object.entries(opts.bodies ?? {}).map(([k, v]) => [Number(k), v]),
  )
  const comments = new Map<number, string>(
    Object.entries(opts.comments ?? {}).map(([k, v]) => [Number(k), v]),
  )
  let nextId = 1 + Math.max(0, ...bodies.keys())
  const addQuote = vi.fn((content: string) => {
    const id = nextId++
    bodies.set(id, content)
    return id
  })
  const onChange = vi.fn()
  const ref = createRef<HTMLDivElement & RichPromptHandle>()
  const view = (value: string) => (
    <RichPromptInput
      value={value}
      onChange={onChange}
      editorRef={ref}
      ariaLabel="Q"
      disabled={opts.disabled}
      addQuote={opts.withAddQuote === false ? undefined : addQuote}
      quoteContentOf={(id) => bodies.get(id)}
      quoteCommentOf={(id) => comments.get(id)}
      onQuoteChipClick={opts.onQuoteChipClick}
    />
  )
  const utils = render(view(initial))
  const el = editor(utils.container)
  return {
    el,
    handle: ref.current!,
    onChange,
    addQuote,
    bodies,
    rerender: (value: string) => utils.rerender(view(value)),
  }
}

describe('RichPromptInput quote chip — rendering and draft restore', () => {
  it('restores a draft label as a settled chip (decoded excerpt, label serialization)', () => {
    const value = `see ${LABEL1} now`
    const { el } = mountQuote(value, { bodies: { 1: '> a\n> b' } })
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)!
    expect(chip).not.toBeNull()
    expect(chip.getAttribute('contenteditable')).toBe('false')
    expect(chip.getAttribute(QUOTE_REF_ATTR)).toBe('1')
    expect(chip.querySelector('.quote-chip-text')!.textContent).toBe('a\nb')
    expect(chip.getAttribute('title')).toBe('a\nb')
    // Display ≠ serialization: the value contribution is the label, not the excerpt.
    expect(joinTokens(serializeTokens(el))).toBe(value)
  })

  it('displays the label itself when the side map has no entry for the id', () => {
    const { el } = mountQuote('[Quote #7]')
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)!
    expect(chip.getAttribute(QUOTE_REF_ATTR)).toBe('7')
    expect(chip.querySelector('.quote-chip-text')!.textContent).toBe('[Quote #7]')
    expect(chip.getAttribute('title')).toBe('[Quote #7]')
    expect(joinTokens(serializeTokens(el))).toBe('[Quote #7]')
  })

  it('displays the label when the host wires no quoteContentOf at all', () => {
    const { container } = render(
      <RichPromptInput value={LABEL1} onChange={vi.fn()} ariaLabel="Q" />,
    )
    const el = editor(container)
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)!
    expect(chip.querySelector('.quote-chip-text')!.textContent).toBe(LABEL1)
    expect(joinTokens(serializeTokens(el))).toBe(LABEL1)
  })

  it('keeps hand-typed blockquote lines as ordinary text (no chipification)', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(
      <RichPromptInput value="" onChange={onChange} ariaLabel="Q" />,
    )
    const el = editor(container)
    typeText(el, '> q\n')
    expect(onChange).toHaveBeenLastCalledWith('> q\n')
    rerender(<RichPromptInput value={'> q\n'} onChange={onChange} ariaLabel="Q" />)
    expect(el.querySelector(QUOTE_CHIP_SELECTOR)).toBeNull()
    expect(el.textContent).toBe('> q\n')
  })

  it('leaves a mention chip and a quote chip coexisting (mention path unaffected)', () => {
    const { el } = mountQuote(`@src/a.ts ${LABEL1}`, { bodies: { 1: '> q' } })
    expect(el.querySelector(MENTION_CHIP_SELECTOR)).not.toBeNull()
    expect(el.querySelector(QUOTE_CHIP_SELECTOR)).not.toBeNull()
  })
})

describe('RichPromptInput insertQuoteAtCaret (select-to-quote insert)', () => {
  it('inserts a settled label chip into an empty draft and stores the formatted run', () => {
    const { el, handle, onChange, addQuote } = mountQuote('')
    handle.insertQuoteAtCaret('hello')
    expect(addQuote).toHaveBeenCalledWith('> hello')
    expect(onChange).toHaveBeenLastCalledWith(`${LABEL1} `)
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)!
    expect(chip.getAttribute(QUOTE_REF_ATTR)).toBe('1')
    expect(chip.querySelector('.quote-chip-text')!.textContent).toBe('hello')
    expect(chip.getAttribute('title')).toBe('hello')
    // Caret lands PAST the auto trailing space (mention-pick convention).
    expect(caretValueOffset(el)).toBe(LABEL1.length + 1)
  })

  it('splices the label at the live mid-line caret, no duplicated space', () => {
    const { el, handle, onChange } = mountQuote('hello world')
    placeCaretAtOffset(el, 5)
    handle.insertQuoteAtCaret('q')
    // The following text already starts with a space → no extra one.
    expect(onChange).toHaveBeenLastCalledWith(`hello${LABEL1} world`)
    expect(onChange.mock.calls.at(-1)![0]).not.toContain('\n')
    expect(caretValueOffset(el)).toBe(5 + LABEL1.length)
  })

  it('inserts before existing prose with one separating space, no blank line', () => {
    const { el, handle, onChange } = mountQuote('prose')
    placeCaretAtOffset(el, 0)
    handle.insertQuoteAtCaret('q')
    expect(onChange).toHaveBeenLastCalledWith(`${LABEL1} prose`)
  })

  it('appends at the draft end when the editor never held a caret', () => {
    const { handle, onChange } = mountQuote('draft')
    document.getSelection()!.removeAllRanges()
    handle.insertQuoteAtCaret('q')
    expect(onChange).toHaveBeenLastCalledWith(`draft${LABEL1} `)
  })

  it('inserts at the remembered mid-draft caret once the selection leaves the editor', () => {
    const { el, handle, onChange } = mountQuote('hello world')
    placeCaretAtOffset(el, 5)
    el.ownerDocument.dispatchEvent(new Event('selectionchange'))
    // Selecting transcript text moves the selection out of the editor.
    document.getSelection()!.removeAllRanges()
    handle.insertQuoteAtCaret('q')
    expect(onChange).toHaveBeenLastCalledWith(`hello${LABEL1} world`)
  })

  it('tracks the latest caret, not the first remembered one', () => {
    const { el, handle, onChange } = mountQuote('hello world')
    placeCaretAtOffset(el, 5)
    el.ownerDocument.dispatchEvent(new Event('selectionchange'))
    placeCaretAtOffset(el, 8)
    el.ownerDocument.dispatchEvent(new Event('selectionchange'))
    document.getSelection()!.removeAllRanges()
    handle.insertQuoteAtCaret('q')
    expect(onChange).toHaveBeenLastCalledWith(`hello wo${LABEL1} rld`)
  })

  it('clamps a remembered caret to a draft that has since shrunk', () => {
    const { el, handle, onChange, rerender } = mountQuote('hello world')
    placeCaretAtOffset(el, 8)
    el.ownerDocument.dispatchEvent(new Event('selectionchange'))
    document.getSelection()!.removeAllRanges()
    rerender('hi')
    handle.insertQuoteAtCaret('q')
    expect(onChange).toHaveBeenLastCalledWith(`hi${LABEL1} `)
  })

  it('formats a multi-line selection as one multi-line run in the side map', () => {
    const { el, handle, onChange, addQuote } = mountQuote('')
    handle.insertQuoteAtCaret('line one\nline two')
    expect(addQuote).toHaveBeenCalledWith('> line one\n> line two')
    expect(onChange).toHaveBeenLastCalledWith(`${LABEL1} `)
    expect(el.querySelector('.quote-chip-text')!.textContent).toBe('line one\nline two')
  })

  it('is a no-op when the editor is disabled (a terminated session is still selectable)', () => {
    const { el, handle, onChange, addQuote } = mountQuote('draft', { disabled: true })
    expect(el.getAttribute('contenteditable')).toBe('false')
    handle.insertQuoteAtCaret('q')
    expect(onChange).not.toHaveBeenCalled()
    expect(addQuote).not.toHaveBeenCalled()
    expect(el.querySelector(QUOTE_CHIP_SELECTOR)).toBeNull()
  })

  it('is a no-op when the host wires no addQuote', () => {
    const { el, handle, onChange } = mountQuote('draft', { withAddQuote: false })
    handle.insertQuoteAtCaret('q')
    expect(onChange).not.toHaveBeenCalled()
    expect(el.querySelector(QUOTE_CHIP_SELECTOR)).toBeNull()
  })
})

describe('RichPromptInput quote chip — atomicity and removal', () => {
  it('never demotes to editable text when the caret sits at the chip boundary', () => {
    // A mention spanning the caret demotes to text; a quote placeholder is
    // always atomic. Caret at the chip's end is INSIDE the mention caret gate
    // (start < caret <= end) — the reconcile must still keep the chip.
    const { el, rerender } = mountQuote(`${LABEL1}x`, { bodies: { 1: '> q' } })
    placeCaretAtOffset(el, LABEL1.length)
    rerender(`${LABEL1}x`) // fresh quoteContentOf identity re-runs the reconcile
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)
    expect(chip).not.toBeNull()
    expect(chip!.getAttribute('contenteditable')).toBe('false')
    expect(caretValueOffset(el)).toBe(LABEL1.length)
  })

  it('removes the whole label atomically when the browser deletes the chip', () => {
    // happy-dom does not implement contenteditable editing; a native Backspace
    // against a contenteditable=false chip removes the WHOLE element. Simulate
    // exactly that DOM mutation and let the serializer report the value.
    const { el, onChange } = mountQuote(`${LABEL1}x`, { bodies: { 1: '> q' } })
    el.querySelector(QUOTE_CHIP_SELECTOR)!.remove()
    fireEvent.input(el)
    expect(onChange).toHaveBeenLastCalledWith('x')
  })

  it('removes exactly one occurrence when the same label appears twice', () => {
    const { el, onChange } = mountQuote(`${LABEL1} and ${LABEL1}`, { bodies: { 1: '> q' } })
    const chips = el.querySelectorAll(QUOTE_CHIP_SELECTOR)
    expect(chips.length).toBe(2)
    chips[1]!.remove()
    fireEvent.input(el)
    expect(onChange).toHaveBeenLastCalledWith(`${LABEL1} and `)
  })

  it('removes the label via the × button, splicing by offset and restoring the caret', () => {
    const { el, onChange } = mountQuote(`a ${LABEL1} b`, { bodies: { 1: '> q' } })
    const btn = el.querySelector(`[${QUOTE_REMOVE_ATTR}]`)!
    expect(btn).not.toBeNull()
    fireEvent.click(btn)
    expect(onChange).toHaveBeenLastCalledWith('a  b')
    expect(el.querySelector(QUOTE_CHIP_SELECTOR)).toBeNull()
    expect(caretValueOffset(el)).toBe(2) // where the chip began
  })

  it('× on the second of two identical labels removes THAT chip, not the first', () => {
    const { el, onChange } = mountQuote(`${LABEL1} and ${LABEL1}`, { bodies: { 1: '> q' } })
    const btns = el.querySelectorAll(`[${QUOTE_REMOVE_ATTR}]`)
    fireEvent.click(btns[1]!)
    expect(onChange).toHaveBeenLastCalledWith(`${LABEL1} and `)
    expect(el.querySelectorAll(QUOTE_CHIP_SELECTOR).length).toBe(1)
  })
})

describe('RichPromptInput quote chip — copy substitution', () => {
  function selectRange(el: HTMLDivElement, configure: (range: Range) => void) {
    const range = el.ownerDocument.createRange()
    configure(range)
    const sel = el.ownerDocument.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
  }

  it('copies the stored Markdown run (not the excerpt or label) for a whole-chip selection', () => {
    const { el } = mountQuote(`a ${LABEL1} z`, { bodies: { 1: '> a\n> b' } })
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)!
    selectRange(el, (r) => {
      r.setStartBefore(chip)
      r.setEndAfter(chip)
    })
    const setData = vi.fn()
    fireEvent.copy(el, { clipboardData: { setData } })
    expect(setData).toHaveBeenCalledWith('text/plain', '> a\n> b')
  })

  it('expands a partial chip selection to the whole chip before substituting', () => {
    const { el } = mountQuote(`a ${LABEL1} z`, { bodies: { 1: '> a\n> b' } })
    const excerpt = el.querySelector('.quote-chip-text')!.firstChild as Text
    selectRange(el, (r) => {
      r.setStart(excerpt, 0)
      r.setEnd(excerpt, 1)
    })
    const setData = vi.fn()
    fireEvent.copy(el, { clipboardData: { setData } })
    expect(setData).toHaveBeenCalledWith('text/plain', '> a\n> b')
  })

  it('keeps the native copy for a selection that touches no quote chip', () => {
    const { el } = mountQuote('abc')
    const text = el.firstChild as Text
    selectRange(el, (r) => {
      r.setStart(text, 1)
      r.setEnd(text, 2)
    })
    const setData = vi.fn()
    fireEvent.copy(el, { clipboardData: { setData } })
    expect(setData).not.toHaveBeenCalled()
  })
})

describe('RichPromptInput quote chip — typing beside a chip stays inline', () => {
  // joinTokens has no line guards: text typed next to a quote chip lands on the
  // SAME line in the value, with no inserted `\n`. The Markdown line rules are
  // deferred to send-time expansion.
  it('keeps typed text on the chip line and the caret after the typed char', () => {
    const { el, onChange, rerender } = mountQuote(LABEL1, { bodies: { 1: '> q' } })
    placeCaretAtOffset(el, LABEL1.length)
    typeAtCaret(el, 'x')
    expect(onChange).toHaveBeenLastCalledWith(`${LABEL1}x`)
    rerender(`${LABEL1}x`)
    expect(caretValueOffset(el)).toBe(LABEL1.length + 1)

    typeAtCaret(el, 'y')
    expect(onChange).toHaveBeenLastCalledWith(`${LABEL1}xy`)
    rerender(`${LABEL1}xy`)
    expect(caretValueOffset(el)).toBe(LABEL1.length + 2)
    expect(onChange.mock.calls.at(-1)![0]).not.toContain('\n')
  })

  it('keeps typed order when the chip follows leading prose', () => {
    const value = `a ${LABEL1}`
    const { el, onChange, rerender } = mountQuote(value, { bodies: { 1: '> q' } })
    placeCaretAtOffset(el, value.length)
    typeAtCaret(el, 'x')
    expect(onChange).toHaveBeenLastCalledWith(`${value}x`)
    rerender(`${value}x`)
    expect(caretValueOffset(el)).toBe(value.length + 1)

    typeAtCaret(el, 'y')
    expect(onChange).toHaveBeenLastCalledWith(`${value}xy`)
    expect(onChange.mock.calls.at(-1)![0]).not.toContain('\n')
  })
})

describe('RichPromptInput send-time expansion (composeOutgoing + expand)', () => {
  // Full integration harness: one usePastedTexts side map backs BOTH placeholder
  // kinds; quotes enter via insertQuoteAtCaret, pastes via the paste pipeline.
  function mountSend(initial = '') {
    const api: { value: string; expand: (t: string) => string } = {
      value: initial,
      expand: (t) => t,
    }
    function Harness() {
      const [value, setValue] = useState(initial)
      const { add, expand, contentOf } = usePastedTexts()
      const { placePastedText } = usePastedTextEditing({ addPastedText: add })
      const ref = useRef<HTMLDivElement & RichPromptHandle>(null)
      api.value = value
      api.expand = expand
      return (
        <RichPromptInput
          value={value}
          onChange={setValue}
          editorRef={ref}
          ariaLabel="Q"
          onPasteText={pasteAtCaret(placePastedText)}
          addQuote={(c) => add(c, 'quote')}
          quoteContentOf={contentOf}
        />
      )
    }
    const { container } = render(<Harness />)
    const el = editor(container)
    // The handle methods are monkey-patched onto the editor element itself.
    return { el, handle: el as HTMLDivElement & RichPromptHandle, api }
  }

  function paste(el: HTMLElement, text: string) {
    fireEvent(
      el,
      createEvent.paste(el, {
        clipboardData: { getData: (t: string) => (t === 'text/plain' ? text : '') },
      }),
    )
  }

  const longBody = Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join('\n')

  it('adds the line-leading guard when the label follows mid-line prose', () => {
    const { el, handle, api } = mountSend('hello world')
    placeCaretAtOffset(el, 'hello world'.length)
    act(() => handle.insertQuoteAtCaret('q'))
    expect(api.value).toBe(`hello world${LABEL1} `)
    // The auto trailing space is trimmed before expansion.
    expect(composeOutgoing(api.value, api.expand).full).toBe('hello world\n> q')
  })

  it('isolates following prose with a blank line at expansion', () => {
    const { el, handle, api } = mountSend('prose')
    placeCaretAtOffset(el, 0)
    act(() => handle.insertQuoteAtCaret('q'))
    expect(api.value).toBe(`${LABEL1} prose`)
    // The separating space rides into the prose line's lead — Markdown-inert
    // (same artifact class as the mid-line insert's original ' world').
    expect(composeOutgoing(api.value, api.expand).full).toBe('> q\n\n prose')
  })

  it('expands a chip with adjacent typed text into guarded Markdown', () => {
    const { el, handle, api } = mountSend('')
    act(() => handle.insertQuoteAtCaret('q'))
    typeAtCaret(el, 'x')
    expect(api.value).toBe(`${LABEL1} x`)
    expect(composeOutgoing(api.value, api.expand).full).toBe('> q\n\n x')
  })

  it('turns a single following newline into a blank line (lazy-continuation guard)', () => {
    const { el, handle, api } = mountSend('')
    act(() => handle.insertQuoteAtCaret('q'))
    typeAtCaret(el, '\nx')
    expect(api.value).toBe(`${LABEL1} \nx`)
    expect(composeOutgoing(api.value, api.expand).full).toBe('> q\n\n \nx')
  })

  it('keeps a literal paste-ref inside quoted content opaque (no second expansion)', () => {
    const { handle, api } = mountSend('')
    act(() => handle.insertQuoteAtCaret('[Pasted text #1]'))
    const { full } = composeOutgoing(api.value, api.expand)
    expect(full).toBe('> [Pasted text #1]')
  })

  it('expands BOTH placeholder kinds sharing one map (paste then quote)', () => {
    const { el, handle, api } = mountSend('')
    paste(el, longBody)
    expect(api.value).toBe('[Pasted text #1 +15 lines] ')
    act(() => handle.insertQuoteAtCaret('q'))
    expect(api.value).toBe(`[Pasted text #1 +15 lines] ${formatQuoteRef(2)} `)
    // The separating space between the two chips rides into the paste body's
    // last-line trail — Markdown-inert trailing whitespace.
    expect(composeOutgoing(api.value, api.expand).full).toBe(`${longBody} \n> q`)
  })

  it('leaves a quote label verbatim when the map entry is of the paste kind', () => {
    const { el, api } = mountSend('')
    paste(el, longBody) // allocates id 1 with kind 'paste'
    typeText(el, LABEL1)
    expect(api.value).toBe(LABEL1)
    expect(composeOutgoing(api.value, api.expand).full).toBe(LABEL1)
  })

  it('collapsed paste before existing whitespace does not double the space (same guard as quote)', () => {
    const { el, api } = mountSend('hello world')
    placeCaretAtOffset(el, 5)
    paste(el, longBody)
    // The following text already starts with a space → no extra one, exactly
    // the quote insertion guard (chipTrailingSpace is shared).
    expect(api.value).toBe('hello[Pasted text #1 +15 lines] world')
  })

  it('collapses a long paste beside hand-typed "> " normally (no quote special case)', () => {
    const { el, api } = mountSend('')
    typeText(el, '> ')
    paste(el, longBody)
    // Hand-typed quote markers are ordinary text; the paste pipeline has no
    // quote-context branch — the ref lands inline and expands to the raw body.
    expect(api.value).toBe('> [Pasted text #1 +15 lines] ')
    expect(composeOutgoing(api.value, api.expand).full).toBe(`> ${longBody}`)
  })
})
describe('RichPromptInput quote chip — comments', () => {
  it('marks a chip carrying a comment and includes the comment in its title', () => {
    const { el } = mountQuote(LABEL1, { bodies: { 1: '> q' }, comments: { 1: 'why this' } })
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)!
    expect(chip.className).toContain('quote-chip-has-comment')
    expect(chip.getAttribute('title')).toBe('q\n\nwhy this')
    expect(joinTokens(serializeTokens(el))).toBe(LABEL1)
  })

  it('does not mark a plain quote chip', () => {
    const { el } = mountQuote(LABEL1, { bodies: { 1: '> q' } })
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)!
    expect(chip.className).not.toContain('quote-chip-has-comment')
    expect(chip.getAttribute('title')).toBe('q')
  })

  it('delegates a chip click (not the remove button) with its id and element', () => {
    const clicks: Array<{ id: number; trigger: HTMLElement }> = []
    const { el } = mountQuote(LABEL1, {
      bodies: { 1: '> q' },
      onQuoteChipClick: (id, trigger) => clicks.push({ id, trigger }),
    })
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR) as HTMLElement
    fireEvent.click(chip.querySelector('.quote-chip-text')!)
    expect(clicks).toHaveLength(1)
    expect(clicks[0]!.id).toBe(1)
    expect(clicks[0]!.trigger).toBe(chip)
  })

  it('passes the optional comment through insertQuoteAtCaret to addQuote', () => {
    const { el, handle, addQuote } = mountQuote('')
    handle.insertQuoteAtCaret('a\nb', 'why')
    expect(addQuote).toHaveBeenCalledWith('> a\n> b', 'why')
    expect(joinTokens(serializeTokens(el))).toBe(`${LABEL1} `)
  })

  it('copies the quote with its comment appended', () => {
    const { el } = mountQuote(`a ${LABEL1} z`, { bodies: { 1: '> q' }, comments: { 1: 'why' } })
    const chip = el.querySelector(QUOTE_CHIP_SELECTOR)!
    const range = el.ownerDocument.createRange()
    range.setStartBefore(chip)
    range.setEndAfter(chip)
    const sel = el.ownerDocument.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    const setData = vi.fn()
    fireEvent.copy(el, { clipboardData: { setData } })
    expect(setData).toHaveBeenCalledWith('text/plain', '> q\n\nwhy')
  })
})

describe('RichPromptInput quote chip — removeQuoteAt (popover Delete)', () => {
  it('splices the chip label out of the value and drops the chip from the DOM', () => {
    const { el, handle, onChange } = mountQuote(`see ${LABEL1} now`, {
      bodies: { 1: '> q' },
      comments: { 1: 'why' },
    })
    expect(el.querySelector(QUOTE_CHIP_SELECTOR)).not.toBeNull()
    handle.removeQuoteAt(1)
    expect(onChange).toHaveBeenLastCalledWith('see  now')
    expect(el.querySelector(QUOTE_CHIP_SELECTOR)).toBeNull()
  })

  it('is a no-op for an unknown id', () => {
    const { handle, onChange } = mountQuote(LABEL1, { bodies: { 1: '> q' } })
    handle.removeQuoteAt(9)
    expect(onChange).not.toHaveBeenCalled()
  })
})
