// Resource preview modal behaviour: open-by-identity dedupe, focus-on-reopen,
// body states, restore (never auto-opens), and close-collapses
// (docs/resource-tabs-research.md §12).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ResourcePaneProvider } from './ResourcePaneProvider'
import { ResourceModal } from './ResourceModal'
import { ResourcePreviewButton } from './ResourcePreviewButton'
import { __resetOpenInBrowserPendingForTest } from '../hooks/useOpenInBrowser'
import { useOpenResource } from './context'
import type { ResourceProvider } from './registry'
import { fileResource, diffResource, snapshotDiffResource, taskResource, uploadResource } from '../../shared/resource-address'
import { clearResizeObserverStub, stubResizeObserver } from '../test/resize-observer-stub'

const { apiPostMock, apiGetMock, capabilityMock, toastErrorMock, measureMock } = vi.hoisted(() => ({
  apiPostMock: vi.fn(),
  apiGetMock: vi.fn(),
  capabilityMock: vi.fn(),
  toastErrorMock: vi.fn(),
  measureMock: vi.fn(),
}))

vi.mock('../hooks/useApi', () => ({ api: { get: apiGetMock, post: apiPostMock } }))
vi.mock('../hooks/useOpenPathCapability', () => ({ useOpenPathCapability: capabilityMock }))
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ error: toastErrorMock }),
  apiErrorToastOpts: () => undefined,
}))
vi.mock('./resource-modal-measure', () => ({ measureResourceModalBodyHeight: measureMock }))
// The upload body routes pdf tabs to the ref-keyed viewer, which fetches raw
// bytes on mount — a stub keeps the routing assertion hermetic.
vi.mock('../components/UploadPdfModal', () => ({
  UploadPdfViewer: ({ id, name, size }: { id: string; name: string; size: number }) => (
    <div data-testid="upload-pdf-viewer" data-id={id} data-size={String(size)}>
      pdf:{name}
    </div>
  ),
  UploadPdfModal: () => null,
}))

const HTML = fileResource('s1', '/repo/page.html')

const A = fileResource('s1', '/repo/a.ts')
const B = fileResource('s1', '/repo/b.ts')
const KEY = 'crw.resource-pane.v1.s1'

function fileProvider(contents = 'hello world'): ResourceProvider {
  return {
    protocol: 'file',
    async *open() {
      yield { ok: true, value: { available: true, contents } }
    },
  }
}

function Harness({ address }: { address: string }) {
  const open = useOpenResource()
  return (
    <>
      <button type="button" onClick={() => open('s1', address)}>
        open-file
      </button>
      <ResourceModal sessionId="s1" visible />
    </>
  )
}

function MultiHarness({ addresses }: { addresses: string[] }) {
  const open = useOpenResource()
  return (
    <>
      {addresses.map((address, index) => (
        <button key={address} type="button" onClick={() => open('s1', address)}>
          open-{index}
        </button>
      ))}
      <ResourceModal sessionId="s1" visible />
    </>
  )
}

function VisibilityHarness({ visible }: { visible: boolean }) {
  const open = useOpenResource()
  return (
    <>
      <button type="button" onClick={() => open('s1', A)}>
        open-file
      </button>
      <ResourceModal sessionId="s1" visible={visible} />
    </>
  )
}

/* For restore cases: opens the modal via the app-header toggle (which bypasses
   openResource's provider check), like the real UI does. */
function ShowRestoredHarness() {
  return (
    <>
      <ResourcePreviewButton sessionId="s1" />
      <ResourceModal sessionId="s1" visible />
    </>
  )
}

/** The HTML preview mints a preview-origin grant over the same api.post;
 *  only the grant path resolves to a served URL (`about:blank` keeps
 *  happy-dom from actually fetching it) — every other POST answers through
 *  `launch`. */
function grantAwarePost(launch: () => Promise<unknown>) {
  return (path: string): Promise<unknown> =>
    path === '/preview-grants' ? Promise.resolve({ url: 'about:blank' }) : launch()
}

