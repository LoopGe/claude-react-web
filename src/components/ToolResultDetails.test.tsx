// Verifies ToolResultDetails renders image blocks in a tool_result payload
// as real <img>s (so agent screenshots like mcp__chrome-devtools__take_screenshot
// show up instead of a base64 JSON blob), while still joining + truncating the
// text blocks. Runs in jsdom (src/** .tsx).

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { ToolResultDetails } from './ToolCard'
import { ImageViewerProvider } from '../hooks/useImageViewer'
import { _clearImageContentCacheForTests } from '../hooks/useImageContent'

afterEach(() => cleanup())

describe('ToolResultDetails images', () => {
  it('renders a text + image result as text and an <img>', () => {
    const content = [
      { type: 'text', text: 'screenshot taken' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } },
    ]
    const { container } = render(<ToolResultDetails content={content} />)

    const img = container.querySelector('img.msg-image')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('data:image/jpeg;base64,AAAA')
    // The text part still renders.
    expect(container.textContent).toContain('screenshot taken')
    // Images are wrapped in the result-images row.
    expect(container.querySelector('.tool-result-images')).not.toBeNull()
  })

  it('renders an image-only result as just the <img> (no JSON dump)', () => {
    const content = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } },
    ]
    const { container } = render(<ToolResultDetails content={content} />)

    const img = container.querySelector('img.msg-image')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,BBBB')
    // The raw base64 must not leak into the rendered text (no formatJson dump).
    expect(container.textContent).not.toContain('BBBB')
  })

  it('handles a single image-block object (not wrapped in an array)', () => {
    const content = { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'CCCC' } }
    const { container } = render(<ToolResultDetails content={content} />)

    const img = container.querySelector('img.msg-image')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')).toBe('data:image/webp;base64,CCCC')
  })

  it('preserves block order for interleaved text + image results', () => {
    const content = [
      { type: 'text', text: 'before' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'DDDD' } },
      { type: 'text', text: 'after' },
    ]
    const { container } = render(<ToolResultDetails content={content} />)

    const html = container.innerHTML
    const imgAt = html.indexOf('<img')
    expect(imgAt).toBeGreaterThan(html.indexOf('before'))
    expect(html.indexOf('after')).toBeGreaterThan(imgAt)
  })

  it('keeps invalid image blocks in the text fallback (no <img>)', () => {
    const content = [{ type: 'image', source: { type: 'url', url: 'http://x' } }]
    const { container } = render(<ToolResultDetails content={content} />)

    expect(container.querySelector('img.msg-image')).toBeNull()
    // The invalid block degrades to JSON text (existing behavior).
    expect(container.textContent).toContain('image')
  })

  it('does not crash on a null element in the content array', () => {
    const content = [null, { type: 'text', text: 'survived' }]
    const { container } = render(<ToolResultDetails content={content} />)

    expect(container.textContent).toContain('survived')
  })

  it('opens the viewer grouped over the image run, at the clicked index', () => {
    // happy-dom decodes data-URL PNGs — fixtures must be real images or the
    // viewer shows its failure card instead of the img.
    const PNG_1PX =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    const content = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: `${PNG_1PX}#a` } },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: `${PNG_1PX}#b` } },
    ]
    const { container } = render(
      <ImageViewerProvider>
        <ToolResultDetails content={content} />
      </ImageViewerProvider>,
    )

    const imgs = container.querySelectorAll('img.msg-image')
    expect(imgs).toHaveLength(2)
    // Click the SECOND image: the viewer opens showing it…
    fireEvent.click(imgs[1])
    const viewerImg = document.body.querySelector('img.lightbox-img') as HTMLImageElement
    expect(viewerImg.getAttribute('src')).toBe(`data:image/png;base64,${PNG_1PX}#b`)
    // …and prev navigates to the first image of the same run (grouped).
    fireEvent.click(document.body.querySelector('.lightbox-nav-prev') as HTMLButtonElement)
    expect((document.body.querySelector('img.lightbox-img') as HTMLImageElement).getAttribute('src')).toBe(`data:image/png;base64,${PNG_1PX}#a`)
  })
})

describe('ToolResultDetails durable image refs', () => {
  const REF = { id: `sha256:${'cd'.repeat(32)}`, mediaType: 'image/webp' as const, bytes: 4, width: 10, height: 20 }
  const DIGEST = REF.id.slice('sha256:'.length)
  const REF_BLOCK = { type: 'image', attachment: REF }
  let urlCounter = 0

  beforeEach(() => {
    urlCounter = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (!url.startsWith('/api/attachments/images/')) throw new Error(`unexpected fetch: ${url}`)
      return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'Content-Type': 'image/webp' } }) as Response
    }))
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn(() => `blob:content-${++urlCounter}`), configurable: true, writable: true,
    })
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true, writable: true })
    _clearImageContentCacheForTests()
  })

  afterEach(() => {
    _clearImageContentCacheForTests()
    vi.unstubAllGlobals()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (URL as any).createObjectURL
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (URL as any).revokeObjectURL
  })

  it('resolves a durable ref through the content route (placeholder then blob URL)', async () => {
    const { container } = render(<ToolResultDetails content={[{ type: 'text', text: 'shot' }, REF_BLOCK]} />)
    const placeholder = container.querySelector('.msg-image-loading') as HTMLElement
    expect(placeholder).not.toBeNull()
    expect(placeholder.getAttribute('role')).toBe('img')
    await waitFor(() => {
      const img = container.querySelector('img.msg-image') as HTMLImageElement
      expect(img).not.toBeNull()
      expect(img.getAttribute('src')).toBe('blob:content-1')
    })
    expect(fetch).toHaveBeenCalledWith(`/api/attachments/images/${DIGEST}`)
    expect(container.querySelector('.msg-image-loading')).toBeNull()
  })

  it('shows the unavailable text when the content route refuses a ref', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('gone', { status: 404 }) as Response))
    const { container } = render(<ToolResultDetails content={[REF_BLOCK]} />)
    await waitFor(() => {
      expect(container.textContent).toContain('[image: unavailable]')
    })
    expect(container.querySelector('img.msg-image')).toBeNull()
  })

  it('groups legacy and ref images in source order for the viewer', async () => {
    const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    const content = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_1PX } },
      REF_BLOCK,
    ]
    const { container } = render(
      <ImageViewerProvider>
        <ToolResultDetails content={content} />
      </ImageViewerProvider>,
    )
    await waitFor(() => {
      expect(container.querySelectorAll('img.msg-image')).toHaveLength(2)
    })
    const imgs = container.querySelectorAll('img.msg-image')
    expect(imgs[0].getAttribute('src')).toBe(`data:image/png;base64,${PNG_1PX}`)
    expect(imgs[1].getAttribute('src')).toBe('blob:content-1')
    fireEvent.click(imgs[1])
    expect((document.body.querySelector('img.lightbox-img') as HTMLImageElement).getAttribute('src')).toBe('blob:content-1')
    fireEvent.click(document.body.querySelector('.lightbox-nav-prev') as HTMLButtonElement)
    expect((document.body.querySelector('img.lightbox-img') as HTMLImageElement).getAttribute('src')).toBe(`data:image/png;base64,${PNG_1PX}`)
  })
})
