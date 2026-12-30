import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'
import { useRef, useState } from 'react'
import { render as rtlRender, fireEvent, waitFor } from '@testing-library/react'
import { Composer } from './Composer'
import { ToastProvider } from './ToastProvider'
import type { SlashCommand } from '../types'
import type { ComposerSnippetsApi } from '../hooks/useComposerSnippets'
import type { QuoteCandidate } from './quote-candidates'
import type { PendingQuote } from '../utils/prompt-comments'

// The search hook is mocked so the picker tests drive candidate lists directly;
// the hook's own debounce/abort contract is pinned in useFileSearch.test.ts.
const fileSearchMock = vi.fn()
vi.mock('../hooks/useFileSearch', () => ({
  useFileSearch: (...args: unknown[]) => fileSearchMock(...args),
}))

// The catalog hook fetches on mount; tests pin the catalog directly. Default
// is empty so the file-picker expectations below stay bit-identical.
const catalogMock = vi.fn()
vi.mock('../hooks/useMentionCatalog', () => ({
  useMentionCatalog: (...args: unknown[]) => catalogMock(...args),
}))

// Plugin mention sources: the list and the candidate fetch are pinned here;
// the hooks' own debounce/abort contract lives with them.
const sourcesMock = vi.fn()
vi.mock('../hooks/useMentionSources', () => ({
  useMentionSources: (...args: unknown[]) => sourcesMock(...args),
}))
const candidatesMock = vi.fn()
vi.mock('../hooks/useMentionSourceCandidates', () => ({
  useMentionSourceCandidates: (...args: unknown[]) => candidatesMock(...args),
}))

// happy-dom lacks scrollIntoView; the picker scrolls its highlighted row.
Element.prototype.scrollIntoView = vi.fn()

// No per-file afterEach(cleanup): src/test-setup.ts registers it globally
// (CLAUDE.md — globals:false means RTL's auto-cleanup never self-registers).

function render(ui: ReactElement) {
  return rtlRender(<ToastProvider>{ui}</ToastProvider>)
}

const noop = vi.fn()
const noopAsync = async () => {}
const stubSnippets: ComposerSnippetsApi = {
  snippets: [], loading: false, error: null,
  add: (label, content) => ({ id: 'stub', label, content }),
  update: noop, remove: noop, move: noop, refresh: async () => {},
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
  onAddPastedText: () => 1,
  onSend: noop,
  onInterrupt: noop,
  canInterrupt: false,
  focusSignal: 0,
  snippets: stubSnippets,
  onOpenSnippetsManager: noop,
  onSaveCurrentAsSnippet: noop,
  sessionId: 's1',
}

function Harness({
  commands = [] as SlashCommand[],
  quoteCandidates = [] as QuoteCandidate[],
  onSend = noop,
}: {
  commands?: SlashCommand[]
  quoteCandidates?: QuoteCandidate[]
  onSend?: () => void
}) {
  const [input, setInput] = useState('')
  // Minimal stand-in for Chat's pending-quote cards (the composer quote strip
  // above the editor — quotes are cards, not tokens in the draft text).
  const [quotes, setQuotes] = useState<PendingQuote[]>([])
  const nextKey = useRef(1)
  const onAddQuote = (text: string) => {
    const key = nextKey.current++
    setQuotes((prev) => [...prev, { key, text }])
  }
  return (
    <Composer
      {...defaultProps}
      input={input}
      setInput={setInput}
      commands={commands}
      quoteCandidates={quoteCandidates}
      quotes={quotes}
      onAddQuote={onAddQuote}
      onQuoteRemove={(key) => setQuotes((prev) => prev.filter((q) => q.key !== key))}
      onSend={onSend}
    />
  )
}

