// HtmlFilePreview: the grant minting flow (payload, failure + retry), the
// per-mode hint copy, and the upload-sourced srcdoc fallback. The grant
// route itself is pinned server-side (preview-grants.test.ts).

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { HtmlFilePreview } from './HtmlFilePreview'

const post = vi.hoisted(() => vi.fn())
vi.mock('../../hooks/useApi', () => ({ api: { post, get: vi.fn() } }))
vi.mock('./OpenInSystemBrowserButton', () => ({
  OpenInSystemBrowserButton: () => <button type="button">open-external</button>,
}))

const SRC = '<!doctype html><html><head></head><body><h1>Hi</h1></body></html>'

function renderPreview(path: string) {
  return render(
    <HtmlFilePreview path={path} title="page.html" contents={SRC} truncated={false} />,
  )
}

beforeEach(() => {
  post.mockReset()
  post.mockResolvedValue({ url: '/api/preview/g1/page.html' })
})

describe('HtmlFilePreview grant mode (absolute paths)', () => {
  it('mints a grant with the file path and the client origin, then mounts the iframe', async () => {
    renderPreview('/repo/page.html')
    await vi.waitFor(() => {
      expect(document.body.querySelector('iframe.file-viewer-html-iframe')).not.toBeNull()
    })
    expect(post).toHaveBeenCalledWith('/preview-grants', {
      path: '/repo/page.html',
      origin: window.location.origin,
    })
    const frame = document.body.querySelector('iframe.file-viewer-html-iframe') as HTMLIFrameElement
    expect(frame.getAttribute('src')).toBe('/api/preview/g1/page.html')
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame.getAttribute('srcdoc')).toBeNull()
    // The open-in-system-browser escape hatch stays.
    expect(screen.getByRole('button', { name: 'open-external' })).toBeTruthy()
    expect(screen.getByText(/only files in this folder/i)).toBeTruthy()
  })

  it('the preview-bar reload re-mints the grant (expired-grant recovery)', async () => {
    renderPreview('/repo/page.html')
    await vi.waitFor(() => {
      expect(document.body.querySelector('iframe.file-viewer-html-iframe')).not.toBeNull()
    })
    fireEvent.click(screen.getByRole('button', { name: /reload preview/i }))
    await vi.waitFor(() => {
      expect(post).toHaveBeenCalledTimes(2)
    })
  })

  it('shows the preparing hint while minting', () => {
    post.mockReturnValue(new Promise(() => {}))
    renderPreview('/repo/page.html')
    expect(screen.getByText(/preparing folder preview/i)).toBeTruthy()
    expect(document.body.querySelector('iframe.file-viewer-html-iframe')).toBeNull()
  })

  it('a failed mint shows the error state; the reload button re-mints', async () => {
    post.mockRejectedValueOnce(new Error('boom'))
    renderPreview('/repo/page.html')
    await vi.waitFor(() => {
      expect(screen.getByText(/could not open the folder preview/i)).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: /reload preview/i }))
    await vi.waitFor(() => {
      expect(document.body.querySelector('iframe.file-viewer-html-iframe')).not.toBeNull()
    })
    expect(post).toHaveBeenCalledTimes(2)
  })

  it('source toggle works while a grant is pending', () => {
    post.mockReturnValue(new Promise(() => {}))
    renderPreview('/repo/page.html')
    fireEvent.click(screen.getByRole('button', { name: /view source/i }))
    expect(document.body.querySelector('.file-viewer-code')?.textContent).toContain('<h1>Hi</h1>')
    fireEvent.click(screen.getByRole('button', { name: /view preview/i }))
    expect(screen.getByText(/preparing folder preview/i)).toBeTruthy()
  })
})

describe('HtmlFilePreview upload mode (bare display names)', () => {
  it('keeps the srcdoc sandbox and never mints a grant', () => {
    renderPreview('page.html')
    const frame = document.body.querySelector('iframe.file-viewer-html-iframe') as HTMLIFrameElement
    expect(frame).not.toBeNull()
    expect(post).not.toHaveBeenCalled()
    expect(frame.getAttribute('srcdoc')).toContain('<h1>Hi</h1>')
    expect(frame.getAttribute('src')).toBeNull()
    expect(screen.getByText(/external resources and links are blocked/i)).toBeTruthy()
    // No open-external action for upload display names.
    expect(screen.queryByRole('button', { name: 'open-external' })).toBeNull()
  })

  it('an upload with a line target still opens source', () => {
    render(
      <HtmlFilePreview path="page.html" title="page.html" contents={SRC} truncated={false} line={1} />,
    )
    expect(document.body.querySelector('iframe.file-viewer-html-iframe')).toBeNull()
    expect(document.body.querySelector('.file-viewer-code')).not.toBeNull()
  })
})
