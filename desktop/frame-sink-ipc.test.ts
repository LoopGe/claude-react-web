import { describe, expect, it, vi } from 'vitest'
import { PortFrameSink } from './frame-sink-ipc.js'
import type { MessagePortMain } from 'electron'

function port() {
  return {
    sent: [] as unknown[],
    postMessage(data: unknown) { this.sent.push(data) },
    close: vi.fn(),
  }
}

describe('PortFrameSink queue ceiling', () => {
  it('delivers the observed 18M incident frame', () => {
    const p = port()
    const fatal = vi.fn()
    const sink = new PortFrameSink(p as unknown as MessagePortMain, fatal)
    const frame = 'x'.repeat(18_241_480)
    sink.sendRaw(frame, 'tasks-snapshot')
    expect(fatal).not.toHaveBeenCalled()
  })

  it('reports fatal only above 64M', () => {
    const p = port()
    const fatal = vi.fn()
    const sink = new PortFrameSink(p as unknown as MessagePortMain, fatal)
    sink.sendRaw('x'.repeat(64_000_001), 'message')
    expect(fatal).toHaveBeenCalledWith('overflow')
  })
})

describe('PortFrameSink.sendBinary', () => {
  it('posts an exact full-buffer view as its own ArrayBuffer and returns true', () => {
    const p = port()
    const sink = new PortFrameSink(p as unknown as MessagePortMain)
    const frame = new Uint8Array([1, 2, 3, 4])
    expect(sink.sendBinary(frame)).toBe(true)
    expect(p.sent).toHaveLength(1)
    expect(p.sent[0]).toBeInstanceOf(ArrayBuffer)
    expect(p.sent[0]).toBe(frame.buffer)
    expect(Array.from(new Uint8Array(p.sent[0] as ArrayBuffer))).toEqual([1, 2, 3, 4])
  })

  it('copies a subarray view into a clean ArrayBuffer containing only those bytes', () => {
    const p = port()
    const sink = new PortFrameSink(p as unknown as MessagePortMain)
    const backing = new Uint8Array([9, 1, 2, 3, 9])
    const view = backing.subarray(1, 4)
    expect(sink.sendBinary(view)).toBe(true)
    const posted = p.sent[0] as ArrayBuffer
    expect(posted).toBeInstanceOf(ArrayBuffer)
    expect(posted).not.toBe(backing.buffer)
    expect(posted.byteLength).toBe(3)
    expect(Array.from(new Uint8Array(posted))).toEqual([1, 2, 3])
  })

  it('does not touch the string queue or the overflow signal', () => {
    const p = port()
    const fatal = vi.fn()
    const sink = new PortFrameSink(p as unknown as MessagePortMain, fatal)
    expect(sink.sendBinary(new Uint8Array(1024))).toBe(true)
    expect(fatal).not.toHaveBeenCalled()
    expect(typeof p.sent[0]).not.toBe('string')
  })

  it('returns false when stopped and swallows postMessage failures', () => {
    const p = port()
    const sink = new PortFrameSink(p as unknown as MessagePortMain)
    sink.close()
    expect(sink.sendBinary(new Uint8Array([1]))).toBe(false)
    expect(p.sent).toHaveLength(0)

    const p2 = port()
    p2.postMessage = () => { throw new Error('renderer gone') }
    const sink2 = new PortFrameSink(p2 as unknown as MessagePortMain)
    expect(sink2.sendBinary(new Uint8Array([1]))).toBe(false)
  })
})