function getEditor(container: HTMLElement): HTMLElement {
  return container.querySelector('[contenteditable="true"]')!
}
function getEditorValue(el: HTMLElement): string {
  return el.textContent ?? ''
}
function setEditorText(el: HTMLElement, text: string) {
  el.textContent = text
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

const picker = () => document.querySelector('.file-picker')
const activeRow = () => document.querySelector('.file-picker-item.active')

beforeEach(() => {
  vi.clearAllMocks()
  fileSearchMock.mockReturnValue({ results: [], loading: false, settledQuery: null })
  catalogMock.mockReturnValue({ agents: [], skills: [], plugins: [] })
  sourcesMock.mockReturnValue([])
  candidatesMock.mockReturnValue({ items: [], loading: false })
})

/** A settled search for whatever query is typed: the state after the
 *  debounce + request land. `settledQuery` echoes the query (the hook's
 *  contract) so Enter fall-through reads a genuinely-settled picker. */
function settled(results: Array<{ path: string; dir: boolean }>) {
  fileSearchMock.mockImplementation((_s: unknown, q: string) => ({
    results,
    loading: false,
    settledQuery: q,
  }))
}

describe('Composer @ file picker', () => {
  it('opens the lazy picker when @ is typed', async () => {
    settled([{ path: 'README.md', dir: false }])
    const { container } = render(<Harness />)
    // A bare '@' opens the picker with an empty query (the "type to search"
    // hint); a query character brings the candidate rows.
    setEditorText(getEditor(container), '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('Type to search')
    setEditorText(getEditor(container), '@r')
    await waitFor(() => expect(picker()!.textContent).toContain('README.md'))
  })

  it('ArrowDown + Enter picks the highlighted file and inserts a settled chip', async () => {
    settled([{ path: 'src/a.ts', dir: false }, { path: 'src/b.ts', dir: false }])
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@src')
    await waitFor(() => expect(picker()).not.toBeNull())

    fireEvent.keyDown(editor, { key: 'ArrowDown' })
    expect(activeRow()?.textContent).toContain('src/b.ts')

    fireEvent.keyDown(editor, { key: 'Enter' })
    const chip = editor.querySelector('.file-mention-chip')
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe('@src/b.ts')
    expect(chip!.getAttribute('contenteditable')).toBe('false')
    expect(getEditorValue(editor)).toBe('@src/b.ts ')
    expect(picker()).toBeNull()
  })

  it('Escape dismisses and stays dismissed until the query changes', async () => {
    settled([{ path: 'src/a.ts', dir: false }])
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@src')
    await waitFor(() => expect(picker()).not.toBeNull())

    fireEvent.keyDown(editor, { key: 'Escape' })
    await waitFor(() => expect(picker()).toBeNull())

    // A re-scan at the SAME query (caret restore / unchanged edit) stays closed.
    setEditorText(editor, '@src')
    expect(picker()).toBeNull()

    // Changing the query reopens it.
    setEditorText(editor, '@srcx')
    await waitFor(() => expect(picker()).not.toBeNull())
  })

  it('Shift+Tab dismisses the picker', async () => {
    settled([{ path: 'src/a.ts', dir: false }])
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@src')
    await waitFor(() => expect(picker()).not.toBeNull())
    fireEvent.keyDown(editor, { key: 'Tab', shiftKey: true })
    await waitFor(() => expect(picker()).toBeNull())
  })

  it('Tab on a folder drills, keeping @dir/ editable with breadcrumbs', async () => {
    const ROOT = [{ path: 'src', dir: true }, { path: 'README.md', dir: false }]
    const DRILLED = [{ path: 'src/sub', dir: true }, { path: 'src/a.ts', dir: false }]
    fileSearchMock.mockImplementation((_s: unknown, q: string) => ({
      results: q.endsWith('/') ? DRILLED : ROOT,
      loading: false,
      settledQuery: q,
    }))
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())

    // Flat order is folders first, so index 0 is the 'src' folder.
    fireEvent.keyDown(editor, { key: 'Tab' })
    expect(getEditorValue(editor)).toBe('@src/')
    // The forming drill word stays editable text (caret at its end), not a chip.
    expect(editor.querySelector('.file-mention-chip')).toBeNull()

    await waitFor(() => expect(picker()!.textContent).toContain('src/a.ts'))
    expect(picker()).not.toBeNull()
    expect(document.querySelector('.file-picker-crumbs')!.textContent).toContain('src')
  })

  it('Enter on a folder settles @dir/ as a directory chip', async () => {
    const ROOT = [{ path: 'src', dir: true }, { path: 'README.md', dir: false }]
    const DRILLED = [{ path: 'src/sub', dir: true }, { path: 'src/a.ts', dir: false }]
    fileSearchMock.mockImplementation((_s: unknown, q: string) => ({
      results: q.endsWith('/') ? DRILLED : ROOT,
      loading: false,
      settledQuery: q,
    }))
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    fireEvent.keyDown(editor, { key: 'Tab' }) // drill into src/
    await waitFor(() => expect(picker()!.textContent).toContain('src/sub'))

    fireEvent.keyDown(editor, { key: 'Enter' }) // settle the src/sub folder
    const chip = editor.querySelector('.file-mention-chip')
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe('@src/sub/')
    expect(chip!.getAttribute('data-dir')).toBe('1')
    expect(getEditorValue(editor)).toBe('@src/sub/ ')
    expect(picker()).toBeNull()
  })

  it('mousedown on a file row picks it', async () => {
    settled([{ path: 'src/a.ts', dir: false }])
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@src')
    await waitFor(() => expect(picker()).not.toBeNull())
    fireEvent.mouseDown(document.querySelector('.file-picker-item')!)
    const chip = editor.querySelector('.file-mention-chip')
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe('@src/a.ts')
    expect(getEditorValue(editor)).toBe('@src/a.ts ')
  })

  it('an open quoted span restricts candidates to files', async () => {
    settled([{ path: 'my file.txt', dir: false }, { path: 'my folder', dir: true }])
    const { container } = render(<Harness />)
    setEditorText(getEditor(container), '@"my')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('my file.txt')
    expect(picker()!.textContent).not.toContain('my folder')
  })

  it('keeps the slash and @ pickers mutually exclusive', async () => {
    settled([{ path: 'README.md', dir: false }])
    const commands = [{ name: 'help', description: 'Show help', argumentHint: '' }] as SlashCommand[]
    const { container } = render(<Harness commands={commands} />)
    const editor = getEditor(container)

    setEditorText(editor, '/')
    await waitFor(() => expect(document.querySelector('.cmd-picker')).not.toBeNull())
    expect(picker()).toBeNull()

    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(document.querySelector('.cmd-picker')).toBeNull()
  })
})

// `@quote` (spec §11 phase 2): the current transcript is the candidate source,
// and picking one adds a pending quote card (the composer quote strip) —
// no mention token, no placeholder, no server resolver.
describe('Composer @ quote picker', () => {
  const QUOTES: QuoteCandidate[] = [
    { id: 'm3', role: 'user', excerpt: 'the latest question', text: 'the latest question' },
    { id: 'm2', role: 'assistant', excerpt: 'an earlier answer', text: 'an earlier answer\nwith a second line' },
  ]

  it('groups transcript messages under Quotes above sessions and files', async () => {
    settled([{ path: 'README.md', dir: false }])
    const { container } = render(<Harness quoteCandidates={QUOTES} />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())

    const text = picker()!.textContent ?? ''
    expect(text).toContain('Quotes')
    expect(text.indexOf('Quotes')).toBeLessThan(text.indexOf('the latest question'))
    expect(text).toContain('an earlier answer')
  })

  it('picking a message adds a pending quote card and removes the @query word', async () => {
    settled([])
    const { container } = render(<Harness quoteCandidates={QUOTES} />)
    const editor = getEditor(container)
    // Filtering is case-insensitive substring on the full passage.
    setEditorText(editor, '@EARLIER')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('an earlier answer')
    expect(picker()!.textContent).not.toContain('the latest question')

    fireEvent.mouseDown(document.querySelector('.file-picker-item')!)

    // The quote becomes a card above the editor; the draft text holds no quote
    // token at all.
    const card = container.querySelector('.composer-quote-card')
    expect(card).not.toBeNull()
    expect(card!.textContent).toContain('an earlier answer')
    expect(container.querySelector('.quote-chip')).toBeNull()
    // The forming `@EARLIER` word is gone from the draft.
    expect(getEditorValue(editor)).not.toContain('@EARLIER')
    expect(picker()).toBeNull()
  })

  it('bare @ + Enter settles the highlighted quote row instead of sending', async () => {
    settled([])
    const onSend = vi.fn()
    const { container } = render(<Harness quoteCandidates={QUOTES} onSend={onSend} />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('the latest question')

    fireEvent.keyDown(editor, { key: 'Enter' })
    // Enter commits the highlighted (first) row — a pending quote card — and
    // never sends the message.
    expect(onSend).not.toHaveBeenCalled()
    expect(container.querySelector('.composer-quote-card')!.textContent).toContain('the latest question')
    expect(picker()).toBeNull()
  })

  it('a trailing-slash drill or open quoted span keeps quotes out of the menu', async () => {
    settled([])
    const { container } = render(<Harness quoteCandidates={QUOTES} />)
    const editor = getEditor(container)
    setEditorText(editor, '@src/')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).not.toContain('the latest question')

    setEditorText(editor, '@"latest')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).not.toContain('the latest question')
  })
})

