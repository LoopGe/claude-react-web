// @vitest-environment happy-dom
// The Write tool's compact file card: two-line layout (type glyph + name /
// static size subtitle computed from the tool input), the whole card is the
// open-in-preview affordance when a resource-link context exists, and a
// static div otherwise. The written content no longer renders inline —
// that is the accepted tradeoff, recorded in
// .agents/notes/implemented/simplification/2026-11-29-write-compact-file-card.md.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { WriteToolView } from './EditWriteViews'
import { SessionCwdProvider } from '../../hooks/useSessionCwd'
import { ReopenQuestionProvider } from '../../hooks/useReopenQuestion'
import { ToolResultProvider, ToolStatusProvider } from '../../hooks/usePlanStatus'
import type { ToolResultEntry, ToolStatus } from '../../session-store/types'
import { parseFileResource } from '../../../shared/resource-address'

const linkState = vi.hoisted(() => ({ value: null as null | Record<string, unknown> }))
vi.mock('../../resources/ResourceLinkContext', () => ({
  useResourceLinkContext: () => linkState.value,
}))

const openResource = vi.fn()

beforeEach(() => {
  openResource.mockClear()
  linkState.value = { sessionId: 's1', baseDir: '/repo', openResource }
})

type ViewOpts = {
  toolUseId?: string
  status?: ToolStatus
  result?: ReadonlyMap<string, ToolResultEntry>
  searchQuery?: string
  activeMatchIdx?: number
}

function renderView(input?: Record<string, unknown>, opts?: ViewOpts) {
  const view = (
    <WriteToolView
      input={input}
      toolUseId={opts?.toolUseId}
      searchQuery={opts?.searchQuery}
      activeMatchIdx={opts?.activeMatchIdx}
    />
  )
  const statused =
    opts?.status && opts.toolUseId ? (
      <ToolStatusProvider value={new Map([[opts.toolUseId, opts.status]])}>{view}</ToolStatusProvider>
    ) : (
      view
    )
  const tree = opts?.result ? <ToolResultProvider value={opts.result}>{statused}</ToolResultProvider> : statused
  return render(<SessionCwdProvider value="/repo">{tree}</SessionCwdProvider>)
}

