// @vitest-environment happy-dom
// FilePreviewBody content tests: image files preview as <img> (wired into the
// app-wide Lightbox) instead of UTF-8 mojibake, markdown renders formatted with
// a source toggle, and the body's pending/error/unavailable states. This file
// owns the coverage that used to live in FileViewer.test.tsx — the resource
// pane and the (removed) modal shared this body.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, fireEvent, screen } from '@testing-library/react'
import { FilePreviewBody, type FilePreviewBodyProps } from './FilePreviewBody'
import { ImageViewerProvider } from '../../hooks/useImageViewer'
import type { FileReadResult } from '../../../shared/read-file'

// The PDF viewer internals (pdf.js, worker, zoom) are owned by PdfBody.test.tsx.
// Here we isolate the DECISION TREE: stub the lazy boundary so a PDF branch
// renders a marker and records the props it would hand the real viewer.
const pdfBody = vi.hoisted(() => ({ render: vi.fn() }))
vi.mock('./LazyPdfBody', () => ({
  default: (props: unknown) => {
    pdfBody.render(props)
    return <div data-testid="pdf-body" />
  },
}))

// The open-with menu's own behaviour is covered in OpenWithMenu.test.tsx; here
// it renders inside the preview body, so stub its probes/provider needs.
vi.mock('../../hooks/useOpenPathCapability', () => ({ useOpenPathCapability: () => true }))
vi.mock('../../hooks/useOpenPathApps', () => ({ useOpenPathApps: () => [] }))
vi.mock('../../hooks/useToast', () => ({
  useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), show: vi.fn(), dismiss: vi.fn() }),
}))

// HTML previews mint a preview-origin grant over the API; the grant route's
// own behaviour is pinned server-side (preview-grants.test.ts). Here the
// client just receives a served URL.
vi.mock('../../hooks/useApi', () => ({
  api: {
    post: vi.fn(async () => ({ url: '/api/preview/g1/page.html' })),
    get: vi.fn(),
  },
}))

const PDF_TEXT = '%PDF-1.4\n%%EOF'
const PDF_B64 = btoa(PDF_TEXT)
const PDF_BYTES = new TextEncoder().encode(PDF_TEXT)
const PDF_ADDRESS = 'crw-resource://file/s1/repo/doc.pdf'

// 1×1 PNG — happy-dom decodes data-URL PNGs, so the Lightbox loads cleanly.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

beforeEach(() => {
  pdfBody.render.mockClear()
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
})

function renderBody(
  path: string,
  title: string,
  data: FileReadResult | null,
  over: Partial<FilePreviewBodyProps> = {},
) {
  return render(
    <ImageViewerProvider>
      <FilePreviewBody path={path} title={title} data={data} error={null} loading={false} {...over} />
    </ImageViewerProvider>,
  )
}