// The grammar chipifies ANY @non-space word (prose "thanks @bob" included),
// so a no-match picker is a common state, not an edge: once the search has
// SETTLED empty for the typed query, Enter must send — not swallow. While the
// search is debounce-pending or in flight the swallow stays (a fast typist
// must not send a half-formed query). A row, when one is listed, always owns
// Enter (commit the selection) — including on a bare `@`.
describe('Composer @ picker Enter fall-through (settled-empty sends)', () => {
  function SendHarness({ onSend }: { onSend: () => void }) {
    const [input, setInput] = useState('')
    return <Composer {...defaultProps} input={input} setInput={setInput} onSend={onSend} />
  }

  it('Enter sends when the search settled empty for the current query', async () => {
    settled([])
    const onSend = vi.fn()
    const { container } = render(<SendHarness onSend={onSend} />)
    const editor = getEditor(container)
    setEditorText(editor, 'thanks @bob')
    await waitFor(() => expect(picker()).not.toBeNull())
    await waitFor(() => expect(picker()!.textContent).toContain('No matching files'))

    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledTimes(1)
    // The picker closes with the send: the value-driven clear on send never
    // runs onChange's at-word scan, so the fall-through owns the close.
    await waitFor(() => expect(picker()).toBeNull())
  })

  it('Enter does NOT send while the query is debounce-pending (nothing settled yet)', async () => {
    // beforeEach default: results [], loading false, settledQuery null —
    // the debounce window before the first search fires.
    const onSend = vi.fn()
    const { container } = render(<SendHarness onSend={onSend} />)
    const editor = getEditor(container)
    setEditorText(editor, 'thanks @bob')
    await waitFor(() => expect(picker()).not.toBeNull())

    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(picker()).not.toBeNull()
  })

  it('Enter does NOT send while the search is in flight', async () => {
    fileSearchMock.mockReturnValue({ results: [], loading: true, settledQuery: null })
    const onSend = vi.fn()
    const { container } = render(<SendHarness onSend={onSend} />)
    const editor = getEditor(container)
    setEditorText(editor, 'thanks @bob')
    await waitFor(() => expect(picker()).not.toBeNull())

    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(picker()).not.toBeNull()
  })

  it('Enter does NOT send when only an OLDER query has settled (stale-visible window)', async () => {
    // 'bo' settled empty; 'bob' is typed and its search has not landed. The
    // empty results on screen belong to 'bo' — they do not authorize 'bob'.
    fileSearchMock.mockReturnValue({ results: [], loading: false, settledQuery: 'bo' })
    const onSend = vi.fn()
    const { container } = render(<SendHarness onSend={onSend} />)
    const editor = getEditor(container)
    setEditorText(editor, 'thanks @bob')
    await waitFor(() => expect(picker()).not.toBeNull())

    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(picker()).not.toBeNull()
  })

  it('bare @ with no candidate rows + Enter sends (the empty query never searches)', async () => {
    const onSend = vi.fn()
    const { container } = render(<SendHarness onSend={onSend} />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('Type to search')

    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(picker()).toBeNull())
  })

  it('a real candidate + Enter still picks (no send)', async () => {
    settled([{ path: 'bob.ts', dir: false }])
    const onSend = vi.fn()
    const { container } = render(<SendHarness onSend={onSend} />)
    const editor = getEditor(container)
    setEditorText(editor, 'thanks @bob')
    await waitFor(() => expect(picker()!.textContent).toContain('bob.ts'))

    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    expect(editor.querySelector('.file-mention-chip')!.textContent).toBe('@bob.ts')
    expect(getEditorValue(editor)).toBe('thanks @bob.ts ')
    expect(picker()).toBeNull()
  })

  it('Shift+Enter never sends through the fall-through (newline stays a newline)', async () => {
    settled([])
    const onSend = vi.fn()
    const { container } = render(<SendHarness onSend={onSend} />)
    const editor = getEditor(container)
    setEditorText(editor, 'thanks @bob')
    await waitFor(() => expect(picker()).not.toBeNull())

    fireEvent.keyDown(editor, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()
  })
})

describe('Composer typed URL reference (@url:)', () => {
  it('offers one synthetic Link row once the query narrows to it', async () => {
    const { container } = render(<Harness />)
    const editor = getEditor(container)

    setEditorText(editor, '@li')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('Link')
    expect(picker()!.textContent).toContain('paste a URL after @url:')
    // The bare-@ case stays the send path: no synthetic row is offered there.
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()!.textContent).not.toContain('paste a URL'))
  })

  it('Enter on the Link row inserts the @url: prefix and closes the picker', async () => {
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@li')
    await waitFor(() => expect(picker()).not.toBeNull())

    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(getEditorValue(editor)).toBe('@url:')
    expect(picker()).toBeNull()
  })

  it('treats a typed @url: token as plain text and never reopens the picker', async () => {
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@url:')
    await waitFor(() => expect(picker()).toBeNull())

    setEditorText(editor, '@url:https://example.com/x')
    await waitFor(() => expect(picker()).toBeNull())
    expect(getEditorValue(editor)).toBe('@url:https://example.com/x')
    expect(editor.querySelector('.file-mention-chip')).toBeNull()
  })
})

