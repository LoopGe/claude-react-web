import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, waitFor } from '@testing-library/react'
import { AnimatePresence, PresenceContext } from 'motion/react'
import type { ReactNode } from 'react'
import { LiveWorkingBubble } from './WorkingBubble'
import { BottomCardMotion } from '../BottomCardMotion'
import { getSessionStore } from '../../session-store/selectors'
import { sessionStoreRegistry } from '../../session-store/registry'
import type { SdkMessage } from '../../types'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function streamEvent(event: Record<string, unknown>): SdkMessage {
  return { type: 'stream_event', parent_tool_use_id: null, event } as unknown as SdkMessage
}
function blockStart(content_block: Record<string, unknown>): SdkMessage {
  return streamEvent({ type: 'content_block_start', index: 0, content_block })
}
function textDelta(text: string): SdkMessage {
  return streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
}
function send(sid: string, message: SdkMessage) {
  getSessionStore(sid).dispatch({ type: 'MESSAGE', message })
}

/** Simulates AnimatePresence's per-child context: `isPresent: false` is the
 *  state of a child whose exit animation is playing. */
function Presence({ present, children }: { present: boolean; children: ReactNode }) {
  return (
    <PresenceContext.Provider value={{ id: 'p', initial: false, isPresent: present, custom: undefined, onExitComplete: undefined, register: () => () => {} } as never}>
      {children}
    </PresenceContext.Provider>
  )
}

const label = (c: HTMLElement) => c.querySelector('.working-bar-label')?.textContent ?? null

afterEach(async () => {
  vi.restoreAllMocks()
  await sessionStoreRegistry.clear()
})

