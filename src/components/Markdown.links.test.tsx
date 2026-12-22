import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createEvent, fireEvent, render } from '@testing-library/react'
import { parseBrowserResource } from '../../shared/resource-address'
import { ResourceLinkProvider } from '../resources/ResourceLinkContext'
import { SidePanelDockContext } from '../side-panel/dock-context'
import { Markdown } from './Markdown'

// The transcript's link context resolves through useOptionalOpenResource;
// stub the opener so an intercepted click is observable without the App store.
const mockOpenResource = vi.hoisted(() => vi.fn())
vi.mock('../resources/context', () => ({ useOptionalOpenResource: () => mockOpenResource }))

const GERRIT = 'https://gerrit.example/c/miphone/connectivity-nj/ai-utils/+/11629897'

function renderLink(
  text: string,
  {
    withContext = true,
    docked = true,
    browserLinks = true,
    baseDir = '/repo',
  }: { withContext?: boolean; docked?: boolean; browserLinks?: boolean; baseDir?: string | null } = {},
) {
  const view = <Markdown text={text} />
  return render(
    withContext ? (
      <SidePanelDockContext.Provider value={docked}>
        <ResourceLinkProvider
          sessionId="s1"
          baseDir={baseDir}
          openExternalLinksInBrowser={browserLinks}
        >
          {view}
        </ResourceLinkProvider>
      </SidePanelDockContext.Provider>
    ) : (
      view
    ),
  )
}

/** Dispatch an event and report whether the APP prevented the default. A
 *  bubble-phase document guard records that decision and then cancels the
 *  DOM default itself so happy-dom never follows a non-intercepted link. */
function eventPreventedByApp(anchor: Element, event: Event): boolean {
  let prevented = false
  const stopDefault = (e: Event) => {
    prevented = e.defaultPrevented
    e.preventDefault()
  }
  document.addEventListener(event.type, stopDefault, { once: true })
  fireEvent(anchor, event)
  document.removeEventListener(event.type, stopDefault)
  return prevented
}

function clickPreventedByApp(anchor: Element, init?: MouseEventInit): boolean {
  return eventPreventedByApp(anchor, createEvent.click(anchor, init))
}

beforeEach(() => {
  mockOpenResource.mockReset()
})

describe('Markdown external links', () => {
  it('opens an http(s) link in a new side-panel browser tab on a plain click', () => {
    const { container } = renderLink(`[Gerrit](${GERRIT})`)
    const anchor = container.querySelector('a')!
    // Keep _blank so modifier/middle clicks fall back to the browser default.
    expect(anchor.getAttribute('target')).toBe('_blank')
    expect(anchor.getAttribute('href')).toBe(GERRIT)

    expect(clickPreventedByApp(anchor)).toBe(true)
    expect(mockOpenResource).toHaveBeenCalledTimes(1)
    const [sessionId, address, options] = mockOpenResource.mock.calls[0]!
    expect(sessionId).toBe('s1')
    expect(parseBrowserResource(address)).toEqual({ sessionId: 's1', uid: expect.any(String) })
    expect(options).toEqual({ params: { url: GERRIT } })
  })

  it.each([
    ['ctrl', { ctrlKey: true }],
    ['meta', { metaKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
  ])('%s-click keeps the default _blank path (system browser)', (_name, init) => {
    const { container } = renderLink(`[Gerrit](${GERRIT})`)
    const anchor = container.querySelector('a')!

    expect(clickPreventedByApp(anchor, init)).toBe(false)
    expect(mockOpenResource).not.toHaveBeenCalled()
  })

  it('leaves middle-click to the anchor default (new tab / system browser)', () => {
    const { container } = renderLink(`[Gerrit](${GERRIT})`)
    const anchor = container.querySelector('a')!
    const event = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })

    expect(eventPreventedByApp(anchor, event)).toBe(false)
    expect(mockOpenResource).not.toHaveBeenCalled()
  })

  it('keeps target=_blank when no resource link context is in scope', () => {
    const { container } = renderLink(`[Gerrit](${GERRIT})`, { withContext: false })
    const anchor = container.querySelector('a')!
    expect(anchor.getAttribute('target')).toBe('_blank')

    expect(clickPreventedByApp(anchor)).toBe(false)
    expect(mockOpenResource).not.toHaveBeenCalled()
  })

  it('keeps target=_blank when the side panel is not docked (narrow viewport)', () => {
    const { container } = renderLink(`[Gerrit](${GERRIT})`, { docked: false })
    const anchor = container.querySelector('a')!
    expect(anchor.getAttribute('target')).toBe('_blank')

    expect(clickPreventedByApp(anchor)).toBe(false)
    expect(mockOpenResource).not.toHaveBeenCalled()
  })

  it('keeps target=_blank in markdown previews that did not opt in (file preview)', () => {
    const { container } = renderLink(`[Gerrit](${GERRIT})`, { browserLinks: false })
    const anchor = container.querySelector('a')!
    expect(anchor.getAttribute('target')).toBe('_blank')

    expect(clickPreventedByApp(anchor)).toBe(false)
    expect(mockOpenResource).not.toHaveBeenCalled()
  })

  it('opens the browser tab even when the session has no cwd', () => {
    const { container } = renderLink(`[Gerrit](${GERRIT})`, { baseDir: null })
    const anchor = container.querySelector('a')!

    expect(clickPreventedByApp(anchor)).toBe(true)
    expect(mockOpenResource).toHaveBeenCalledTimes(1)
    expect(parseBrowserResource(mockOpenResource.mock.calls[0]![1])).toEqual({
      sessionId: 's1',
      uid: expect.any(String),
    })
  })

  it('leaves credential-bearing and non-http links to the anchor default', () => {
    for (const text of [
      '[creds](https://user:pass@example.com/path)',
      '[mail](mailto:a@example.com)',
    ]) {
      const { container } = renderLink(text)
      const anchor = container.querySelector('a')!
      expect(anchor.getAttribute('target')).toBe('_blank')

      expect(clickPreventedByApp(anchor)).toBe(false)
      expect(mockOpenResource).not.toHaveBeenCalled()
    }
  })

  it('still opens workspace file links as file resources', () => {
    const { container } = renderLink('[a.ts](src/a.ts#L10)')
    const anchor = container.querySelector('a')!
    expect(anchor.getAttribute('target')).toBeNull()

    expect(clickPreventedByApp(anchor)).toBe(true)
    expect(mockOpenResource).toHaveBeenCalledTimes(1)
    const [, address, options] = mockOpenResource.mock.calls[0]!
    expect(address).toBe('crw-resource://file/s1//repo/src/a.ts')
    expect(options).toEqual({ params: { line: 10, endLine: undefined } })
  })
})