describe('Composer @ action candidates (phase 5.2)', () => {
  it('lists agents/skills/plugins on a bare @ and settles the highlighted row on Enter', async () => {
    catalogMock.mockReturnValue({ agents: ['reviewer'], skills: ['pdf'], plugins: ['quota-monitor'] })
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('Agents')
    expect(picker()!.textContent).toContain('@agent:reviewer')
    expect(picker()!.textContent).toContain('$pdf')
    expect(picker()!.textContent).toContain('@plugin:quota-monitor')

    // A listed row owns Enter even on a bare `@`: the highlighted (first)
    // action row settles as a typed-only token, never a chip.
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(getEditorValue(editor)).toBe('@agent:reviewer ')
    expect(editor.querySelector('.file-mention-chip')).toBeNull()
    expect(picker()).toBeNull()

    // A typed prefix narrows the menu and settles identically.
    setEditorText(editor, '@plugin:quo')
    await waitFor(() => expect(picker()!.textContent).toContain('@plugin:quota-monitor'))
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(getEditorValue(editor)).toBe('@plugin:quota-monitor ')
  })

  it('narrows @agent: to agents only — no file rows shadow the prefix', async () => {
    catalogMock.mockReturnValue({ agents: ['reviewer', 'a1'], skills: [], plugins: [] })
    settled([{ path: 'agent:notes.md', dir: false }])
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@agent:')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('@agent:reviewer')
    expect(picker()!.textContent).not.toContain('agent:notes.md')

    setEditorText(editor, '@agent:a1')
    await waitFor(() => expect(picker()!.textContent).toContain('@agent:a1'))
    expect(picker()!.textContent).not.toContain('@agent:reviewer')
  })

  it('tells you what the token will do — subagent, injected body, plugin description (7.8)', async () => {
    catalogMock.mockReturnValue({
      agents: ['reviewer'],
      skills: ['pdf'],
      plugins: ['quota-monitor'],
      pluginDescriptions: { 'quota-monitor': 'Watches API quotas and warns before they run out' },
    })
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    const rows = [...picker()!.querySelectorAll('.file-picker-item')]
    const textOf = (token: string): string =>
      rows.find((row) => row.textContent?.includes(token))?.textContent ?? ''
    expect(textOf('@agent:reviewer')).toContain('starts a subagent')
    expect(textOf('$pdf')).toContain('injects the skill body')
    expect(textOf('@plugin:quota-monitor')).toContain('Watches API quotas')

    // Without a server-side description the plugin row keeps its kind hint.
    catalogMock.mockReturnValue({ agents: [], skills: [], plugins: ['quota-monitor'] })
    setEditorText(editor, '@plugin:quo')
    await waitFor(() => expect(picker()!.textContent).toContain('@plugin:quota-monitor'))
    expect(picker()!.textContent).toContain('commands, agents and MCP tools')
  })

  it('adds the skill description and the plugin MCP names (7.9)', async () => {
    catalogMock.mockReturnValue({
      agents: [],
      skills: ['pdf'],
      plugins: ['quota-monitor', 'lonely'],
      pluginDescriptions: { 'quota-monitor': 'Watches API quotas' },
      pluginMcpServers: { 'quota-monitor': ['quotas', 'alerts'], lonely: ['solo'] },
      skillDescriptions: { pdf: 'Extract text and tables from PDFs' },
    })
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    const rows = [...picker()!.querySelectorAll('.file-picker-item')]
    const textOf = (token: string): string =>
      rows.find((row) => row.textContent?.includes(token))?.textContent ?? ''
    expect(textOf('$pdf')).toContain('Extract text and tables from PDFs')
    expect(textOf('@plugin:quota-monitor')).toContain('Watches API quotas · mcp: quotas, alerts')
    // MCP names without a description still say something useful, and never
    // fall back to the generic kind hint.
    expect(textOf('@plugin:lonely')).toContain('mcp: solo')
    expect(textOf('@plugin:lonely')).not.toContain('commands, agents and MCP tools')
  })

})

