import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ComputerUseService,
  STREAM_IDLE_STOP_MS,
  STREAM_MAX_TTL_MS,
  type HelperClient,
} from '../src/computer-use-service.js'
import {
  CuaHelperError,
  type CuaHelperCallOptions,
  type CuaHelperHelloResult,
} from '../src/helper-client.js'
import { createComputerUseRpc } from '../src/rpc.js'
import type { PanelMediaFrame, PanelStreamState } from '../src/rpc-types.js'

interface RecordedCall {
  method: string
  params: Record<string, unknown>
  options?: CuaHelperCallOptions
}

class FakeHelper implements HelperClient {
  info: CuaHelperHelloResult | null
  running = true
  disposed = false
  calls: RecordedCall[] = []
  responses: Record<string, (params: Record<string, unknown>) => unknown> = {}

  constructor(info: CuaHelperHelloResult) {
    this.info = info
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options?: CuaHelperCallOptions,
  ): Promise<T> {
    this.calls.push({ method, params, options })
    const handler = this.responses[method]
    if (!handler) throw new CuaHelperError('UNKNOWN_METHOD', `unexpected method ${method}`)
    return (await handler(params)) as T
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.running = false
  }

  last(method: string): RecordedCall {
    const matches = this.calls.filter((call) => call.method === method)
    if (matches.length === 0) throw new Error(`no recorded ${method}`)
    return matches[matches.length - 1] as RecordedCall
  }

  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length
  }
}

const monitorA = {
  id: 'MON-A',
  deviceName: '\\\\.\\DISPLAY1',
  bounds: { x: 0, y: 0, width: 2560, height: 1440 },
  dpi: 144,
  scale: 1.5,
  primary: true,
}
const monitorB = {
  id: 'MON-B',
  deviceName: '\\\\.\\DISPLAY2',
  bounds: { x: 2560, y: 0, width: 1920, height: 1080 },
  dpi: 96,
  scale: 1,
  primary: false,
}
const DISPLAYS = [monitorA, monitorB]
const FRAME_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
const FRAME_B64 = Buffer.from(FRAME_BYTES).toString('base64')

function helloInfo(options: { pid?: number; stream?: boolean | 'unsupported' } = {}): CuaHelperHelloResult {
  const streamCapability = options.stream === false
    ? undefined
    : options.stream === 'unsupported'
      ? { supported: false, maxFps: 0, maxSide: 0, maxFrameBytes: 0, formats: [], targets: [] }
      : {
          supported: true,
          maxFps: 8,
          maxSide: 480,
          maxFrameBytes: 131072,
          formats: ['image/jpeg'],
          targets: ['desktop', 'monitor'],
        }
  return {
    protocol: 1,
    name: 'crw-cua-helper',
    helperVersion: '0.5.0',
    pid: options.pid ?? 100,
    arch: 'x64',
    osBuild: 19045,
    capabilities: {
      interactiveDesktop: true,
      uia: true,
      capture: 'wgc',
      input: 'sendInput',
      ...(streamCapability ? { stream: streamCapability } : {}),
    },
    environment: {
      monitors: 2,
      primaryDpi: 96,
      mixedDpi: true,
      monitorScales: [1, 1.5],
      displays: DISPLAYS,
    },
    limits: {
      maxRequestBytes: 1024 * 1024,
      maxResponseBytes: 16 * 1024 * 1024,
      maxScreenshotBytes: 4_718_592,
      maxImageSide: 2000,
    },
  }
}

interface Harness {
  service: ComputerUseService
  helper: FakeHelper
  clock: { now: number }
  frames: PanelMediaFrame[]
  states: PanelStreamState[]
  tick(ms: number): Promise<void>
}

const harnesses: Harness[] = []

