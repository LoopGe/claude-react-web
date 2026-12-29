import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { ToastProvider } from '../components/ToastProvider'
import { WsHubProvider } from '../hooks/useWsHub'
import { setTransport } from '../transport'
import {
  encodePluginPanelMediaFrame,
  type PluginPanelMediaHeader,
} from '../../shared/app-plugins/media.js'
import { usePluginPanelServices } from './usePluginPanelServices'

// ── Fake WebSocket (same seam as src/hooks/useWsHub.test.tsx) ──────────

type FakeListener = (ev: { data?: string | ArrayBuffer }) => void

class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING
  binaryType = 'blob'
  sent: string[] = []
  private listeners = new Map<string, Set<FakeListener>>()

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type: string, fn: FakeListener) {
    let set = this.listeners.get(type)
    if (!set) { set = new Set(); this.listeners.set(type, set) }
    set.add(fn)
  }
  removeEventListener(type: string, fn: FakeListener) {
    this.listeners.get(type)?.delete(fn)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    if (this.readyState === FakeWebSocket.CLOSED) return
    this.readyState = FakeWebSocket.CLOSED
    queueMicrotask(() => this.emit('close', {}))
  }
  fireOpen() {
    this.readyState = FakeWebSocket.OPEN
    this.emit('open', {})
  }
  fireBinary(data: ArrayBuffer) {
    this.emit('message', { data })
  }
  fireJson(frame: unknown) {
    this.emit('message', { data: JSON.stringify(frame) })
  }
  framesOfKind(kind: string): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>).filter((f) => f.kind === kind)
  }
  private emit(type: string, ev: { data?: string | ArrayBuffer }) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
  }
}

const WS_URL = 'ws://test.local/api/ws'
const sock = (): FakeWebSocket => FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!

function wrapper({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <WsHubProvider url={WS_URL}>{children}</WsHubProvider>
    </ToastProvider>
  )
}

function envelope(
  overrides: Partial<PluginPanelMediaHeader> = {},
  bytes = new Uint8Array([10, 20, 30]),
): ArrayBuffer {
  const header: PluginPanelMediaHeader = {
    pluginId: 'com.acme.demo',
    panelId: 'viewer',
    sessionId: 's1',
    streamId: 'main',
    seq: 1,
    mimeType: 'image/jpeg',
    width: 640,
    height: 360,
    capturedAt: 1111,
    byteLength: bytes.byteLength,
    ...overrides,
  }
  const env = encodePluginPanelMediaFrame(header, bytes)
  return env.buffer.slice(env.byteOffset, env.byteOffset + env.byteLength) as ArrayBuffer
}

let realWebSocket: typeof globalThis.WebSocket

beforeEach(() => {
  FakeWebSocket.instances = []
  realWebSocket = globalThis.WebSocket
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket
  setTransport(null)
})

afterEach(() => {
  ;(globalThis as { WebSocket: unknown }).WebSocket = realWebSocket
  setTransport(null)
})