describe('WriteToolView compact file card', () => {
  it('renders glyph + name + static subtitle instead of the diff card', () => {
    const { container } = renderView({ file_path: 'docs/a.md', content: 'a\nb' })
    // Common formats render the drawn document silhouette (markdown mark),
    // not a bare letter tile.
    expect(container.querySelector('.file-glyph.file-glyph-doc .file-glyph-svg')).not.toBeNull()
    expect(container.querySelector('.file-glyph-svg text')!.textContent).toBe('M↓')
    expect(container.querySelector('.file-card-name')!.textContent).toBe('a.md')
    expect(container.querySelector('.file-card-sub')!.textContent).toBe('2 lines · 3 B')
    // The compact card JOINS the .tool-card family (width/spacing/clip/
    // grouped-surface rules hang off it) but the old header/body/diff
    // chrome must be gone, not hidden behind it.
    expect(container.querySelector('.tool-card')).not.toBeNull()
    expect(container.querySelector('.tool-card-header')).toBeNull()
    expect(container.querySelector('.tool-card-body')).toBeNull()
    expect(container.querySelector('.diff-block-inner')).toBeNull()
  })

  it('keeps the letter tile for unknown extensions', () => {
    const { container } = renderView({ file_path: 'assets/font.woff2', content: 'x' })
    const glyph = container.querySelector('.file-glyph')!
    expect(glyph.classList.contains('file-glyph-other')).toBe(true)
    expect(glyph.textContent).toBe('W')
    expect(glyph.querySelector('.file-glyph-svg')).toBeNull()
  })

  it('names the hover title with the resolved absolute path', () => {
    const { container } = renderView({ file_path: 'docs/a.md', content: 'x' })
    expect(container.querySelector('.file-card-main')!.getAttribute('title')).toBe('/repo/docs/a.md')
  })

  it('counts UTF-8 bytes for non-ASCII content', () => {
    const { container } = renderView({ file_path: 'notes.txt', content: '你好' })
    expect(container.querySelector('.file-card-sub')!.textContent).toBe('1 line · 6 B')
  })

  it('opens the file preview when the card is clicked with a link context', () => {
    const { container } = renderView({ file_path: 'docs/a.md', content: 'a\nb' })
    const main = container.querySelector('.file-card-main')!
    expect(main.tagName).toBe('BUTTON')
    fireEvent.click(main)
    expect(openResource).toHaveBeenCalledTimes(1)
    const [sessionId, address, options] = openResource.mock.calls[0]
    expect(sessionId).toBe('s1')
    expect(parseFileResource(address as string)).toEqual({ sessionId: 's1', path: '/repo/docs/a.md' })
    expect(options).toBeUndefined()
  })

  it('degrades to a static card without a link context', () => {
    linkState.value = null
    const { container } = renderView({ file_path: 'docs/a.md', content: 'a\nb' })
    const main = container.querySelector('.file-card-main')!
    expect(main.tagName).toBe('DIV')
    // Still a card — just inert; a click must not throw.
    fireEvent.click(main)
    expect(openResource).not.toHaveBeenCalled()
  })

  // Review round 2: the card owns its tool_result. Dropping ToolCard had
  // silently orphaned the result half (MessageView suppresses the
  // standalone bubble for ids the tool card consumed) — a failed Write's
  // error text must be visible and the indexed result text renderable.
  it('renders the failed write result text inside the card', () => {
    const result = new Map([['tu-1', { content: 'Error: File has not been read yet before writing', isError: true }]])
    const { container } = renderView(
      { file_path: 'docs/a.md', content: 'x' },
      { toolUseId: 'tu-1', status: 'error', result },
    )
    expect(container.querySelector('.file-card .tool-card-result-error')).not.toBeNull()
    expect(container.textContent).toContain('File has not been read yet before writing')
  })

  it('renders the success result inside the card (indexed result text stays renderable)', () => {
    const result = new Map([['tu-1', { content: 'File created successfully at: /repo/docs/a.md', isError: false }]])
    const { container } = renderView(
      { file_path: 'docs/a.md', content: 'x' },
      { toolUseId: 'tu-1', status: 'success', result },
    )
    const section = container.querySelector('.file-card .tool-card-result')
    expect(section).not.toBeNull()
    expect(section!.textContent).toContain('File created successfully at')
  })

  it('falls back to the unified JSON card view for non-object input', () => {
    const { container } = renderView(undefined)
    expect(container.querySelector('.tool-input')).not.toBeNull()
    expect(container.querySelector('.file-card.tool-card')).not.toBeNull()
    expect(container.querySelector('.tool-card-icon .tool-tile')).not.toBeNull()
    expect(container.querySelector('.file-card-name')?.textContent).toBe('write')
    expect(container.querySelector('.file-card-sub')?.textContent).toBe('Raw input')
    expect(container.querySelector('.file-glyph')).toBeNull()
  })

  it('falls back to the unified JSON card view when there is no usable file_path', () => {
    const { container } = renderView({ content: 'orphan text' })
    expect(container.querySelector('.tool-input')).not.toBeNull()
    expect(container.querySelector('.file-card.tool-card')).not.toBeNull()
    // The fallback SHOWS the content as escaped JSON — visible, but not
    // searchable text (extractToolUseDiffText never indexes Write; the
    // uncounted direction is the accepted fallback contract).
    expect(container.textContent).toContain('orphan text')
  })

  // Review round 3: the fallback must still own its tool_result. A
  // path-less Write is the SDK InputValidationError case — the result
  // exists, MessageView suppresses the orphan bubble for it, and nothing
  // else rendered it, so the failure reason vanished.
  it('renders the result even on the JSON fallback', () => {
    const result = new Map([['tu-9', { content: 'Error: the required parameter `file_path` is missing', isError: true }]])
    const { container } = renderView({ content: 'x' }, { toolUseId: 'tu-9', result })
    expect(container.querySelector('.tool-input')).not.toBeNull()
    expect(container.textContent).toContain('the required parameter `file_path` is missing')
  })

  // Review round 3: leaving ToolCard also dropped the minimized-permission
  // reopen chip — the ONLY generic path back to a parked permission after
  // the dialog is minimized.
  it('offers the reopen chip when its pending permission was minimized', () => {
    const onReopenPermission = vi.fn()
    const value = {
      minimizedToolUseIds: new Set<string>(),
      minimizedPlanToolUseIds: new Set<string>(),
      minimizedPermissionToolUseIds: new Set(['tu-1']),
      onReopen: () => {},
      onReopenPlan: () => {},
      onReopenPermission,
    }
    const { container } = render(
      <SessionCwdProvider value="/repo">
        <ReopenQuestionProvider value={value}>
          <WriteToolView input={{ file_path: 'docs/a.md', content: 'x' }} toolUseId="tu-1" />
        </ReopenQuestionProvider>
      </SessionCwdProvider>,
    )
    const chip = container.querySelector('.tool-card-perm-reopen') as HTMLElement
    expect(chip).not.toBeNull()
    fireEvent.click(chip)
    expect(onReopenPermission).toHaveBeenCalledWith('tu-1')
  })

  // Review finding #2: the old ToolCard carried the live status badge via
  // toolUseId; the compact card must not lose it — a failed Write has to
  // look different from a successful one.
  it('shows the error status badge when the write failed', () => {
    const { container } = renderView(
      { file_path: 'docs/a.md', content: 'x' },
      { toolUseId: 'tu-1', status: 'error' },
    )
    expect(container.querySelector('.file-card .tool-status-error')).not.toBeNull()
  })

  it('shows the running badge while the write is still in flight', () => {
    const { container } = renderView(
      { file_path: 'docs/a.md', content: 'x' },
      { toolUseId: 'tu-1', status: 'running' },
    )
    expect(container.querySelector('.file-card .tool-status-running')).not.toBeNull()
  })

  // Review finding #4: search keystrokes re-render the parent with fresh
  // searchQuery/ordinal props the card ignores; memo must stop the child so
  // the UTF-8 encode (whole content → throwaway Uint8Array) runs once per
  // content identity, not once per navigation keystroke.
  it('encodes the content once, not once per search-driven re-render', () => {
    // Pure recording spy over the global TextEncoder — counting encodes
    // FOR THIS CONTENT is the point; the byte array itself is native.
    const RealEncoder = TextEncoder
    const encode = vi.fn()
    ;(globalThis as { TextEncoder: unknown }).TextEncoder = class extends RealEncoder {
      override encode(input?: string): Uint8Array<ArrayBuffer> {
        encode(input)
        return super.encode(input)
      }
    }
    try {
      const input = { file_path: 'docs/a.md', content: 'x'.repeat(4096) }
      const forContent = () => encode.mock.calls.filter((c) => c[0] === input.content).length
      const { rerender } = renderView(input, { searchQuery: 'a' })
      expect(forContent()).toBe(1)
      rerender(
        <SessionCwdProvider value="/repo">
          <WriteToolView input={input} searchQuery="ab" />
        </SessionCwdProvider>,
      )
      expect(forContent()).toBe(1)
    } finally {
      ;(globalThis as { TextEncoder: unknown }).TextEncoder = RealEncoder
    }
  })
})