function renderHarness(providers: ResourceProvider[], address = A) {
  return render(
    <ResourcePaneProvider providers={providers}>
      <Harness address={address} />
    </ResourcePaneProvider>,
  )
}

/** Wait for the HTML preview's grant to resolve, then return the LIVE
 *  browser-action button: findByRole can resolve a node the grant's
 *  ready-state subtree swap already replaced (a stale, detached element). */
async function browserAction(): Promise<HTMLButtonElement> {
  await vi.waitFor(() => {
    expect(document.querySelector('iframe.file-viewer-html-iframe')).not.toBeNull()
  })
  return screen.getByRole('button', { name: 'Open in system browser' }) as HTMLButtonElement
}

function seedStoredTabs(tabs: unknown[]) {
  window.localStorage.setItem(
    KEY,
    JSON.stringify({ tabs, activeTabId: (tabs[0] as { id: string }).id, widthPx: 420 }),
  )
}

beforeEach(() => {
  apiPostMock.mockReset()
  // The HTML preview mints a preview-origin grant over the same api.post.
  // `about:blank` keeps happy-dom from actually fetching the served URL;
  // everything else answers `ok`.
  apiPostMock.mockImplementation(grantAwarePost(async () => ({ ok: true })))
  apiGetMock.mockReset()
  __resetOpenInBrowserPendingForTest()
  // The preview body's Open with menu probes installed apps; the modal tests
  // only care about the chrome, so answer with none.
  apiGetMock.mockResolvedValue({ apps: [] })
  capabilityMock.mockReset()
  capabilityMock.mockReturnValue(true)
  toastErrorMock.mockReset()
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }))
  window.localStorage.clear()
})

