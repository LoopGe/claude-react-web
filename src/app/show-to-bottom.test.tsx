import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TRANSCRIPT_SNAP_BOTTOM_EVENT } from '../components/panel-transition'
import { AppShowToBottom } from './AppShowToBottom'

function makeScroller({ clientHeight = 200 }: { clientHeight?: number } = {}): HTMLElement {
  const scroller = document.createElement('div')
  scroller.className = 'chat-virtuoso-scroller'
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: clientHeight })
  return scroller
}

function makePanel(
  body: HTMLElement,
  id: string,
  options: { staticTranscript?: boolean; clientHeight?: number; seekActive?: boolean } = {},
): HTMLElement {
  const panel = document.createElement('div')
  panel.dataset.panelId = id
  const wrap = document.createElement('div')
  wrap.className = 'chat-messages-wrap'
  if (options.staticTranscript) wrap.dataset.staticTranscript = 'true'
  const scroller = makeScroller({ clientHeight: options.clientHeight })
  if (options.seekActive) scroller.dataset.crwSeekActive = ''
  wrap.append(scroller)
  panel.append(wrap)
  body.append(panel)
  return panel
}

function scrollerOf(panel: HTMLElement): HTMLElement {
  return panel.querySelector<HTMLElement>('.chat-virtuoso-scroller')!
}

function renderAt(body: HTMLDivElement, openIds: string[]) {
  return render(<AppShowToBottom bodyRef={{ current: body }} openIds={openIds} />)
}

function listen(panel: HTMLElement): ReturnType<typeof vi.fn> {
  const listener = vi.fn()
  scrollerOf(panel).addEventListener(TRANSCRIPT_SNAP_BOTTOM_EVENT, listener)
  return listener
}

describe('App show-to-bottom', () => {
  it('snaps only the panel entering the open view', () => {
    const body = document.createElement('div')
    document.body.append(body)
    const a = makePanel(body, 'a')
    const b = makePanel(body, 'b')
    const onA = listen(a)
    const onB = listen(b)

    const { rerender } = renderAt(body, ['a'])
    onA.mockClear()
    onB.mockClear()

    rerender(<AppShowToBottom bodyRef={{ current: body }} openIds={['b']} />)

    expect(onA).not.toHaveBeenCalled()
    expect(onB).toHaveBeenCalledTimes(1)
  })

  it('does not re-snap while the same panel stays open', () => {
    const body = document.createElement('div')
    document.body.append(body)
    const a = makePanel(body, 'a')
    const onA = listen(a)

    const { rerender } = renderAt(body, ['a'])
    onA.mockClear()

    rerender(<AppShowToBottom bodyRef={{ current: body }} openIds={['a']} />)

    expect(onA).not.toHaveBeenCalled()
  })

  it('ignores a collapsed scroller, a static transcript preview and an active seek', () => {
    const body = document.createElement('div')
    document.body.append(body)
    const hidden = makePanel(body, 'hidden', { clientHeight: 0 })
    const seek = makePanel(body, 'seek', { seekActive: true })
    const onHidden = listen(hidden)
    const onSeek = listen(seek)

    const { rerender } = renderAt(body, [])
    rerender(<AppShowToBottom bodyRef={{ current: body }} openIds={['hidden', 'seek']} />)

    expect(onHidden).not.toHaveBeenCalled()
    expect(onSeek).not.toHaveBeenCalled()
  })

  it('dispatches on the live transcript, not a static preview earlier in DOM order', () => {
    const body = document.createElement('div')
    document.body.append(body)
    const panel = makePanel(body, 's1')
    const liveScroller = scrollerOf(panel)
    const staticWrap = document.createElement('div')
    staticWrap.className = 'chat-messages-wrap'
    staticWrap.dataset.staticTranscript = 'true'
    const staticScroller = makeScroller()
    staticWrap.append(staticScroller)
    panel.prepend(staticWrap)
    const onLive = vi.fn()
    const onStatic = vi.fn()
    liveScroller.addEventListener(TRANSCRIPT_SNAP_BOTTOM_EVENT, onLive)
    staticScroller.addEventListener(TRANSCRIPT_SNAP_BOTTOM_EVENT, onStatic)

    const { rerender } = renderAt(body, [])
    rerender(<AppShowToBottom bodyRef={{ current: body }} openIds={['s1']} />)

    expect(onLive).toHaveBeenCalledTimes(1)
    expect(onStatic).not.toHaveBeenCalled()
  })

  it('never writes scroll geometry from App — the transcript owns the write', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/app/useAppShowToBottom.ts'), 'utf8')
    const app = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8')
    const start = app.indexOf('// A session entering the open view starts at the live bottom')
    const end = app.indexOf('const endPanelExit', start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const appShow = app.slice(start, end)

    expect(source).toContain('TRANSCRIPT_SNAP_BOTTOM_EVENT')
    expect(appShow).toContain('useAppShowToBottom({ bodyRef, openIds })')
    for (const text of [source, appShow]) {
      expect(text).not.toMatch(/\.\s*scrollTop\s*=/)
      expect(text).not.toMatch(/\.\s*scrollTo\s*\(/)
      expect(text).not.toMatch(/\.\s*scrollToIndex\s*\(/)
    }
  })
})