function setup(options: {
  helper?: FakeHelper
  publishPanelMedia?: ((sessionId: string, frame: PanelMediaFrame) => boolean) | null
  publishPanelState?: (sessionId: string, state: PanelStreamState) => void
} = {}): Harness {
  const helper = options.helper ?? new FakeHelper(helloInfo())
  const clock = { now: 1_000_000 }
  const frames: PanelMediaFrame[] = []
  const states: PanelStreamState[] = []
  let streamCounter = 0

  if (!helper.responses.streamStart) {
    helper.responses.streamStart = (params) => {
      streamCounter += 1
      const target = params.target === 'monitor' ? 'monitor' : 'desktop'
      return {
        streamId: `s${streamCounter}`,
        target,
        ...(typeof params.monitorId === 'string' ? { monitorId: params.monitorId } : {}),
        fps: params.fps,
        maxSide: params.maxSide,
        maxFrameBytes: params.maxFrameBytes,
        width: target === 'monitor' ? 1920 : 2560,
        height: target === 'monitor' ? 1080 : 1440,
        sources: [{ monitorId: 'MON-A', bounds: monitorA.bounds, dpi: 144, scale: 1.5 }],
      }
    }
  }
  if (!helper.responses.streamFrame) {
    helper.responses.streamFrame = (params) => {
      const streamId = String(params.streamId)
      const seq = typeof params.sinceSeq === 'number' ? params.sinceSeq + 1 : 1
      return {
        streamId,
        active: true,
        state: 'active',
        seq,
        width: 480,
        height: 270,
        mimeType: 'image/jpeg',
        capturedAt: 1000 + seq,
        data: FRAME_B64,
      }
    }
  }
  if (!helper.responses.streamStop) {
    helper.responses.streamStop = () => ({ stopped: true })
  }

  const sink = options.publishPanelMedia === undefined
    ? (_sessionId: string, frame: PanelMediaFrame): boolean => {
        frames.push(frame)
        return true
      }
    : options.publishPanelMedia
  const service = new ComputerUseService({
    helperPath: 'C:/plugin/CuaHelper.exe',
    platform: 'win32',
    exists: () => true,
    isDirectory: () => true,
    now: () => clock.now,
    publishPanelState: options.publishPanelState ?? ((_sessionId, state) => {
      states.push(state)
    }),
    ...(sink ? { publishPanelMedia: sink } : {}),
    createClient: () => helper,
  })

  const tick = async (ms: number): Promise<void> => {
    clock.now += ms
    await vi.advanceTimersByTimeAsync(ms)
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }

  const harness: Harness = { service, helper, clock, frames, states, tick }
  harnesses.push(harness)
  return harness
}

