// @vitest-environment happy-dom
// The Edit/MultiEdit compact file card: the Write card's anatomy (tile
// glyph + basename + subtitle) with the ±stats as the subtitle and the
// main row FOLDING the diff. Actions live in the tail cluster and must
// not toggle the fold; the path-less fallback keeps the ToolCard chrome.

import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { EditToolView } from './EditWriteViews'
import { SessionCwdProvider } from '../../hooks/useSessionCwd'

vi.mock('../../hooks/useApi', () => ({ api: { post: vi.fn().mockResolvedValue({ infos: [] }) } }))
vi.mock('../../resources/ResourceLinkContext', () => ({
  useResourceLinkContext: () => null,
}))

function renderView(input?: Record<string, unknown>) {
  return render(
    <SessionCwdProvider value="/repo">
      <EditToolView input={input} />
    </SessionCwdProvider>,
  )
}

const EDIT = { old_string: 'a', new_string: 'b' }

describe('EditToolView compact file card', () => {
  it('renders the file-card anatomy: tile glyph + basename + ±stat subtitle', () => {
    const { container } = renderView({ file_path: 'src/components/Chat.tsx', ...EDIT })
    expect(container.querySelector('.file-card.tool-card')).not.toBeNull()
    // Tile glyph (NOT bare): same 34px family tile as the Write card.
    const glyph = container.querySelector('.file-card-main .file-glyph')!
    expect(glyph.classList.contains('file-glyph-code')).toBe(true)
    expect(glyph.querySelector('.file-glyph-svg')).not.toBeNull()
    expect(container.querySelector('.file-card-name')!.textContent).toBe('Chat.tsx')
    const sub = container.querySelector('.file-card-sub')!
    expect(sub.querySelector('.diff-stat-del')!.textContent).toBe('−1')
    expect(sub.querySelector('.diff-stat-add')!.textContent).toBe('+1')
    expect(sub.textContent).toContain('view changes')
    // The old ToolCard header chrome is gone.
    expect(container.querySelector('.tool-card-header')).toBeNull()
    expect(container.querySelector('.tool-card-filepath')).toBeNull()
  })

  it('maps non-code formats to their own family tile (markdown → doc)', () => {
    const { container } = renderView({ file_path: 'docs/README.md', ...EDIT })
    expect(container.querySelector('.file-glyph.file-glyph-doc')).not.toBeNull()
    expect(container.querySelector('.file-glyph-svg text')!.textContent).toBe('M↓')
  })

  it('keeps the letter tile for unknown formats', () => {
    const { container } = renderView({ file_path: 'assets/font.woff2', ...EDIT })
    const glyph = container.querySelector('.file-card-main .file-glyph')!
    expect(glyph.classList.contains('file-glyph-other')).toBe(true)
    expect(glyph.textContent).toBe('W')
  })

  it('the main row folds the diff; tail actions do not toggle it', () => {
    const { container } = renderView({ file_path: 'a.ts', ...EDIT })
    const details = container.querySelector('.edit-diff-details')!
    const summary = container.querySelector('.edit-diff-summary')!
    expect(details.getAttribute('data-state')).toBe('closed')
    fireEvent.click(summary)
    expect(details.getAttribute('data-state')).toBe('open')
    expect(container.querySelector('.edit-diff-scroll .diff-block-inner')).not.toBeNull()
    // Copy click must not fold the diff back.
    fireEvent.click(container.querySelector('.tool-copy-btn')!)
    expect(details.getAttribute('data-state')).toBe('open')
  })

  it('MultiEdit shows the edit count in the subtitle', () => {
    const { container } = renderView({
      file_path: 'a.ts',
      edits: [
        { old_string: 'a', new_string: 'b' },
        { old_string: 'c', new_string: 'd' },
      ],
    })
    expect(container.querySelector('.file-card-sub')!.textContent).toContain('2 edits')
  })

  it('searching force-expands the fold', () => {
    const { container } = render(
      <SessionCwdProvider value="/repo">
        <EditToolView input={{ file_path: 'a.ts', ...EDIT }} searchQuery="a" />
      </SessionCwdProvider>,
    )
    expect(container.querySelector('.edit-diff-details')!.getAttribute('data-state')).toBe('open')
  })

  it('keeps the unified ToolCard chrome on the path-less fallback', () => {
    const { container } = renderView({ ...EDIT })
    expect(container.querySelector('.file-card.tool-card')).not.toBeNull()
    expect(container.querySelector('.tool-card-header')).not.toBeNull()
    expect(container.querySelector('.tool-card-icon .tool-tile svg')).not.toBeNull()
    expect(container.querySelector('.tool-input')).not.toBeNull()
  })
})