describe('LiveWorkingBubble', () => {
  it('shows the store’s phase without a parent re-render and never paints a token-rate pill', async () => {
    const sid = 'lwb-live'
    const { container } = render(<LiveWorkingBubble sessionId={sid} active />)
    expect(label(container)).toBe('Working')
    act(() => { send(sid, blockStart({ type: 'text', text: '' })) })
    expect(label(container)).toBe('Writing...')
    act(() => {
      send(sid, textDelta('hello world'))
      send(sid, streamEvent({ type: 'message_delta', usage: { output_tokens: 50 } }))
    })
    expect(label(container)).toBe('Writing...')
    // Session throughput moved to the composer stats strip; the working bar
    // renders no rate readout even mid-stream.
    expect(container.querySelector('.working-thinking')).toBeNull()
    expect(container.textContent).not.toContain('tok/s')
  })

  it('dwellPhase holds a new phase for 300ms (the main panel); without it the raw phase shows (the side drawer)', async () => {
    const sid = 'lwb-dwell'
    const { container } = render(
      <>
        <div data-testid="dwell"><LiveWorkingBubble sessionId={sid} active dwellPhase /></div>
        <div data-testid="raw"><LiveWorkingBubble sessionId={sid} active /></div>
      </>,
    )
    const dwell = container.querySelector('[data-testid="dwell"]') as HTMLElement
    const raw = container.querySelector('[data-testid="raw"]') as HTMLElement
    act(() => { send(sid, blockStart({ type: 'thinking' })) })
    // null → phase commits immediately on both.
    expect(label(dwell)).toBe('Thinking')
    expect(label(raw)).toBe('Thinking')
    act(() => { send(sid, blockStart({ type: 'text', text: '' })) })
    // phase → phase: the dwelled label holds, the raw one switches.
    expect(label(dwell)).toBe('Thinking')
    expect(label(raw)).toBe('Writing...')
    await act(() => sleep(380))
    expect(label(dwell)).toBe('Writing...')
  })

  it('freezes phase / thinking tokens while its exit animation plays', () => {
    const sid = 'lwb-exit'
    const tree = (present: boolean) => (
      <Presence present={present}>
        <LiveWorkingBubble sessionId={sid} active dwellPhase showThinkingTokens />
      </Presence>
    )
    const { container, rerender } = render(tree(true))
    act(() => {
      send(sid, blockStart({ type: 'thinking' }))
      send(sid, { type: 'system', subtype: 'thinking_tokens', uuid: 'tt', estimated_tokens: 4200 } as unknown as SdkMessage)
    })
    expect(label(container)).toBe('Thinking')
    expect(container.querySelector('.working-thinking')).not.toBeNull()

    // The exit starts, then the turn-end sweep nulls the live turn. The
    // fading bubble must keep showing what it showed at the exit's start —
    // exactly what a retained element with frozen props did before.
    rerender(tree(false))
    act(() => { send(sid, { type: 'result', uuid: 'r-exit', subtype: 'success' } as unknown as SdkMessage) })
    expect(getSessionStore(sid).getSnapshot().activePhase).toBeNull()
    expect(getSessionStore(sid).getSnapshot().thinkingTokens).toBeNull()
    expect(label(container)).toBe('Thinking')
    expect(container.querySelector('.working-thinking')).not.toBeNull()

    // Re-entering (AnimatePresence brings the same child back) resumes live values.
    rerender(tree(true))
    expect(label(container)).toBe('Working')
    expect(container.querySelector('.working-thinking')).toBeNull()
  })

  it('stays frozen through a real AnimatePresence + BottomCardMotion exit (the tree Chat mounts)', async () => {
    const sid = 'lwb-exit-real'
    const tree = (mounted: boolean) => (
      <AnimatePresence initial={false}>
        {mounted && (
          <BottomCardMotion key="working-bubble" fixed>
            <LiveWorkingBubble sessionId={sid} active dwellPhase showThinkingTokens />
          </BottomCardMotion>
        )}
      </AnimatePresence>
    )
    const exiting = (c: HTMLElement) => c.querySelector('.bottom-card-motion-exiting') != null
    const { container, rerender } = render(tree(true))
    act(() => {
      send(sid, blockStart({ type: 'thinking' }))
      send(sid, { type: 'system', subtype: 'thinking_tokens', uuid: 'tt', estimated_tokens: 4200 } as unknown as SdkMessage)
    })
    expect(label(container)).toBe('Thinking')
    expect(exiting(container)).toBe(false)

    // Unmount: AnimatePresence starts the exit. Then the turn-end sweep nulls
    // the live turn while the bubble is still fading.
    rerender(tree(false))
    expect(exiting(container)).toBe(true)
    act(() => { send(sid, { type: 'result', uuid: 'r-exit-real', subtype: 'success' } as unknown as SdkMessage) })
    expect(getSessionStore(sid).getSnapshot().activePhase).toBeNull()
    expect(exiting(container)).toBe(true)
    expect(label(container)).toBe('Thinking')
    expect(container.querySelector('.working-thinking')?.textContent).toContain('~4.2k tok')

    // The exit runs to completion and AnimatePresence removes the bubble.
    await waitFor(() => expect(container.querySelector('.working-bar')).toBeNull())
  })

  it('marks the Thinking label for shimmer and shows the live thought heading', () => {
    const sid = 'lwb-heading'
    const { container } = render(<LiveWorkingBubble sessionId={sid} active />)
    act(() => {
      send(sid, blockStart({ type: 'thinking' }))
      send(sid, streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '# Investigate cache\nlook at the keys' } }))
      getSessionStore(sid).dispatch({ type: 'LIVE_TURN_FLUSH' })
    })
    expect(label(container)).toBe('Thinking')
    expect(container.querySelector('.working-bar')?.className).toContain('working-bar-thinking')
    expect(container.querySelector('.working-bar-heading')?.textContent).toBe('Investigate cache')

    act(() => { send(sid, blockStart({ type: 'text', text: '' })) })
    expect(label(container)).toBe('Writing...')
    expect(container.querySelector('.working-bar')?.className).not.toContain('working-bar-thinking')
    expect(container.querySelector('.working-bar-heading')).toBeNull()
  })

  it('shows the thinking-phase estimate only when showThinkingTokens is set', () => {
    const sid = 'lwb-thinking'
    const { container } = render(
      <>
        <div data-testid="main"><LiveWorkingBubble sessionId={sid} active showThinkingTokens /></div>
        <div data-testid="side"><LiveWorkingBubble sessionId={sid} active /></div>
      </>,
    )
    act(() => {
      send(sid, blockStart({ type: 'thinking' }))
      send(sid, { type: 'system', subtype: 'thinking_tokens', uuid: 'tt', estimated_tokens: 4200 } as unknown as SdkMessage)
    })
    const main = container.querySelector('[data-testid="main"]') as HTMLElement
    const side = container.querySelector('[data-testid="side"]') as HTMLElement
    expect(main.querySelector('.working-thinking')?.textContent).toContain('~4.2k tok')
    expect(side.querySelector('.working-thinking')).toBeNull()
  })
})