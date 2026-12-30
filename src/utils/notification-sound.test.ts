// @vitest-environment happy-dom
// (`src/utils/**` runs in node by default in vitest.config.ts — this file
// needs `window` for the AudioContext stub and event dispatch.)
//
// Verifies the synthesized notification chime: tone scheduling, the per-kind
// burst throttle, suspended-context handling, and the gesture unlock
// lifecycle. Uses a minimal fake AudioContext — happy-dom has no WebAudio.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

class FakeParam {
  events: Array<[string, ...unknown[]]> = []
  setValueAtTime(value: number, time: number) {
    this.events.push(['setValueAtTime', value, time])
  }
  exponentialRampToValueAtTime(value: number, time: number) {
    this.events.push(['exponentialRampToValueAtTime', value, time])
  }
}

class FakeNode {
  connected: unknown[] = []
  connect(node: unknown): unknown {
    this.connected.push(node)
    return node
  }
}

class FakeOscillator extends FakeNode {
  type = ''
  frequency = new FakeParam()
  startedAt: number | null = null
  stoppedAt: number | null = null
  start(at: number) {
    this.startedAt = at
  }
  stop(at: number) {
    this.stoppedAt = at
  }
}

class FakeGain extends FakeNode {
  gain = new FakeParam()
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = []
  static initialState: 'running' | 'suspended' = 'running'
  state: 'running' | 'suspended'
  currentTime = 10
  destination = { name: 'destination' }
  oscillators: FakeOscillator[] = []
  gains: FakeGain[] = []
  resume = vi.fn(async () => {
    this.state = 'running'
  })
  constructor() {
    this.state = FakeAudioContext.initialState
    FakeAudioContext.instances.push(this)
  }
  createOscillator() {
    const osc = new FakeOscillator()
    this.oscillators.push(osc)
    return osc
  }
  createGain() {
    const gain = new FakeGain()
    this.gains.push(gain)
    return gain
  }
}

function installFakeAudioContext(): void {
  Object.defineProperty(window, 'AudioContext', {
    value: FakeAudioContext,
    configurable: true,
    writable: true,
  })
}

async function loadModule() {
  vi.resetModules()
  return import('./notification-sound')
}

describe('notification-sound', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    FakeAudioContext.instances = []
    FakeAudioContext.initialState = 'running'
  })

  afterEach(() => {
    vi.useRealTimers()
    // Remove the fake so unrelated tests see the real (absent) API.
    delete (window as unknown as { AudioContext?: unknown }).AudioContext
  })

  it('no-ops when AudioContext is unavailable', async () => {
    const mod = await loadModule()
    expect(mod.playNotificationSound('turn-complete')).toBe(false)
    const cleanup = mod.installNotificationAudioUnlock()
    cleanup() // no-op, must not throw
  })

  it('schedules a rising two-note chime for turn-complete', async () => {
    installFakeAudioContext()
    const mod = await loadModule()
    expect(mod.playNotificationSound('turn-complete')).toBe(true)
    expect(FakeAudioContext.instances).toHaveLength(1)
    const ctx = FakeAudioContext.instances[0]
    expect(ctx.oscillators).toHaveLength(2)
    expect(ctx.oscillators.map((o) => o.frequency.events[0][1])).toEqual([659.25, 880])
    expect(ctx.oscillators.every((o) => o.type === 'sine')).toBe(true)
    for (const osc of ctx.oscillators) {
      expect(osc.startedAt).not.toBeNull()
      expect(osc.stoppedAt).not.toBeNull()
    }
    for (const gain of ctx.gains) {
      const kinds = gain.gain.events.map((e) => e[0])
      expect(kinds).toEqual([
        'setValueAtTime',
        'exponentialRampToValueAtTime',
        'exponentialRampToValueAtTime',
      ])
      expect(gain.connected).toEqual([ctx.destination])
      expect(gain.gain.events[2][1]).toBeCloseTo(0.0001)
    }
  })

  it('schedules the attention double ping', async () => {
    installFakeAudioContext()
    const mod = await loadModule()
    expect(mod.playNotificationSound('attention')).toBe(true)
    const ctx = FakeAudioContext.instances[0]
    expect(ctx.oscillators).toHaveLength(2)
    expect(ctx.oscillators.map((o) => o.frequency.events[0][1])).toEqual([880, 880])
  })

  it('throttles bursts per kind so an attention chime is not swallowed by a completion', async () => {
    installFakeAudioContext()
    const mod = await loadModule()
    expect(mod.playNotificationSound('turn-complete')).toBe(true)
    expect(mod.playNotificationSound('turn-complete')).toBe(false)
    // A different kind is on its own clock.
    expect(mod.playNotificationSound('attention')).toBe(true)
    expect(mod.playNotificationSound('attention')).toBe(false)
    expect(FakeAudioContext.instances[0].oscillators).toHaveLength(4)
    vi.advanceTimersByTime(349)
    expect(mod.playNotificationSound('turn-complete')).toBe(false)
    vi.advanceTimersByTime(1)
    expect(mod.playNotificationSound('turn-complete')).toBe(true)
    expect(FakeAudioContext.instances[0].oscillators).toHaveLength(6)
  })

  it('drops the chime when the context is still suspended and tries to resume', async () => {
    installFakeAudioContext()
    FakeAudioContext.initialState = 'suspended'
    const mod = await loadModule()
    expect(mod.playNotificationSound('turn-complete')).toBe(false)
    const ctx = FakeAudioContext.instances[0]
    expect(ctx.resume).toHaveBeenCalledTimes(1)
    // Nothing is queued against the frozen clock (would fire stale later).
    expect(ctx.oscillators).toHaveLength(0)
  })

  it('unlocks the context on pointerdown/keydown and cleans up its listeners', async () => {
    installFakeAudioContext()
    FakeAudioContext.initialState = 'suspended'
    const mod = await loadModule()

    const cleanup = mod.installNotificationAudioUnlock()
    window.dispatchEvent(new Event('pointerdown'))
    expect(FakeAudioContext.instances).toHaveLength(1)
    const ctx = FakeAudioContext.instances[0]
    expect(ctx.resume).toHaveBeenCalledTimes(1)

    cleanup()
    // No longer listening: a further gesture must not touch the context.
    ctx.resume.mockClear()
    ctx.state = 'suspended'
    window.dispatchEvent(new Event('keydown'))
    expect(ctx.resume).not.toHaveBeenCalled()
  })
})