describe('ResourceModal', () => {
  it('opens a chip and renders the resource body', async () => {
    renderHarness([fileProvider()])
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByRole('tab', { name: 'a.ts' })).toBeTruthy()
    expect(await screen.findByText(/hello world/)).toBeTruthy()
  })

  it('renders the Open with menu inside the file preview body, not the header', async () => {
    renderHarness([fileProvider()])
    fireEvent.click(screen.getByText('open-file'))
    await screen.findByRole('tab', { name: 'a.ts' })
    // Capability resolves true (beforeEach) → the icon-only trigger mounts in
    // the preview content area's top row (the code block bar for this file).
    const trigger = await screen.findByRole('button', { name: 'Open with' })
    expect(trigger.closest('.resource-modal-content')).not.toBeNull()
    expect(trigger.closest('.resource-modal-header')).toBeNull()
  })

  it('omits the Open with menu for a non-file tab', async () => {
    renderHarness([fileProvider()], taskResource('s1', 'task-123456789'))
    fireEvent.click(screen.getByText('open-file'))
    await screen.findByRole('tab', { name: 'Task task-123' })
    expect(screen.queryByRole('button', { name: 'Open with' })).toBeNull()
  })

  it('wears a bare type mark on file-backed chips', async () => {
    renderHarness([fileProvider()])
    fireEvent.click(screen.getByText('open-file'))
    const tab = await screen.findByRole('tab', { name: 'a.ts' })
    // Bare mark: ink-only family class, no 34px tile, decorative.
    const glyph = tab.querySelector('.file-glyph-inline')
    expect(glyph).not.toBeNull()
    expect(glyph!.classList.contains('file-glyph-code')).toBe(true)
    expect(glyph!.classList.contains('file-glyph')).toBe(false)
    expect(glyph!.querySelector('.file-glyph-svg')).not.toBeNull()
    expect(glyph!.getAttribute('aria-hidden')).toBe('true')
  })

  it('leaves task chips text-only', async () => {
    renderHarness([fileProvider()], taskResource('s1', 'task-123456789'))
    fireEvent.click(screen.getByText('open-file'))
    const taskTab = await screen.findByRole('tab', { name: 'Task task-123' })
    expect(taskTab.querySelector('.file-glyph-inline')).toBeNull()
  })

  it('a second open of the same address keeps one chip and focuses it', async () => {
    renderHarness([fileProvider()])
    fireEvent.click(screen.getByText('open-file'))
    await screen.findByRole('tab', { name: 'a.ts' })
    fireEvent.click(screen.getByText('open-file'))
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(1))
    expect(screen.getByRole('tab', { name: 'a.ts' }).getAttribute('aria-selected')).toBe('true')
  })

  it('shows a provider failure instead of a blank body', async () => {
    renderHarness([
      {
        protocol: 'file',
        async *open() {
          yield {
            ok: false,
            failure: { code: 'file/read-failed', message: 'Session is not live' },
          }
        },
      },
    ])
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByText('Session is not live')).toBeTruthy()
  })

  it('keeps the last-good content visible beside a refetch failure', async () => {
    renderHarness([
      {
        protocol: 'file',
        async *open() {
          yield { ok: true, value: { available: true, contents: 'hello world' } }
          yield { ok: false, failure: { code: 'file/read-failed', message: 'refetch failed' } }
        },
      },
    ])
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByText('refetch failed')).toBeTruthy()
    expect(screen.getByText(/hello world/)).toBeTruthy()
  })

  it('closes on Escape', async () => {
    renderHarness([fileProvider()])
    fireEvent.click(screen.getByText('open-file'))
    const tab = await screen.findByRole('tab', { name: 'a.ts' })
    tab.focus()
    fireEvent.keyDown(tab, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('tablist')).toBeNull())
  })

  it('restores tabs closed (never auto-opens) and reuses the restored tab', async () => {
    seedStoredTabs([{ id: 't1', kind: 'file', address: A }])
    renderHarness([fileProvider()])
    expect(screen.queryByRole('tablist')).toBeNull()
    // Reopening the same address focuses the restored tab instead of
    // duplicating it.
    fireEvent.click(screen.getByText('open-file'))
    expect((await screen.findByRole('tab', { name: 'a.ts' })).getAttribute('data-resource-tab')).toBe(
      't1',
    )
    expect(screen.getAllByRole('tab')).toHaveLength(1)
  })

  it('a restored closed surface opens no streams', async () => {
    seedStoredTabs([{ id: 't1', kind: 'file', address: A }])
    let opens = 0
    renderHarness([
      {
        protocol: 'file',
        async *open() {
          opens++
          yield { ok: true, value: { available: true, contents: 'hello world' } }
        },
      },
    ])
    await waitFor(() => expect(screen.queryByRole('tablist')).toBeNull())
    // Give hydration/pin effects a tick: a restored surface must not subscribe.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(opens).toBe(0)
  })

  it('closing the last chip drops the surface entirely', async () => {
    renderHarness([fileProvider()])
    fireEvent.click(screen.getByText('open-file'))
    await screen.findByRole('tab', { name: 'a.ts' })
    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }))
    expect(screen.queryByRole('tablist')).toBeNull()
  })

  it('renders a clear message for a restored kind nothing can open', async () => {
    seedStoredTabs([
      { id: 't1', kind: 'future', address: 'crw-resource://future/s1/x' },
    ])
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <ShowRestoredHarness />
      </ResourcePaneProvider>,
    )
    // The header toggle opens the restored (unknown-kind) tab without going
    // through openResource's provider check.
    fireEvent.click(await screen.findByRole('button', { name: /show resource preview/i }))
    expect(await screen.findByText('Nothing can open this address.')).toBeTruthy()
  })

  it('ArrowRight selects the next tab', async () => {
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[A, B]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    await screen.findByRole('tab', { name: 'a.ts' })
    fireEvent.click(screen.getByText('open-1'))
    const second = await screen.findByRole('tab', { name: 'b.ts' })
    // The second open made B active; arrows move relative to the ACTIVE tab.
    second.focus()
    fireEvent.keyDown(second, { key: 'ArrowRight' })
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'a.ts' }).getAttribute('aria-selected')).toBe('true')
    })
    fireEvent.keyDown(screen.getByRole('tab', { name: 'a.ts' }), { key: 'ArrowRight' })
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'b.ts' }).getAttribute('aria-selected')).toBe('true')
    })
  })

  it('renders a diff resource body', async () => {
    const address = diffResource({
      sessionId: 's1',
      cwd: '/repo',
      path: 'src/a.ts',
      basis: { type: 'worktree' },
    })
    const provider: ResourceProvider = {
      protocol: 'diff',
      async *open() {
        yield {
          ok: true,
          value: {
            path: 'src/a.ts',
            staged: false,
            truncated: false,
            totalLines: 3,
            text: '@@ -1 +1 @@\n-x\n+y\n',
            isBinary: false,
          },
        }
      },
    }
    renderHarness([provider], address)
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByText('worktree')).toBeTruthy()
    expect(await screen.findByText('src/a.ts')).toBeTruthy()
    expect(document.body.querySelectorAll('.git-diff-row').length).toBeGreaterThan(0)
  })

  it('renders the snapshot-diff file list and switches files', async () => {
    const address = snapshotDiffResource('s1', 'm1')
    const provider: ResourceProvider = {
      protocol: 'snapshot-diff',
      async *open() {
        yield {
          ok: true,
          value: {
            diffs: [
              {
                file: 'src/a.ts',
                status: 'modified',
                additions: 1,
                deletions: 1,
                patch: '@@ -1 +1 @@\n-a\n+new-a\n',
              },
              {
                file: 'src/b.ts',
                status: 'added',
                additions: 1,
                deletions: 0,
                patch: '@@ -0,0 +1 @@\n+new-b\n',
              },
            ],
          },
        }
      },
    }
    renderHarness([provider], address)
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByText('src/a.ts')).toBeTruthy()
    expect(await screen.findByText('src/b.ts')).toBeTruthy()
    expect(await screen.findByText('new-a')).toBeTruthy()
    fireEvent.click(screen.getByText('src/b.ts'))
    expect(await screen.findByText('new-b')).toBeTruthy()
  })

  it('refreshes the snapshot diff on demand', async () => {
    let opens = 0
    const address = snapshotDiffResource('s1', 'm2')
    const provider: ResourceProvider = {
      protocol: 'snapshot-diff',
      async *open() {
        opens += 1
        yield { ok: true, value: { diffs: [] } }
      },
    }
    renderHarness([provider], address)
    fireEvent.click(screen.getByText('open-file'))
    await screen.findByText('No file changes at this anchor.')
    expect(opens).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: /refresh snapshot diff/i }))
    await waitFor(() => expect(opens).toBe(2))
  })

  it('opens a markdown file link as a resource with its line target', async () => {
    const readme = fileResource('s1', '/repo/docs/README.md')
    const target = fileResource('s1', '/repo/src/a.ts')
    const provider: ResourceProvider = {
      protocol: 'file',
      async *open(address) {
        if (address === readme) {
          yield {
            ok: true,
            value: {
              available: true,
              contents: '[open code](../src/a.ts#L10)\n\n[external](https://example.com)\n\n[api](/api/settings)',
            },
          }
          return
        }
        if (address === target) {
          const contents = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n')
          yield { ok: true, value: { available: true, contents } }
          return
        }
        yield { ok: true, value: { available: true, contents: '' } }
      },
    }
    renderHarness([provider], readme)
    fireEvent.click(screen.getByText('open-file'))
    const link = await screen.findByRole('link', { name: 'open code' })
    expect(screen.getByRole('link', { name: 'external' }).getAttribute('target')).toBe('_blank')
    // Root-relative hrefs are web URLs, not workspace files.
    expect(screen.getByRole('link', { name: 'api' }).getAttribute('target')).toBe('_blank')

    fireEvent.click(link)
    expect(await screen.findByRole('tab', { name: 'a.ts' })).toBeTruthy()
    await waitFor(() => {
      expect(document.querySelector('[data-line="10"]')?.className).toContain('code-line-target')
    })
  })

  it('opens a task resource without a provider (client-local kind)', async () => {
    const address = taskResource('s1', 'task-123456789')
    renderHarness([fileProvider()], address)
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByRole('tab', { name: 'Task task-123' })).toBeTruthy()
    expect(await screen.findByText(/loading task/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open in system browser' })).toBeNull()
  })

  it('does not create a chip for a kind with no provider', () => {
    renderHarness([fileProvider()], 'crw-resource://diff/s1/worktree/a.ts')
    fireEvent.click(screen.getByText('open-file'))
    expect(screen.queryByRole('tablist')).toBeNull()
  })

  it('hiding the panel collapses the modal and it does not auto-open on return', async () => {
    const { rerender } = render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <VisibilityHarness visible />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-file'))
    await screen.findByRole('tab', { name: 'a.ts' })

    rerender(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <VisibilityHarness visible={false} />
      </ResourcePaneProvider>,
    )
    await waitFor(() => expect(screen.queryByRole('tablist')).toBeNull())

    rerender(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <VisibilityHarness visible />
      </ResourcePaneProvider>,
    )
    // Tabs survive, but the modal must not pop open again (the header button
    // owns reopening now).
    expect(screen.queryByRole('tablist')).toBeNull()
  })

  it('disambiguates chips that share a basename with a parent path', async () => {
    const other = fileResource('s1', '/repo/src/a.ts') // same basename as A
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[A, other]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    // One tab: the plain basename is unambiguous.
    await screen.findByRole('tab', { name: 'a.ts' })
    fireEvent.click(screen.getByText('open-1'))
    // Two tabs share the basename, so both switch to parent/base.
    expect(await screen.findByRole('tab', { name: 'src/a.ts' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'repo/a.ts' })).toBeTruthy()
  })

  it('opens the active HTML file in the system browser', async () => {
    renderHarness([fileProvider()], HTML)
    fireEvent.click(screen.getByText('open-file'))

    fireEvent.click(await browserAction())

    await waitFor(() => {
      expect(apiPostMock).toHaveBeenCalledWith('/open-path', { path: '/repo/page.html', target: 'browser' })
    })
  })

  it.each(['/repo/page.htm', '/repo/page.HTML', '/repo/page.HTM'])(
    'shows the browser action for %s',
    async (path) => {
      renderHarness([fileProvider()], fileResource('s1', path))
      fireEvent.click(screen.getByText('open-file'))

      expect(await screen.findByRole('button', { name: 'Open in system browser' })).toBeTruthy()
    },
  )

  it('shows the browser action only while the HTML tab is active', async () => {
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[HTML, A]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    expect(await screen.findByRole('button', { name: 'Open in system browser' })).toBeTruthy()

    fireEvent.click(screen.getByText('open-1'))

    expect(await screen.findByRole('tab', { name: 'a.ts' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open in system browser' })).toBeNull()
  })

  it('hides the browser action for a remote client', async () => {
    capabilityMock.mockReturnValue(false)
    renderHarness([fileProvider()], HTML)
    fireEvent.click(screen.getByText('open-file'))

    expect(await screen.findByRole('tab', { name: 'page.html' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open in system browser' })).toBeNull()
  })

  it('disables the browser action until the request settles', async () => {
    let resolvePost!: (value: { ok: boolean }) => void
    apiPostMock.mockImplementation(
      grantAwarePost(() => new Promise<{ ok: boolean }>((resolve) => { resolvePost = resolve })),
    )
    renderHarness([fileProvider()], HTML)
    fireEvent.click(screen.getByText('open-file'))
    const button = await browserAction()

    fireEvent.click(button)
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
    expect(apiPostMock.mock.calls.filter((call) => call[0] === '/open-path')).toHaveLength(1)

    resolvePost({ ok: true })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
  })

  it('does not block a different HTML tab while another launch is pending', async () => {
    const otherHtml = fileResource('s1', '/repo/other.html')
    let resolvePost!: (value: { ok: boolean }) => void
    apiPostMock.mockImplementation(
      grantAwarePost(() => new Promise<{ ok: boolean }>((resolve) => { resolvePost = resolve })),
    )
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[HTML, otherHtml]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    fireEvent.click(await browserAction())

    fireEvent.click(screen.getByText('open-1'))
    const otherButton = await screen.findByRole('button', { name: 'Open in system browser' })
    expect((otherButton as HTMLButtonElement).disabled).toBe(false)

    resolvePost({ ok: true })
    fireEvent.click(screen.getByText('open-0'))
    const originalButton = await screen.findByRole('button', { name: 'Open in system browser' })
    await waitFor(() => expect((originalButton as HTMLButtonElement).disabled).toBe(false))
  })

  it('keeps an HTML launch pending after switching away and back', async () => {
    let resolvePost!: (value: { ok: boolean }) => void
    apiPostMock.mockImplementation(
      grantAwarePost(() => new Promise<{ ok: boolean }>((resolve) => { resolvePost = resolve })),
    )
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[HTML, A]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    fireEvent.click(await browserAction())

    fireEvent.click(screen.getByText('open-1'))
    await screen.findByRole('tab', { name: 'a.ts' })
    fireEvent.click(screen.getByText('open-0'))
    const button = await browserAction()

    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
    expect(apiPostMock.mock.calls.filter((call) => call[0] === '/open-path')).toHaveLength(1)
    resolvePost({ ok: true })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
  })

  it('reports a browser-open failure and allows retry', async () => {
    // Only the launch rejects; the grant mint still resolves.
    apiPostMock.mockImplementation(grantAwarePost(() => Promise.reject(new Error('file is missing'))))
    renderHarness([fileProvider()], HTML)
    fireEvent.click(screen.getByText('open-file'))
    const button = await browserAction()

    fireEvent.click(button)

    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Couldn't open in system browser: file is missing", undefined)
    })
    expect((button as HTMLButtonElement).disabled).toBe(false)
  })
})

// The modal body's height changes (tab switch, load landing, source toggle)
// tween via useAutoHeightTransition instead of jumping. The measure math is
// unit-tested in resource-modal-measure.test.ts; here the measure is mocked to
// controlled heights so the WIRING (capture + key-driven tween on the body) is
// what's under test. rAF is stubbed inert so the tween holds its start pin and
// the assertion does not race the frame that retargets it.
describe('ResourceModal height animation', () => {
  beforeEach(() => {
    stubResizeObserver()
    measureMock.mockReset()
    vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0)
  })

  afterEach(() => {
    clearResizeObserverStub()
    vi.restoreAllMocks()
  })

  function bodyEl() {
    return document.querySelector<HTMLElement>('.resource-modal-body')!
  }

  it('tweens the body height when the active tab changes', async () => {
    let target = 300
    measureMock.mockImplementation(() => target)
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[A, B]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    await screen.findByRole('tab', { name: 'a.ts' })
    // First measurement only establishes the baseline — no tween on open.
    expect(bodyEl().classList.contains('auto-height-animating')).toBe(false)

    target = 600
    fireEvent.click(screen.getByText('open-1'))
    // Key-driven tween from the 300 baseline toward 600: pins the start height.
    expect(bodyEl().style.height).toBe('300px')
    expect(bodyEl().classList.contains('auto-height-animating')).toBe(true)
  })

  it('captures the used height before a chip-click switch', async () => {
    let target = 300
    measureMock.mockImplementation(() => target)
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[A, B]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    await screen.findByRole('tab', { name: 'a.ts' })
    target = 600
    fireEvent.click(screen.getByText('open-1'))
    await screen.findByRole('tab', { name: 'b.ts' })

    // The used height mid-tween differs from the tracked target (600): capture
    // must pin what the box actually shows (550), not the stale target.
    vi.spyOn(bodyEl(), 'offsetHeight', 'get').mockReturnValue(550)
    target = 300
    fireEvent.click(screen.getByRole('tab', { name: 'a.ts' }))
    expect(bodyEl().style.height).toBe('550px')
    expect(bodyEl().classList.contains('auto-height-animating')).toBe(true)
  })

  it('does not pin the body when focusing the already-active tab', async () => {
    measureMock.mockImplementation(() => 300)
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[A, B]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    await screen.findByRole('tab', { name: 'a.ts' })
    // A no-op focus must not capture: store.focus early-returns and no key
    // change would ever release the pin.
    fireEvent.click(screen.getByRole('tab', { name: 'a.ts' }))
    expect(bodyEl().style.height).toBe('')
    expect(bodyEl().classList.contains('auto-height-animating')).toBe(false)
  })

  it('does not pin the body when closing a background tab', async () => {
    measureMock.mockImplementation(() => 300)
    render(
      <ResourcePaneProvider providers={[fileProvider()]}>
        <MultiHarness addresses={[A, B]} />
      </ResourcePaneProvider>,
    )
    fireEvent.click(screen.getByText('open-0'))
    await screen.findByRole('tab', { name: 'a.ts' })
    fireEvent.click(screen.getByText('open-1'))
    await screen.findByRole('tab', { name: 'b.ts' })
    // Closing the background chip leaves the active body (B) untouched.
    fireEvent.click(screen.getByRole('button', { name: 'Close a.ts' }))
    expect(bodyEl().style.height).toBe('')
    expect(bodyEl().classList.contains('auto-height-animating')).toBe(false)
  })
})

describe('upload tabs', () => {
  const UPLOAD_TXT = uploadResource({ id: 'u-9', name: 'notes.txt', size: 11 })
  const UPLOAD_IMG = uploadResource({ id: 'u-9', name: 'pic.png', size: 10 })
  const UPLOAD_PDF = uploadResource({ id: 'u-9', name: 'doc.pdf', size: 20 })
  const UPLOAD_BIN = uploadResource({ id: 'u-9', name: 'blob.zip', size: 30 })

  function uploadProvider(value: Record<string, unknown>): ResourceProvider {
    return {
      protocol: 'upload',
      async *open() {
        yield { ok: true, value }
      },
    }
  }

  it('renders text content through the shared preview tree with a download link', async () => {
    renderHarness(
      [
        uploadProvider({
          kind: 'text',
          name: 'notes.txt',
          size: 11,
          text: { available: true, encoding: 'utf-8', contents: 'uploaded body' },
        }),
      ],
      UPLOAD_TXT,
    )
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByRole('tab', { name: 'notes.txt' })).toBeTruthy()
    expect(await screen.findByText(/uploaded body/)).toBeTruthy()
    const download = screen.getByRole('link', { name: 'Download file' })
    expect(download.getAttribute('href')).toBe('/api/uploads/u-9/content?download=1')
  })

  it('routes the image kind to the direct content URL', async () => {
    renderHarness([uploadProvider({ kind: 'image', name: 'pic.png', size: 10 })], UPLOAD_IMG)
    fireEvent.click(screen.getByText('open-file'))
    // Queried from the DOM, not by role: MsgImage's Lightbox trigger puts
    // role="button" on the img, so it no longer answers an `img` role query.
    await waitFor(() => {
      const img = document.querySelector('img.msg-image')
      expect(img?.getAttribute('src')).toBe('/api/uploads/u-9/content')
      expect(img?.getAttribute('alt')).toBe('pic.png')
    })
  })

  it('routes the pdf kind to the ref-keyed viewer with the recorded size', async () => {
    renderHarness([uploadProvider({ kind: 'pdf', name: 'doc.pdf', size: 20 })], UPLOAD_PDF)
    fireEvent.click(screen.getByText('open-file'))
    const viewer = await screen.findByTestId('upload-pdf-viewer')
    expect(viewer.getAttribute('data-id')).toBe('u-9')
    expect(viewer.getAttribute('data-size')).toBe('20')
  })

  it('shows the no-preview notice for other kinds', async () => {
    renderHarness([uploadProvider({ kind: 'other', name: 'blob.zip', size: 30 })], UPLOAD_BIN)
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByText(/No preview available/)).toBeTruthy()
  })

  it('surfaces a provider failure for a vanished upload', async () => {
    renderHarness(
      [
        {
          protocol: 'upload',
          async *open() {
            yield { ok: false, failure: { code: 'upload/read-failed', message: 'HTTP 404' } }
          },
        },
      ],
      UPLOAD_TXT,
    )
    fireEvent.click(screen.getByText('open-file'))
    expect(await screen.findByText('HTTP 404')).toBeTruthy()
  })
})