describe('Composer @ plugin mention sources (phase 5.3)', () => {
  const source = { id: 'com.example.jira', prefix: 'jira:', title: 'Jira' }

  it('shows one prefix hint per source on a bare @; Enter or Tab inserts the prefix', async () => {
    sourcesMock.mockReturnValue([source])
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('Mentions')
    expect(picker()!.textContent).toContain('@jira:')

    // A listed row owns Enter: the hint row inserts the prefix.
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(getEditorValue(editor)).toBe('@jira:')

    // Tab settles the hinted row identically (fresh picker).
    setEditorText(editor, '@')
    await waitFor(() => expect(picker()).not.toBeNull())
    fireEvent.keyDown(editor, { key: 'Tab' })
    expect(getEditorValue(editor)).toBe('@jira:')
  })

  it('fetches candidates for the typed prefix and settles `@prefix:id`', async () => {
    sourcesMock.mockReturnValue([source])
    candidatesMock.mockReturnValue({
      items: [{ id: 'PROJ-1', label: 'Fix login' }],
      loading: false,
    })
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@jira:PR')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('Jira')
    expect(picker()!.textContent).toContain('Fix login')

    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(getEditorValue(editor)).toBe('@jira:PROJ-1 ')
    expect(editor.querySelector('.file-mention-chip')).toBeNull()
    expect(picker()).toBeNull()
  })

  it('leaves an unknown prefix to the file menu instead of a source', async () => {
    sourcesMock.mockReturnValue([source])
    settled([{ path: 'jira:notes.md', dir: false }])
    const { container } = render(<Harness />)
    const editor = getEditor(container)
    setEditorText(editor, '@linear:PR')
    await waitFor(() => expect(picker()).not.toBeNull())
    expect(picker()!.textContent).toContain('jira:notes.md')
    expect(candidatesMock.mock.calls.every(([, sid]) => sid === null)).toBe(true)
  })
})

describe('Composer mention chip click-to-preview', () => {
  it('forwards a settled chip click to onMentionClick with decoded facts', () => {
    const onMentionClick = vi.fn()
    const { container } = render(
      <Composer {...defaultProps} input="see @src/a.ts now" onMentionClick={onMentionClick} />,
    )
    const chip = container.querySelector('.file-mention-chip')!
    expect(chip).toBeTruthy()
    fireEvent.click(chip)
    expect(onMentionClick).toHaveBeenCalledTimes(1)
    expect(onMentionClick).toHaveBeenCalledWith({ path: 'src/a.ts', dir: false })
  })

  it('keeps chips inert when the host wires no mention click handler', () => {
    const { container } = render(<Composer {...defaultProps} input="see @src/a.ts now" />)
    const chip = container.querySelector('.file-mention-chip')!
    expect(() => fireEvent.click(chip)).not.toThrow()
  })
})