describe('Computer Use screen stream', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) {
      await harness.service.dispose().catch(() => undefined)
    }
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('validates start arguments before calling the helper', async () => {
    const h = setup()
    const invalid: Array<Record<string, unknown>> = [
      { target: 'window' },
      { target: 'monitor' },
      { target: 'monitor', monitorId: '' },
      { target: 'monitor', monitorId: '   ' },
      { fps: 0 },
      { fps: 9 },
      { fps: 2.5 },
      { fps: '4' },
    ]
    for (const args of invalid) {
      await expect(h.service.startStream('sess-1', args)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    }
    expect(h.helper.count('streamStart')).toBe(0)
    expect(h.service.status('sess-1').stream).toBeNull()
  })

  it('requires a panel media sink and helper stream support', async () => {
    const noSink = setup({ publishPanelMedia: null })
    await expect(noSink.service.startStream('sess-1')).rejects.toMatchObject({
      code: 'STREAM_UNAVAILABLE',
      message: 'This host does not support live panel streams.',
    })
    expect(noSink.helper.count('streamStart')).toBe(0)

    for (const stream of [false, 'unsupported'] as const) {
      const h = setup({ helper: new FakeHelper(helloInfo({ stream })) })
      await expect(h.service.startStream('sess-1')).rejects.toMatchObject({
        code: 'STREAM_UNSUPPORTED',
        message: 'Live screen streaming is not supported on this host.',
      })
      expect(h.helper.count('streamStart')).toBe(0)
    }

    const missing = new ComputerUseService({
      helperPath: 'C:/missing/CuaHelper.exe',
      platform: 'win32',
      exists: () => false,
      publishPanelMedia: () => true,
    })
    await expect(missing.startStream('sess-1')).rejects.toMatchObject({ code: 'STREAM_UNSUPPORTED' })
  })

  it('records helper start failures on the preview capability and rethrows', async () => {
    const h = setup()
    h.helper.responses.streamStart = () => {
      throw new CuaHelperError('STREAM_LIMIT', 'Too many concurrent streams')
    }
    await expect(h.service.startStream('sess-1')).rejects.toMatchObject({
      code: 'STREAM_LIMIT',
      message: 'Too many concurrent streams',
    })
    const status = h.service.status('sess-1')
    expect(status.stream).toBeNull()
    expect(status.diagnostics?.find((item) => item.id === 'preview')?.lastError).toMatchObject({
      code: 'STREAM_LIMIT',
      message: 'Too many concurrent streams',
    })
    await h.tick(150)
    expect(h.states.some((state) => state.status.diagnostics?.find((item) => item.id === 'preview')?.lastError?.code === 'STREAM_LIMIT')).toBe(true)
  })

  it('starts a stream, publishes decoded frames, and avoids per-frame panel state', async () => {
    const h = setup()
    const view = await h.service.startStream('sess-1', { target: 'monitor', monitorId: 'MON-B', fps: 8 })
    expect(view).toMatchObject({
      active: true,
      state: 'active',
      target: 'monitor',
      monitorId: 'MON-B',
      fps: 8,
      width: 1920,
      height: 1080,
      seq: 0,
      startedAt: 1_000_000,
      expiresAt: 1_000_000 + STREAM_MAX_TTL_MS,
      lastError: null,
    })
    const startCall = h.helper.last('streamStart')
    expect(startCall.params).toEqual({
      target: 'monitor',
      monitorId: 'MON-B',
      fps: 8,
      maxSide: 480,
      quality: 60,
      maxFrameBytes: 131072,
    })
    expect(startCall.options).toBeUndefined()

    await h.tick(0)
    expect(h.frames).toHaveLength(1)
    const frame = h.frames[0] as PanelMediaFrame
    expect(frame.streamId).toBe('s1')
    expect(frame.seq).toBe(1)
    expect(frame.mimeType).toBe('image/jpeg')
    expect(frame.width).toBe(480)
    expect(frame.height).toBe(270)
    expect(frame.capturedAt).toBe(1001)
    expect(frame.bytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(frame.bytes)).toEqual(Array.from(FRAME_BYTES))

    const status = h.service.status('sess-1')
    expect(status.stream).toMatchObject({ active: true, seq: 1, width: 480, height: 270 })
    expect(status.helper?.stream).toEqual(helloInfo().capabilities.stream)
    expect(status.display?.displays).toEqual(DISPLAYS)
    expect(status.diagnostics?.find((item) => item.id === 'preview')?.detail).toBe(
      'Thumbnails + live screen stream (WGC, up to 8 fps)',
    )

    // fps 8 → 125 ms pulls; the 150 ms panel-state debounce fires once while
    // more frames are delivered without scheduling further panel states.
    await h.tick(150)
    expect(h.frames).toHaveLength(2)
    expect(h.states).toHaveLength(1)
    expect(h.states[0]?.status.stream).toMatchObject({ active: true, seq: 2 })
    await h.tick(150)
    expect(h.frames).toHaveLength(3)
    expect(h.states).toHaveLength(1)

    const statusJson = JSON.stringify(h.service.status('sess-1'))
    expect(statusJson).not.toContain(FRAME_B64)
    expect(statusJson).not.toContain('bytes')
    const statesJson = JSON.stringify(h.states)
    expect(statesJson).not.toContain(FRAME_B64)
    expect(statesJson).not.toContain('bytes')
    await h.service.stopStream('sess-1')
  })

  it('does not publish when the helper reports no new frame', async () => {
    const h = setup()
    let calls = 0
    h.helper.responses.streamFrame = (params) => {
      calls += 1
      if (calls === 1) {
        return {
          streamId: params.streamId,
          active: true,
          state: 'active',
          seq: 1,
          width: 480,
          height: 270,
          mimeType: 'image/jpeg',
          capturedAt: 10,
          data: FRAME_B64,
        }
      }
      return { streamId: params.streamId, active: true, state: 'active', seq: 1 }
    }
    await h.service.startStream('sess-1')
    await h.tick(0)
    expect(h.frames).toHaveLength(1)
    await h.tick(250)
    expect(calls).toBe(2)
    expect(h.frames).toHaveLength(1)
    expect(h.service.status('sess-1').stream).toMatchObject({ active: true, seq: 1 })
    await h.service.stopStream('sess-1')
  })

  it('stays active while a viewer receives frames', async () => {
    const h = setup()
    await h.service.startStream('sess-1', { fps: 8 })
    await h.tick(0)
    for (let i = 0; i < 5; i++) await h.tick(125)
    expect(h.service.status('sess-1').stream).toMatchObject({ active: true, seq: 6 })
    expect(h.frames).toHaveLength(6)
    await h.service.stopStream('sess-1')
  })

  it('stops with reason idle when frames are not delivered for 10 seconds', async () => {
    const h = setup({ publishPanelMedia: () => false })
    await h.service.startStream('sess-1', { fps: 8 })
    await h.tick(0)
    for (let i = 0; i < 79; i++) await h.tick(125)
    expect(h.service.status('sess-1').stream?.active).toBe(true)
    await h.tick(125)
    expect(h.service.status('sess-1').stream).toMatchObject({
      active: false,
      state: 'stopped',
      reason: 'idle',
    })
    expect(h.helper.count('streamStop')).toBe(1)
    expect(h.helper.last('streamStop').params).toEqual({ streamId: 's1' })
    const frameCalls = h.helper.count('streamFrame')
    await h.tick(500)
    expect(h.helper.count('streamFrame')).toBe(frameCalls)
  })

  it('stops with reason idle when the helper keeps reporting no new frame past the idle limit', async () => {
    const h = setup()
    h.helper.responses.streamFrame = (params) => ({
      streamId: params.streamId,
      active: true,
      state: 'active',
      seq: 0,
    })
    await h.service.startStream('sess-1', { fps: 8 })
    await h.tick(0)
    expect(h.service.status('sess-1').stream?.active).toBe(true)
    await h.tick(STREAM_IDLE_STOP_MS)
    expect(h.service.status('sess-1').stream).toMatchObject({
      active: false,
      state: 'stopped',
      reason: 'idle',
    })
  })

  it('stops with reason expired after the 30-minute TTL', async () => {
    const h = setup()
    await h.service.startStream('sess-1', { fps: 8 })
    await h.tick(0)
    expect(h.service.status('sess-1').stream?.active).toBe(true)
    h.clock.now += STREAM_MAX_TTL_MS
    await vi.advanceTimersByTimeAsync(125)
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(h.service.status('sess-1').stream).toMatchObject({
      active: false,
      state: 'stopped',
      reason: 'expired',
    })
    expect(h.helper.count('streamStop')).toBe(1)
  })

  it.each([
    [
      'desktop_locked',
      {
        active: false,
        state: 'error',
        reason: 'desktop_locked',
        error: { code: 'DESKTOP_LOCKED', message: 'The desktop is locked.' },
      },
    ],
    [
      'monitor_changed',
      {
        active: false,
        state: 'stopped',
        reason: 'monitor_changed',
        error: { code: 'MONITOR_CHANGED', message: 'The capture monitor changed.' },
      },
    ],
    [
      'capture_failed',
      { active: false, state: 'error', reason: 'capture_failed' },
    ],
  ] as const)('stops on helper %s state and records the preview error', async (reason, result) => {
    const h = setup()
    h.helper.responses.streamFrame = (params) => ({
      streamId: params.streamId,
      seq: 0,
      ...result,
    })
    await h.service.startStream('sess-1')
    await h.tick(0)
    const status = h.service.status('sess-1')
    expect(status.stream).toMatchObject({
      active: false,
      state: result.state,
      reason,
      lastError: 'error' in result ? result.error : null,
    })
    const preview = status.diagnostics?.find((item) => item.id === 'preview')
    const expectedCode = 'error' in result ? result.error.code : reason
    expect(preview?.lastError).toMatchObject({ code: expectedCode })
    expect(h.helper.count('streamStop')).toBe(1)
    await h.tick(150)
    expect(h.states.some((state) => state.status.stream?.reason === reason)).toBe(true)
    const frameCalls = h.helper.count('streamFrame')
    await h.tick(500)
    expect(h.helper.count('streamFrame')).toBe(frameCalls)
  })

  it('stops active streams when the helper pid changes', async () => {
    const h = setup()
    await h.service.startStream('sess-1', { fps: 8 })
    await h.tick(0)
    expect(h.service.status('sess-1').stream?.active).toBe(true)
    h.helper.info = helloInfo({ pid: 200 })
    const status = h.service.status('sess-1')
    expect(status.stream).toMatchObject({
      active: false,
      state: 'stopped',
      reason: 'helper_restarted',
    })
    expect(h.helper.count('streamStop')).toBe(0)
    const frameCalls = h.helper.count('streamFrame')
    await h.tick(500)
    expect(h.helper.count('streamFrame')).toBe(frameCalls)
    await h.tick(150)
    expect(h.states.some((state) => state.status.stream?.reason === 'helper_restarted')).toBe(true)
  })

  it('stops idempotently, keeping the stopped view in status', async () => {
    const h = setup()
    expect(await h.service.stopStream('sess-1')).toBeNull()
    await h.service.startStream('sess-1')
    await h.tick(0)
    const stopped = await h.service.stopStream('sess-1')
    expect(stopped).toMatchObject({ active: false, state: 'stopped', reason: 'user', seq: 1 })
    expect(h.helper.count('streamStop')).toBe(1)
    const again = await h.service.stopStream('sess-1')
    expect(again).toMatchObject({ active: false, state: 'stopped', reason: 'user' })
    expect(h.helper.count('streamStop')).toBe(1)
    expect(h.service.status('sess-1').stream).toMatchObject({
      active: false,
      state: 'stopped',
      reason: 'user',
    })
    const frameCalls = h.helper.count('streamFrame')
    await h.tick(500)
    expect(h.helper.count('streamFrame')).toBe(frameCalls)
    await h.tick(150)
    expect(h.states.some((state) => state.status.stream?.reason === 'user')).toBe(true)
  })

  it('replaces an existing stream when starting another', async () => {
    const h = setup()
    const first = await h.service.startStream('sess-1')
    expect(first.active).toBe(true)
    await h.tick(0)
    expect(h.frames).toHaveLength(1)
    const second = await h.service.startStream('sess-1', { target: 'desktop', fps: 2 })
    expect(second.active).toBe(true)
    expect(h.helper.count('streamStop')).toBe(1)
    expect(h.helper.last('streamStop').params).toEqual({ streamId: 's1' })
    expect(h.service.status('sess-1').stream).toMatchObject({
      active: true,
      target: 'desktop',
      fps: 2,
      seq: 0,
    })
    await h.tick(0)
    expect(h.frames[h.frames.length - 1]?.streamId).toBe('s2')
    const framesAfterReplace = h.frames.length
    await h.tick(250)
    expect(h.frames).toHaveLength(framesAfterReplace)
    await h.tick(250)
    expect(h.frames).toHaveLength(framesAfterReplace + 1)
    await h.service.stopStream('sess-1')
  })

  it('stops all streams on dispose before disposing the helper', async () => {
    const h = setup()
    await h.service.startStream('sess-1', { fps: 8 })
    await h.tick(0)
    await h.service.dispose()
    expect(h.helper.disposed).toBe(true)
    expect(h.helper.count('streamStop')).toBe(1)
    expect(h.helper.last('streamStop').params).toEqual({ streamId: 's1' })
    const frameCalls = h.helper.count('streamFrame')
    await h.tick(500)
    expect(h.helper.count('streamFrame')).toBe(frameCalls)
  })

  it('records thrown helper errors and stops with helper_restarted or error reasons', async () => {
    const restarted = setup()
    restarted.helper.responses.streamFrame = () => {
      throw new CuaHelperError('HELPER_HUNG', 'Helper did not respond')
    }
    await restarted.service.startStream('sess-1', { fps: 8 })
    await restarted.tick(0)
    const restartedStatus = restarted.service.status('sess-1')
    expect(restartedStatus.stream).toMatchObject({
      active: false,
      state: 'error',
      reason: 'helper_restarted',
      lastError: { code: 'HELPER_HUNG', message: 'Helper did not respond' },
    })
    expect(restartedStatus.diagnostics?.find((item) => item.id === 'preview')?.lastError).toMatchObject({
      code: 'HELPER_HUNG',
      message: 'Helper did not respond',
    })
    expect(restarted.helper.count('streamStop')).toBe(0)
    await restarted.tick(150)
    expect(restarted.states.some((state) => state.status.stream?.state === 'error')).toBe(true)

    const failed = setup()
    failed.helper.responses.streamFrame = () => {
      throw new Error('boom')
    }
    await failed.service.startStream('sess-1', { fps: 8 })
    await failed.tick(0)
    expect(failed.service.status('sess-1').stream).toMatchObject({
      active: false,
      state: 'error',
      reason: 'error',
      lastError: { code: 'ERROR', message: 'boom' },
    })
  })

  it('exposes streamStart and streamStop through session RPC', async () => {
    const h = setup()
    const rpc = createComputerUseRpc(h.service)
    const invoke = (op: string, params?: Record<string, unknown>) => rpc(
      {
        invocationId: 'inv',
        commandId: 'computer-use.claude-react-web.rpc',
        invokedAt: 1,
        source: 'session',
        sessionId: 'sess-1',
        op,
        params,
      } as never,
      { signal: new AbortController().signal },
    )
    const textOf = (result: Awaited<ReturnType<typeof invoke>>): unknown => {
      if (result.type !== 'notification' || result.content?.kind !== 'text') return null
      return JSON.parse(result.content.text) as unknown
    }
    const started = await invoke('streamStart', { target: 'monitor', monitorId: 'MON-A', fps: 2 })
    expect(textOf(started)).toMatchObject({
      active: true,
      target: 'monitor',
      monitorId: 'MON-A',
      fps: 2,
    })
    await h.tick(0)
    const stopped = await invoke('streamStop')
    expect(textOf(stopped)).toMatchObject({
      ok: true,
      stream: { active: false, state: 'stopped', reason: 'user' },
    })
  })

  it('keeps old-helper diagnostics and maps STREAM_ errors to the preview capability', async () => {
    const h = setup({ helper: new FakeHelper(helloInfo({ stream: false })) })
    const status = h.service.status('sess-1')
    expect(status.helper?.stream).toBeUndefined()
    expect(status.stream).toBeNull()
    expect(status.diagnostics?.find((item) => item.id === 'preview')?.detail).toBe(
      'Thumbnails via screenshot preview',
    )
    h.service.recordError(new CuaHelperError('STREAM_LIMIT', 'limit reached'))
    const after = h.service.status('sess-1')
    expect(after.diagnostics?.find((item) => item.id === 'preview')?.lastError).toMatchObject({
      code: 'STREAM_LIMIT',
      message: 'limit reached',
    })
  })
})