describe('FilePreviewBody images', () => {
  it('renders a PNG as a clickable MsgImage, not as mojibake text', () => {
    renderBody('app-home.png', 'app-home.png', {
      available: true,
      contents: PNG_B64,
      encoding: 'base64',
    })
    const img = document.body.querySelector('img.msg-image') as HTMLImageElement
    expect(img).not.toBeNull()
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${PNG_B64}`)
    expect(document.body.querySelector('.file-viewer-code')).toBeNull()
  })

  it('opens the project Lightbox when the image is clicked', () => {
    renderBody('app-home.png', 'app-home.png', {
      available: true,
      contents: PNG_B64,
      encoding: 'base64',
    })
    fireEvent.click(document.body.querySelector('img.msg-image') as HTMLImageElement)
    expect(document.body.querySelector('img.lightbox-img')).not.toBeNull()
  })

  it('shows the size hint instead of a broken img when the image read was truncated', () => {
    renderBody('big.png', 'big.png', {
      available: true,
      contents: PNG_B64,
      encoding: 'base64',
      truncated: true,
    })
    expect(document.body.querySelector('img.msg-image')).toBeNull()
    expect(document.body.querySelector('.file-viewer-truncated')).not.toBeNull()
  })

  it('falls back to the code view when the read did not return base64', () => {
    // SDK contract: `encoding` is absent when an older CLI ignored the
    // request — contents is then utf-8 text and must not become a data URL.
    renderBody('app-home.png', 'app-home.png', {
      available: true,
      contents: 'not-an-image',
    })
    expect(document.body.querySelector('img.msg-image')).toBeNull()
    expect(document.body.querySelector('.file-viewer-code')).not.toBeNull()
  })

  it('renders no broken img when an image file is empty', () => {
    renderBody('empty.png', 'empty.png', { available: true, contents: '', encoding: 'base64' })
    expect(document.body.querySelector('img.msg-image')).toBeNull()
  })

  it('decides image-vs-code from the read path, not the display title', () => {
    // title is a label; the bytes come from path.
    renderBody('/repo/pic.png', 'Screenshot', {
      available: true,
      contents: PNG_B64,
      encoding: 'base64',
    })
    expect(document.body.querySelector('img.msg-image')).not.toBeNull()
  })
})

describe('FilePreviewBody binary files', () => {
  it('shows the binary notice instead of the code view', () => {
    renderBody('/repo/installer.exe', 'installer.exe', { available: true, binary: true })
    expect(document.body.textContent).toContain('binary file')
    expect(document.body.querySelector('.file-viewer-code')).toBeNull()
  })

  it('does not treat a binary outcome as an unavailable read', () => {
    renderBody('/repo/installer.exe', 'installer.exe', { available: true, binary: true })
    expect(document.body.textContent).not.toContain('Needs read permission')
  })
})

describe('FilePreviewBody markdown and text', () => {
  it('renders numbered lines and highlights the line target', () => {
    renderBody('/repo/a.ts', 'a.ts', { available: true, contents: 'one\ntwo\nthree' }, { line: 2 })
    const lines = [...document.body.querySelectorAll<HTMLElement>('[data-line]')]
    expect(lines).toHaveLength(3)
    expect(lines[1].className).toContain('code-line-target')
  })

  it('a line target on a markdown file opens the source view', () => {
    renderBody(
      '/repo/README.md',
      'README.md',
      { available: true, contents: '# Hi\n\ntext' },
      { line: 1 },
    )
    expect(document.body.querySelector('.numbered-code')).not.toBeNull()
    expect(document.body.querySelector('.file-viewer-md')).toBeNull()
  })

  it('falls back to plain text above the line cap', () => {
    const contents = Array.from({ length: 5001 }, (_, i) => `line ${i}`).join('\n')
    renderBody('/repo/huge.ts', 'huge.ts', { available: true, contents }, { line: 10 })
    expect(document.body.querySelectorAll('[data-line]')).toHaveLength(0)
    expect(document.body.textContent).toContain('Line navigation is unavailable')
  })

  it('keeps the code view for non-image files', () => {
    renderBody('Foo.tsx', 'Foo.tsx', { available: true, contents: 'export const x = 1' })
    expect(document.body.querySelector('.file-viewer-code')).not.toBeNull()
    expect(document.body.querySelector('img.msg-image')).toBeNull()
    expect(document.body.textContent).toContain('export const x = 1')
  })

  it('highlights via detectLanguage(path), not the display filename', () => {
    // A bare display label carries no extension; the language must come from the
    // read path, and the label must still land in the bar.
    renderBody('/repo/a.js', 'Screenshot', { available: true, contents: 'const x = 1' })
    expect(document.body.querySelector('[data-line="1"] .hljs-keyword')?.textContent).toBe('const')
    expect(document.body.querySelector('.code-block-lang')?.textContent).toBe('Screenshot')
  })

  it('shows the filename as the bar label while highlighting the detected language', () => {
    renderBody('/repo/a.ts', 'a.ts', { available: true, contents: 'const x = 1' })
    expect(document.body.querySelector('.code-block-lang')?.textContent).toBe('a.ts')
    expect(document.body.querySelector('[data-line="1"] .hljs-keyword')).not.toBeNull()
  })

  it('renders an unknown-extension file as plain text without throwing', () => {
    renderBody('/repo/a.xyz', 'a.xyz', { available: true, contents: 'const x = 1' })
    expect(document.body.querySelector('.hljs-keyword')).toBeNull()
    expect(document.body.querySelector('[data-line="1"]')?.textContent).toBe('const x = 1')
  })

  it('renders a markdown file as formatted markdown, not code', () => {
    const src = `# Hello

**bold** text`
    renderBody('README.md', 'README.md', { available: true, contents: src })
    const md = document.body.querySelector('.file-viewer-md')
    expect(md).not.toBeNull()
    // The transcript pipeline demotes heading levels; assert the heading
    // text lands in some heading, not a specific rank.
    expect(md?.querySelector('h1,h2,h3,h4,h5,h6')?.textContent).toBe('Hello')
    expect(md?.querySelector('strong')?.textContent).toBe('bold')
    expect(document.body.querySelector('.file-viewer-code')).toBeNull()
  })

  it('flips a markdown file to its raw source and back', () => {
    const src = `# Hello

plain`
    renderBody('README.md', 'README.md', { available: true, contents: src })
    expect(document.body.querySelector('.file-viewer-code')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /view source/i }))
    const code = document.body.querySelector('.file-viewer-code')
    expect(code).not.toBeNull()
    expect(code?.textContent).toContain('# Hello')

    fireEvent.click(screen.getByRole('button', { name: /view preview/i }))
    expect(document.body.querySelector('.file-viewer-md')).not.toBeNull()
  })

  it('decides markdown-vs-code from the read path, not the display title', () => {
    renderBody('/repo/README.md', 'Notes', { available: true, contents: '# Hi' })
    expect(document.body.querySelector('.file-viewer-md')).not.toBeNull()
    expect(document.body.querySelector('.file-viewer-code')).toBeNull()
  })
})

describe('FilePreviewBody frontmatter', () => {
  const FM = '---\ntitle: My note\ndraft: false\n---\n\n# Hello\n\nbody text'

  it('renders the frontmatter as a field list above the markdown body', async () => {
    renderBody('README.md', 'README.md', { available: true, contents: FM })
    // The yaml chunk is lazy; allow a cold transform on first load.
    await screen.findByText('My note', undefined, { timeout: 3000 })
    const md = document.body.querySelector('.file-viewer-md')
    expect(md?.querySelector('.frontmatter-fields')).not.toBeNull()
    expect(md?.querySelector('h1,h2,h3,h4,h5,h6')?.textContent).toBe('Hello')
    // The metadata block must not render as markdown (a leading --- rule).
    expect(md?.querySelector('hr')).toBeNull()
  })

  it('source mode shows the full original contents, frontmatter included', () => {
    renderBody('README.md', 'README.md', { available: true, contents: FM }, { line: 1 })
    const code = document.body.querySelector('.file-viewer-code')
    expect(code?.textContent).toContain('title: My note')
    expect(code?.textContent).toContain('# Hello')
    expect(document.body.querySelector('.frontmatter-fields')).toBeNull()
  })

  it('the source toggle shows the full contents including the delimiters', async () => {
    renderBody('README.md', 'README.md', { available: true, contents: FM })
    await screen.findByText('My note', undefined, { timeout: 3000 })
    fireEvent.click(screen.getByRole('button', { name: /view source/i }))
    const code = document.body.querySelector('.file-viewer-code')
    expect(code?.textContent).toContain('---')
    expect(code?.textContent).toContain('title: My note')
    expect(document.body.querySelector('.frontmatter-fields')).toBeNull()
  })

  it('does not eat a leading horizontal rule with no closing delimiter', () => {
    const src = '---\n\n# Hello\n\ntext'
    renderBody('README.md', 'README.md', { available: true, contents: src })
    expect(document.body.querySelector('.frontmatter-fields')).toBeNull()
    expect(document.body.querySelector('.file-viewer-md hr')).not.toBeNull()
    expect(document.body.querySelector('h1,h2,h3,h4,h5,h6')?.textContent).toBe('Hello')
  })
})

describe('FilePreviewBody HTML', () => {
  const SRC = '<!doctype html><html><head><style>h1{color:red}</style></head><body><h1>Hi</h1></body></html>'

  it.each(['/repo/page.html', '/repo/page.htm', '/repo/PAGE.HTML'])(
    'renders %s as a grant-scoped preview origin by default',
    async (path) => {
      renderBody(path, 'page.html', { available: true, contents: SRC })
      // The iframe mounts once the grant resolves.
      const frame = (await vi.waitFor(() => {
        const el = document.body.querySelector('iframe.file-viewer-html-iframe')
        expect(el).not.toBeNull()
        return el
      })) as HTMLIFrameElement
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
      expect(frame.getAttribute('src')).toBe('/api/preview/g1/page.html')
      expect(frame.getAttribute('srcdoc')).toBeNull()
      expect(document.body.querySelector('.file-viewer-code')).toBeNull()
    },
  )

  it('keeps the srcdoc sandbox for upload-sourced HTML (no filesystem path)', () => {
    renderBody('page.html', 'page.html', { available: true, contents: SRC })
    const frame = document.body.querySelector('iframe.file-viewer-html-iframe') as HTMLIFrameElement
    expect(frame).not.toBeNull()
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    const srcdoc = frame.getAttribute('srcdoc') ?? ''
    expect(srcdoc).toContain('<h1>Hi</h1>')
    expect(srcdoc).toContain("default-src 'none'")
    expect(srcdoc).toContain("connect-src 'none'")
  })

  it('flips to source and back from the preview bar', async () => {
    renderBody('/repo/page.html', 'page.html', { available: true, contents: SRC })
    await vi.waitFor(() => {
      expect(document.body.querySelector('iframe.file-viewer-html-iframe')).not.toBeNull()
    })

    fireEvent.click(screen.getByRole('button', { name: /view source/i }))
    expect(document.body.querySelector('iframe.file-viewer-html-iframe')).toBeNull()
    expect(document.body.querySelector('.file-viewer-code')?.textContent).toContain('<h1>Hi</h1>')

    fireEvent.click(screen.getByRole('button', { name: /view preview/i }))
    await vi.waitFor(() => {
      expect(document.body.querySelector('iframe.file-viewer-html-iframe')).not.toBeNull()
    })
    expect(document.body.querySelector('.file-viewer-code')).toBeNull()
  })

  it('a line target opens source and marks the line', () => {
    renderBody(
      '/repo/page.html',
      'page.html',
      { available: true, contents: '<p>one</p>\n<p>two</p>' },
      { line: 2 },
    )
    expect(document.body.querySelector('iframe.file-viewer-html-iframe')).toBeNull()
    const lines = [...document.body.querySelectorAll<HTMLElement>('[data-line]')]
    expect(lines).toHaveLength(2)
    expect(lines[1].className).toContain('code-line-target')
  })

  it('a later line target forces source mode again', async () => {
    const view = renderBody('/repo/page.html', 'page.html', {
      available: true,
      contents: '<p>one</p>\n<p>two</p>',
    })
    await vi.waitFor(() => {
      expect(document.body.querySelector('iframe.file-viewer-html-iframe')).not.toBeNull()
    })
    view.rerender(
      <ImageViewerProvider>
        <FilePreviewBody
          path="/repo/page.html"
          title="page.html"
          data={{ available: true, contents: '<p>one</p>\n<p>two</p>' }}
          error={null}
          loading={false}
          line={2}
          revision={1}
        />
      </ImageViewerProvider>,
    )
    expect(document.body.querySelector('iframe.file-viewer-html-iframe')).toBeNull()
    expect(document.body.querySelectorAll('[data-line]')).toHaveLength(2)
  })

  it('refuses a truncated HTML body instead of rendering a partial document', () => {
    renderBody('/repo/page.html', 'page.html', {
      available: true,
      contents: SRC,
      truncated: true,
    })
    expect(document.body.querySelector('iframe.file-viewer-html-iframe')).toBeNull()
    expect(screen.getByText(/too large to preview/i)).toBeTruthy()
    expect(document.body.querySelector('.file-viewer-code')?.textContent).toContain('<h1>Hi</h1>')
  })

  it('falls back to source when the read was not text', () => {
    renderBody('/repo/page.html', 'page.html', {
      available: true,
      contents: 'PGgxPkhpPC9oMT4=',
      encoding: 'base64',
    })
    expect(document.body.querySelector('iframe.file-viewer-html-iframe')).toBeNull()
    expect(document.body.querySelector('.file-viewer-code')).not.toBeNull()
  })

  it('shows an empty hint instead of an empty frame', () => {
    renderBody('/repo/page.html', 'page.html', { available: true, contents: '   ' })
    expect(document.body.querySelector('iframe.file-viewer-html-iframe')).toBeNull()
    expect(screen.getByText('This HTML file is empty.')).toBeTruthy()
    expect(screen.getByRole('button', { name: /view source/i })).toBeTruthy()
  })

  it('calls onReload from the preview bar', async () => {
    const onReload = vi.fn()
    renderBody('/repo/page.html', 'page.html', { available: true, contents: SRC }, { onReload })
    await vi.waitFor(() => {
      expect(document.body.querySelector('iframe.file-viewer-html-iframe')).not.toBeNull()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reload preview' }))
    expect(onReload).toHaveBeenCalledTimes(1)
  })
})

describe('FilePreviewBody states', () => {
  it('shows Reading… while no response has landed', () => {
    renderBody('/repo/a.ts', 'a.ts', null, { loading: true })
    expect(screen.getByText('Reading…')).toBeTruthy()
  })

  it('shows the read error', () => {
    renderBody('/repo/a.ts', 'a.ts', null, { error: 'Session is not live' })
    expect(screen.getByText('Session is not live')).toBeTruthy()
  })

  it('shows the unavailable hint for a denied or missing read', () => {
    renderBody('/repo/a.ts', 'a.ts', { available: false })
    expect(screen.getByText('Needs read permission, or the file is missing.')).toBeTruthy()
  })

  it('keeps the retained last-good content beside a refetch error', () => {
    renderBody('/repo/a.ts', 'a.ts', { available: true, contents: 'hello world' }, {
      error: 'refetch failed',
    })
    expect(screen.getByText('refetch failed')).toBeTruthy()
    expect(screen.getByText(/hello world/)).toBeTruthy()
  })
})

describe('FilePreviewBody PDFs', () => {
  const pdfData: FileReadResult = { available: true, contents: PDF_B64, encoding: 'base64' }

  it('renders the lazy PDF viewer with the decoded bytes for a base64 PDF', () => {
    renderBody('/repo/doc.pdf', 'doc.pdf', pdfData, { address: PDF_ADDRESS })
    expect(document.body.querySelector('[data-testid="pdf-body"]')).not.toBeNull()
    expect(document.body.querySelector('.file-viewer-code')).toBeNull()
    const props = pdfBody.render.mock.calls.at(-1)?.[0] as {
      bytes: Uint8Array
      title: string
      viewStateKey?: string
    }
    expect(props.bytes).toEqual(PDF_BYTES)
    expect(props.title).toBe('doc.pdf')
  })

  it('keys view-state retention on the resource address', () => {
    renderBody('/repo/doc.pdf', 'doc.pdf', pdfData, { address: PDF_ADDRESS })
    const props = pdfBody.render.mock.calls.at(-1)?.[0] as { viewStateKey?: string }
    expect(props.viewStateKey).toBe(PDF_ADDRESS)
  })

  it('keeps a stable byte identity across re-renders (the viewer load keys on it)', () => {
    const view = renderBody('/repo/doc.pdf', 'doc.pdf', pdfData, { address: PDF_ADDRESS })
    const first = (pdfBody.render.mock.calls.at(-1)?.[0] as { bytes: Uint8Array }).bytes
    view.rerender(
      <ImageViewerProvider>
        <FilePreviewBody
          path="/repo/doc.pdf"
          title="doc.pdf"
          data={{ ...pdfData }}
          error={null}
          loading={false}
          address={PDF_ADDRESS}
        />
      </ImageViewerProvider>,
    )
    const second = (pdfBody.render.mock.calls.at(-1)?.[0] as { bytes: Uint8Array }).bytes
    expect(second).toBe(first)
  })

  it('refuses an over-cap (truncated) PDF and never feeds its bytes to the viewer', () => {
    renderBody('/repo/big.pdf', 'big.pdf', { ...pdfData, truncated: true }, { address: PDF_ADDRESS })
    expect(document.body.querySelector('[data-testid="pdf-body"]')).toBeNull()
    expect(pdfBody.render).not.toHaveBeenCalled()
    const hint = document.body.querySelector('.file-viewer-truncated')
    expect(hint).not.toBeNull()
    // The cap label uses &nbsp; (U+00A0) before "MB", matching the image hint.
    expect(hint?.textContent).toContain('PDF is too large to preview (over 20 MB)')
  })

  it('decides PDF from the read path, not the display title', () => {
    renderBody('/repo/doc.pdf', 'Quarterly Report', pdfData, { address: PDF_ADDRESS })
    expect(document.body.querySelector('[data-testid="pdf-body"]')).not.toBeNull()
  })

  it('does not turn a text file into a PDF viewer because of its title', () => {
    renderBody('/repo/notes.ts', 'notes.pdf', { available: true, contents: 'export const x = 1' })
    expect(document.body.querySelector('[data-testid="pdf-body"]')).toBeNull()
    expect(pdfBody.render).not.toHaveBeenCalled()
    expect(document.body.querySelector('.file-viewer-code')).not.toBeNull()
  })

  it('falls back to the code view when the read did not return base64', () => {
    // SDK contract: `encoding` is absent when an older CLI ignored the request.
    renderBody('/repo/doc.pdf', 'doc.pdf', { available: true, contents: 'not-a-pdf' })
    expect(document.body.querySelector('[data-testid="pdf-body"]')).toBeNull()
    expect(pdfBody.render).not.toHaveBeenCalled()
    expect(document.body.querySelector('.file-viewer-code')).not.toBeNull()
  })
})

// The open-with trigger belongs to the preview content area's top row, never
// the tab bar. Each branch places it on the right edge of its own top row.
describe('FilePreviewBody open-with menu placement', () => {
  const openWith = () => screen.getByRole('button', { name: 'Open with' })

  it('puts the trigger at the right of the binary notice row', () => {
    renderBody('/repo/installer.exe', 'installer.exe', { available: true, binary: true })
    const row = openWith().closest('.file-viewer-notice')
    expect(row).not.toBeNull()
    expect(row?.textContent).toContain('binary file')
    // The trigger is the row's last child (right edge).
    expect(row?.lastElementChild).toBe(openWith())
  })

  it('puts the trigger in the unavailable notice row', () => {
    renderBody('/repo/a.ts', 'a.ts', { available: false, binary: true })
    expect(openWith().closest('.file-viewer-notice')).not.toBeNull()
  })

  it('hides the trigger while the read is still pending', () => {
    renderBody('/repo/a.ts', 'a.ts', null, { loading: true })
    expect(screen.queryByRole('button', { name: 'Open with' })).toBeNull()
  })

  it('embeds the trigger in the code block bar action group', () => {
    renderBody('/repo/a.ts', 'a.ts', { available: true, contents: 'const x = 1' })
    const actions = openWith().closest('.code-block-bar .code-block-actions')
    expect(actions).not.toBeNull()
    expect(actions?.lastElementChild).toBe(openWith())
  })

  it('pairs the trigger with the markdown source toggle in one toolbar row', () => {
    renderBody('/repo/README.md', 'README.md', { available: true, contents: '# Hi' })
    const toolbar = openWith().closest('.file-viewer-toolbar')
    expect(toolbar).not.toBeNull()
    expect(toolbar?.textContent).toContain('View source')
  })

  it('keeps the trigger in the toolbar on the markdown source view (one trigger only)', () => {
    renderBody(
      '/repo/README.md',
      'README.md',
      { available: true, contents: '# Hi' },
      { line: 1 },
    )
    expect(screen.getAllByRole('button', { name: 'Open with' })).toHaveLength(1)
    const toolbar = openWith().closest('.file-viewer-toolbar')
    expect(toolbar).not.toBeNull()
    expect(toolbar?.textContent).toContain('View preview')
    expect(document.body.querySelector('.code-block-bar [aria-label="Open with"]')).toBeNull()
  })

  it('puts the trigger in the HTML preview bar, also in source view', () => {
    renderBody('/repo/page.html', 'page.html', { available: true, contents: '<h1>Hi</h1>' })
    expect(openWith().closest('.file-viewer-html-bar')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /view source/i }))
    expect(screen.getAllByRole('button', { name: 'Open with' })).toHaveLength(1)
    const bar = openWith().closest('.file-viewer-html-bar')
    expect(bar).not.toBeNull()
    expect(bar?.querySelector('[aria-label="Open with"]')).not.toBeNull()
  })

  it('gives an image preview its own right-aligned row above the image', () => {
    renderBody('/repo/app-home.png', 'app-home.png', {
      available: true,
      contents: PNG_B64,
      encoding: 'base64',
    })
    const row = openWith().closest('.file-viewer-toolbar.file-viewer-toolbar-end')
    expect(row).not.toBeNull()
    expect(document.body.querySelector('img.msg-image')).not.toBeNull()
  })

  it('gives a PDF preview its own right-aligned row above the viewer', () => {
    renderBody('/repo/doc.pdf', 'doc.pdf', {
      available: true,
      contents: PDF_B64,
      encoding: 'base64',
    })
    const row = openWith().closest('.file-viewer-toolbar.file-viewer-toolbar-end')
    expect(row).not.toBeNull()
    expect(document.body.querySelector('[data-testid="pdf-body"]')).not.toBeNull()
  })

  it('keeps the trigger on the over-cap image notice row', () => {
    renderBody('/repo/big.png', 'big.png', {
      available: true,
      contents: PNG_B64,
      encoding: 'base64',
      truncated: true,
    })
    const row = openWith().closest('.file-viewer-notice')
    expect(row).not.toBeNull()
    expect(row?.textContent).toContain('too large')
  })

  it('keeps the trigger on the over-cap PDF notice row', () => {
    renderBody('/repo/big.pdf', 'big.pdf', {
      available: true,
      contents: PDF_B64,
      encoding: 'base64',
      truncated: true,
    })
    const row = openWith().closest('.file-viewer-notice')
    expect(row).not.toBeNull()
    expect(row?.textContent).toContain('PDF is too large')
  })

  it('puts the trigger in the read-error notice row when no content is retained', () => {
    renderBody('/repo/a.ts', 'a.ts', null, { error: 'Session is not live' })
    const row = openWith().closest('.file-viewer-notice')
    expect(row).not.toBeNull()
    expect(row?.textContent).toContain('Session is not live')
  })

  it('mounts exactly one trigger when a refetch error keeps the last-good content', () => {
    renderBody('/repo/a.ts', 'a.ts', { available: true, contents: 'hello world' }, {
      error: 'refetch failed',
    })
    const triggers = screen.getAllByRole('button', { name: 'Open with' })
    expect(triggers).toHaveLength(1)
    // The single trigger rides the error row, not the retained code bar.
    expect(triggers[0]!.closest('.file-viewer-notice')?.textContent).toContain('refetch failed')
    expect(document.body.querySelector('.code-block-bar [aria-label="Open with"]')).toBeNull()
  })

  it('keeps the trigger in the HTML empty-state bar', () => {
    renderBody('/repo/page.html', 'page.html', { available: true, contents: '   ' })
    const bar = openWith().closest('.file-viewer-html-bar')
    expect(bar).not.toBeNull()
    expect(bar?.textContent).toContain('empty')
  })

  it('keeps the trigger in the HTML fallback bar for a truncated body', () => {
    renderBody('/repo/page.html', 'page.html', {
      available: true,
      contents: '<h1>Hi</h1>',
      truncated: true,
    })
    const bar = openWith().closest('.file-viewer-html-bar')
    expect(bar).not.toBeNull()
    expect(bar?.textContent).toContain('too large')
  })

  it('omits the trigger when path is only a display filename (upload tabs)', () => {
    // Upload tabs feed a bare basename as `path` for format detection; the
    // server route refuses relative paths, so the menu must not be offered.
    renderBody('notes.md', 'notes.md', { available: true, contents: '# Hi' })
    expect(screen.queryByRole('button', { name: 'Open with' })).toBeNull()
  })

  it('puts the open-in-system-browser action beside the open-with trigger in the HTML bar', () => {
    renderBody('/repo/page.html', 'page.html', { available: true, contents: '<h1>Hi</h1>' })
    const trigger = openWith()
    const browser = screen.getByRole('button', { name: 'Open in system browser' })
    expect(browser.closest('.file-viewer-html-bar')).toBe(trigger.closest('.file-viewer-html-bar'))
    const tail = trigger.closest('.file-viewer-tail')
    expect(tail).not.toBeNull()
    expect(tail?.contains(browser)).toBe(true)
  })

  it('keeps both HTML bar actions in source view, each mounted once', () => {
    renderBody('/repo/page.html', 'page.html', { available: true, contents: '<h1>Hi</h1>' })
    fireEvent.click(screen.getByRole('button', { name: /view source/i }))
    expect(screen.getAllByRole('button', { name: 'Open with' })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Open in system browser' })).toHaveLength(1)
    expect(
      screen.getByRole('button', { name: 'Open in system browser' }).closest('.file-viewer-html-bar'),
    ).not.toBeNull()
  })

  it('omits both HTML actions for an upload filename (no filesystem path)', () => {
    renderBody('page.html', 'page.html', { available: true, contents: '<h1>Hi</h1>' })
    expect(screen.queryByRole('button', { name: 'Open with' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open in system browser' })).toBeNull()
  })

  it('does not show the browser action outside HTML previews', () => {
    renderBody('/repo/a.ts', 'a.ts', { available: true, contents: 'const x = 1' })
    expect(screen.queryByRole('button', { name: 'Open in system browser' })).toBeNull()
  })
})