describe('usePluginPanelServices.watchPanelMedia', () => {
  it('is absent when no WS hub is mounted (old/offline host fallback)', () => {
    const { result } = renderHook(() => usePluginPanelServices('s1'), {
      wrapper: ({ children }: { children: ReactNode }) => <ToastProvider>{children}</ToastProvider>,
    })
    expect(result.current.watchPanelMedia).toBeUndefined()
    expect(typeof result.current.notify).toBe('function')
  })

  it('decodes matching binary envelopes, ignores other plugin/panel/session/malformed frames, and cleans up', () => {
    const { result } = renderHook(() => usePluginPanelServices('s1'), { wrapper })
    act(() => { sock().fireOpen() })

    const listener = vi.fn()
    let off: () => void = () => {}
    act(() => {
      off = result.current.watchPanelMedia!('com.acme.demo', 'viewer', listener)
    })
    expect(sock().framesOfKind('app-plugin-media-subscribe')).toEqual([
      { kind: 'app-plugin-media-subscribe', pluginId: 'com.acme.demo', panelId: 'viewer', sessionId: 's1' },
    ])

    act(() => {
      sock().fireBinary(envelope({}, new Uint8Array([1, 2, 3, 4])))
    })
    expect(listener).toHaveBeenCalledTimes(1)
    const update = listener.mock.calls[0]![0] as {
      streamId: string
      seq: number
      mimeType: string
      width: number
      height: number
      capturedAt: number
      bytes: Uint8Array
    }
    expect(update).toMatchObject({
      streamId: 'main',
      seq: 1,
      mimeType: 'image/jpeg',
      width: 640,
      height: 360,
      capturedAt: 1111,
    })
    expect(update.bytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(update.bytes)).toEqual([1, 2, 3, 4])

    // Another plugin / panel / session, plus malformed binary: all ignored.
    act(() => {
      sock().fireBinary(envelope({ pluginId: 'com.other.plugin' }))
      sock().fireBinary(envelope({ panelId: 'other-panel' }))
      sock().fireBinary(envelope({ sessionId: 's2' }))
      sock().fireBinary(new ArrayBuffer(3))
    })
    expect(listener).toHaveBeenCalledTimes(1)

    // Cleanup unsubscribes on the wire and stops local delivery.
    act(() => { off() })
    expect(sock().framesOfKind('app-plugin-media-unsubscribe')).toEqual([
      { kind: 'app-plugin-media-unsubscribe', pluginId: 'com.acme.demo', panelId: 'viewer', sessionId: 's1' },
    ])
    act(() => { sock().fireBinary(envelope({ seq: 2 })) })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('shares one wire subscription between two watchers on the same panel/session', () => {
    const { result } = renderHook(() => usePluginPanelServices('s1'), { wrapper })
    act(() => { sock().fireOpen() })

    const a = vi.fn()
    const b = vi.fn()
    let offA: () => void = () => {}
    let offB: () => void = () => {}
    act(() => {
      offA = result.current.watchPanelMedia!('com.acme.demo', 'viewer', a)
      offB = result.current.watchPanelMedia!('com.acme.demo', 'viewer', b)
    })
    expect(sock().framesOfKind('app-plugin-media-subscribe')).toHaveLength(1)

    act(() => { sock().fireBinary(envelope()) })
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)

    act(() => { offA() })
    expect(sock().framesOfKind('app-plugin-media-unsubscribe')).toHaveLength(0)
    act(() => { sock().fireBinary(envelope({ seq: 3 })) })
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(2)

    act(() => { offB() })
    expect(sock().framesOfKind('app-plugin-media-unsubscribe')).toHaveLength(1)
  })
})

describe('usePluginPanelServices.watchRpcEvent', () => {
  it('delivers matching RPC contract events, filters others, and cleans up', () => {
    const { result } = renderHook(() => usePluginPanelServices('s1'), { wrapper })
    act(() => {
      sock().fireOpen()
    })
    const listener = vi.fn()
    let off: () => void = () => {}
    act(() => {
      off = result.current.watchRpcEvent!('com.acme.demo', 'quota', listener)
    })
    act(() => {
      sock().fireJson({
        kind: 'app-plugin-rpc-event',
        pluginId: 'com.acme.demo',
        rpcId: 'quota',
        event: 'changed',
        sessionId: 's1',
        data: { percent: 10 },
      })
      sock().fireJson({
        kind: 'app-plugin-rpc-event',
        pluginId: 'com.other.plugin',
        rpcId: 'quota',
        event: 'changed',
        data: { percent: 20 },
      })
      sock().fireJson({
        kind: 'app-plugin-rpc-event',
        pluginId: 'com.acme.demo',
        rpcId: 'other',
        event: 'changed',
        data: { percent: 30 },
      })
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith({
      rpcId: 'quota',
      event: 'changed',
      sessionId: 's1',
      data: { percent: 10 },
    })
    act(() => {
      off()
      sock().fireJson({
        kind: 'app-plugin-rpc-event',
        pluginId: 'com.acme.demo',
        rpcId: 'quota',
        event: 'changed',
        data: { percent: 40 },
      })
    })
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
