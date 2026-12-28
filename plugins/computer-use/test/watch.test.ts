import * as z from 'zod'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CallToolResult,
  PluginApprovalRequest,
  PluginApprovalResult,
  PluginToolContext,
  PluginToolDefinition,
} from '@claude-react-web/plugin-api'
import type { PermissionStorage } from '../src/app-permissions.js'
import { ComputerUseService, type HelperClient } from '../src/computer-use-service.js'
import {
  CuaHelperError,
  type CuaHelperCallOptions,
  type CuaHelperHelloResult,
} from '../src/helper-client.js'
import { buildComputerUseTools } from '../src/tools.js'

interface RecordedCall {
  method: string
  params: Record<string, unknown>
  options?: CuaHelperCallOptions
}

class FakeHelper implements HelperClient {
  info: CuaHelperHelloResult | null = null
  running = false
  calls: RecordedCall[] = []
  responses: Record<string, (params: Record<string, unknown>) => unknown> = {}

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
    this.running = false
  }

  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length
  }

  callsOf(method: string): RecordedCall[] {
    return this.calls.filter((call) => call.method === method)
  }
}

const MONITORS = [
  {
    id: 'MON-A',
    deviceName: '\\\\.\\DISPLAY1',
    bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    dpi: 144,
    scale: 1.5,
    primary: true,
  },
  {
    id: 'MON-B',
    deviceName: '\\\\.\\DISPLAY2',
    bounds: { x: 2560, y: 0, width: 1920, height: 1080 },
    dpi: 96,
    scale: 1,
    primary: false,
  },
]

function helloInfo(stream = true): CuaHelperHelloResult {
  return {
    protocol: 1,
    name: 'crw-cua-helper',
    helperVersion: '0.6.0',
    pid: 100,
    arch: 'x64',
    osBuild: 19045,
    capabilities: {
      interactiveDesktop: true,
      uia: true,
      capture: 'wgc',
      input: 'sendInput',
      ...(stream
        ? {
            stream: {
              supported: true,
              maxFps: 8,
              maxSide: 960,
              maxFrameBytes: 131072,
              formats: ['image/jpeg'],
              targets: ['desktop', 'monitor'],
            },
          }
        : {}),
    },
    environment: {
      monitors: MONITORS.length,
      primaryDpi: 144,
      mixedDpi: true,
      monitorScales: [1.5, 1],
      displays: MONITORS,
    },
    limits: { maxRequestBytes: 1024 * 1024, maxResponseBytes: 16 * 1024 * 1024, maxScreenshotBytes: 4_718_592, maxImageSide: 2000 },
  }
}

function memoryStorage(): PermissionStorage {
  let raw: unknown
  return {
    get: async () => (raw === undefined ? { found: false as const } : { value: raw }),
    set: async (_scope, _key, value) => {
      raw = value
      return { ok: true as const }
    },
  }
}

function jpeg(seq: number): string {
  return Buffer.from([0xff, 0xd8, seq & 0xff, 0xff, 0xd9]).toString('base64')
}

function textOf(result: CallToolResult): string {
  const block = result.content[0]
  if (!block || block.type !== 'text') throw new Error('expected text content')
  return block.text
}

function setup(options: {
  helper?: FakeHelper
  approve?: (request: PluginApprovalRequest) => Promise<PluginApprovalResult> | PluginApprovalResult
  now?: () => number
  actionFrame?: boolean
} = {}) {
  const helper = options.helper ?? new FakeHelper()
  const approve = vi.fn(options.approve ?? (async (): Promise<PluginApprovalResult> => ({
    outcome: 'approved',
    remember: false,
  })))
  helper.responses.listWindows = () => ({
    windows: [
      {
        windowId: 'w1',
        title: 'Editor',
        processName: 'Editor.exe',
        executablePath: 'C:\\Apps\\Editor.exe',
        pid: 42,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
      },
    ],
  })
  helper.responses.appIcon = () => ({ icon: null })
  helper.responses.observe = (params) => ({
    snapshotId: 's1',
    windowId: params.windowId,
    title: 'Editor',
    elements: [{ elementId: 'e1', role: 'Window' }, { elementId: 'e2', role: 'Button', name: 'OK' }],
    nodeCount: 2,
    truncated: false,
  })
  const service = new ComputerUseService({
    helperPath: 'C:/plugin/CuaHelper.exe',
    platform: 'win32',
    exists: () => true,
    isDirectory: () => true,
    storage: memoryStorage(),
    now: options.now,
    actionFrame: options.actionFrame,
    createClient: () => helper,
  })
  const tools = new Map(
    buildComputerUseTools(z, (definition) => definition, service).map((tool) => [tool.name, tool]),
  )
  function contextFor(sessionId = 'sess-1'): PluginToolContext {
    return {
      sessionId,
      cwd: 'C:\\work',
      signal: new AbortController().signal,
      dialogs: {
        approve: async (request: PluginApprovalRequest) => approve(request),
      },
    } as unknown as PluginToolContext
  }
  async function call(name: string, args: Record<string, unknown>, ctx = contextFor()): Promise<CallToolResult> {
    const tool: PluginToolDefinition | undefined = tools.get(name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool.handler(args, ctx)
  }
  return { helper, service, tools, call, contextFor, approve }
}

/** Drive a watch call to completion under fake timers, advancing the clock. */
async function runWatch<T>(
  clock: { now: number },
  promise: Promise<T>,
  stepMs = 25,
  maxSteps = 400,
): Promise<T> {
  let done = false
  let value: T | undefined
  let failure: unknown
  promise.then(
    (result) => {
      done = true
      value = result
    },
    (error) => {
      done = true
      failure = error
    },
  )
  for (let i = 0; i < maxSteps && !done; i++) {
    clock.now += stepMs
    await vi.advanceTimersByTimeAsync(stepMs)
  }
  if (!done) throw new Error('watch did not settle')
  if (failure) throw failure
  return value as T
}

describe('cua_watch', () => {
  const harnesses: Array<{ service: ComputerUseService }> = []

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

  it('validates arguments before any approval or helper call', async () => {
    const h = setup()
    harnesses.push(h)
    const invalid: Array<Record<string, unknown>> = [
      { target: 'screen' },
      { target: 'desktop', monitor_id: 'MON-A' },
      { target: 'desktop', window_id: 'w1' },
      { target: 'monitor' },
      { target: 'monitor', monitor_id: '   ' },
      { target: 'monitor', window_id: 'w1', monitor_id: 'MON-A' },
      { fps: 0 },
      { fps: 5 },
      { fps: 2.5 },
      { duration_ms: 100 },
      { duration_ms: 5001 },
      { max_frames: 0 },
      { max_frames: 9 },
      { max_side: 100 },
      { max_side: 961 },
    ]
    for (const args of invalid) {
      const result = await h.call('cua_watch', args)
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('INVALID_ARGUMENT')
    }
    expect(h.approve).not.toHaveBeenCalled()
    expect(h.helper.calls).toHaveLength(0)
  })

  it('samples a window burst without touching the active target or captures', async () => {
    const clock = { now: 1_000 }
    const helper = new FakeHelper()
    helper.info = helloInfo()
    let shots = 0
    helper.responses.screenshot = () => {
      shots += 1
      return {
        captureId: `c${shots}`,
        windowId: 'w1',
        mimeType: 'image/jpeg',
        data: jpeg(shots),
        pixelWidth: 400,
        pixelHeight: 300,
        windowWidth: 800,
        windowHeight: 600,
        scale: 0.5,
        capturedAt: clock.now,
        preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 200, height: 150 },
      }
    }
    const h = setup({ helper, now: () => clock.now })
    harnesses.push(h)
    await h.call('cua_observe', { window_id: 'w1' })
    const before = h.service.status('sess-1')
    expect(before.windowId).toBe('w1')
    expect(before.captureId).toBeNull()

    const result = await runWatch(clock, h.call('cua_watch', {
      target: 'window',
      fps: 2,
      duration_ms: 1500,
      max_frames: 2,
      max_side: 300,
    }))
    expect(result.isError).toBeFalsy()
    expect(result.content).toHaveLength(3)
    const summary = JSON.parse(textOf(result)) as {
      target: string
      windowId: string
      fps: number
      durationMs: number
      reason: string
      skipped: number
      frames: Array<{ index: number; width: number; height: number; mimeType: string; skipped: number }>
    }
    expect(summary).toMatchObject({
      target: 'window',
      windowId: 'w1',
      fps: 2,
      durationMs: 1500,
      reason: 'max_frames',
      skipped: 0,
    })
    expect(summary.frames).toHaveLength(2)
    expect(summary.frames[0]).toMatchObject({ index: 0, width: 400, height: 300, mimeType: 'image/jpeg', skipped: 0 })
    expect(summary.frames[1]).toMatchObject({ index: 1, skipped: 0 })
    expect(result.content[1]).toEqual({ type: 'image', data: jpeg(1), mimeType: 'image/jpeg' })
    expect(result.content[2]).toEqual({ type: 'image', data: jpeg(2), mimeType: 'image/jpeg' })
    const shotsCalls = helper.callsOf('screenshot')
    expect(shotsCalls).toHaveLength(2)
    expect(shotsCalls[0].params).toEqual({ windowId: 'w1', maxSide: 300 })
    expect(shotsCalls[0].options).toMatchObject({ retryOnExit: true })

    const after = h.service.status('sess-1')
    expect(after.windowId).toBe('w1')
    expect(after.snapshotId).toBe(before.snapshotId)
    expect(after.captureId).toBeNull()
    expect(after.preview).toBeNull()
  })

  it('skips identical consecutive window frames and reports them', async () => {
    const clock = { now: 1_000 }
    const helper = new FakeHelper()
    helper.info = helloInfo()
    const dataByShot = ['A', 'A', 'B', 'B']
    let shots = 0
    helper.responses.screenshot = () => {
      const data = Buffer.from(dataByShot[Math.min(shots, dataByShot.length - 1)]).toString('base64')
      shots += 1
      return {
        captureId: `c${shots}`,
        windowId: 'w1',
        mimeType: 'image/jpeg',
        data,
        pixelWidth: 320,
        pixelHeight: 240,
        windowWidth: 640,
        windowHeight: 480,
        scale: 0.5,
        capturedAt: clock.now,
      }
    }
    const h = setup({ helper, now: () => clock.now })
    harnesses.push(h)
    await h.call('cua_observe', { window_id: 'w1' })

    const result = await runWatch(clock, h.call('cua_watch', {
      target: 'window',
      fps: 4,
      duration_ms: 1000,
      max_frames: 8,
    }))
    expect(result.isError).toBeFalsy()
    const summary = JSON.parse(textOf(result)) as {
      reason: string
      frames: Array<{ skipped: number; width: number }>
    }
    expect(summary.reason).toBe('duration')
    expect(summary.frames).toHaveLength(2)
    expect(summary.frames[0].skipped).toBe(0)
    expect(summary.frames[1].skipped).toBe(1)
    expect(result.content.filter((block) => block.type === 'image')).toHaveLength(2)
    // ~0/250/500/750 ms; one boundary sample at 1000 ms is possible depending
    // on timer alignment, never more.
    expect(shots).toBeGreaterThanOrEqual(4)
    expect(shots).toBeLessThanOrEqual(5)
  })

  it('asks for the screen grant for desktop and monitor bursts and streams frames', async () => {
    const clock = { now: 1_000 }
    const helper = new FakeHelper()
    helper.info = helloInfo()
    let streamCounter = 0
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
      }
    }
    helper.responses.streamFrame = (params) => {
      const seq = typeof params.sinceSeq === 'number' ? params.sinceSeq + 1 : 1
      return {
        streamId: params.streamId,
        active: true,
        state: 'active',
        seq,
        width: 480,
        height: 270,
        mimeType: 'image/jpeg',
        capturedAt: clock.now,
        data: jpeg(seq),
      }
    }
    helper.responses.streamStop = () => ({ stopped: true })
    const h = setup({ helper, now: () => clock.now })
    harnesses.push(h)

    const desktop = await runWatch(clock, h.call('cua_watch', {
      target: 'desktop',
      fps: 2,
      duration_ms: 500,
      max_frames: 2,
    }))
    expect(desktop.isError).toBeFalsy()
    const start = helper.callsOf('streamStart')
    expect(start).toHaveLength(1)
    expect(start[0].params).toEqual({
      target: 'desktop',
      fps: 2,
      maxSide: 480,
      quality: 60,
      maxFrameBytes: 131072,
    })
    const frames = helper.callsOf('streamFrame')
    expect(frames.map((call) => call.params)).toEqual([
      { streamId: 's1', sinceSeq: 0 },
      { streamId: 's1', sinceSeq: 1 },
    ])
    expect(helper.callsOf('streamStop')).toHaveLength(1)
    expect(helper.callsOf('streamStop')[0].params).toEqual({ streamId: 's1' })
    const summary = JSON.parse(textOf(desktop)) as { target: string; reason: string; frames: unknown[] }
    expect(summary).toMatchObject({ target: 'desktop', reason: 'max_frames' })
    expect(summary.frames).toHaveLength(2)
    expect(desktop.content[0].type).toBe('text')
    expect(desktop.content.slice(1)).toEqual([
      { type: 'image', data: jpeg(1), mimeType: 'image/jpeg' },
      { type: 'image', data: jpeg(2), mimeType: 'image/jpeg' },
    ])

    expect(h.approve).toHaveBeenCalledTimes(1)
    expect(h.service.status('sess-1').stream).toBeNull()
    const request = h.approve.mock.calls[0][0] as PluginApprovalRequest
    expect(request).toMatchObject({
      title: { en: 'Allow computer use to view the screen?', zh: '允许电脑操作查看屏幕内容吗？' },
      subject: { name: 'Screen capture (all monitors)' },
    })
    const apps = await h.service.sessionApps('sess-1')
    expect(apps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'screen-capture', name: 'Screen capture (all monitors)' }),
    ]))

    const monitor = await runWatch(clock, h.call('cua_watch', {
      target: 'monitor',
      monitor_id: 'MON-B',
      fps: 2,
      duration_ms: 500,
      max_frames: 1,
    }))
    expect(monitor.isError).toBeFalsy()
    const starts = helper.callsOf('streamStart')
    expect(starts).toHaveLength(2)
    expect(starts[1].params).toMatchObject({ target: 'monitor', monitorId: 'MON-B' })
    expect(JSON.parse(textOf(monitor))).toMatchObject({ target: 'monitor', monitorId: 'MON-B' })
    // Reuses the session screen grant; no second prompt.
    expect(h.approve).toHaveBeenCalledTimes(1)

    expect(await h.service.revokeSession('sess-1', 'screen-capture')).toBe(true)
    expect(await h.service.sessionApps('sess-1')).toEqual([])

    // After revocation the next desktop burst asks again (denied here).
    h.approve.mockImplementationOnce(async () => ({ outcome: 'denied', remember: false }))
    const denied = await runWatch(clock, h.call('cua_watch', { target: 'desktop', duration_ms: 500 }))
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain('APP_ACCESS_DENIED')
    expect(helper.callsOf('streamStart')).toHaveLength(2)
  })

  it('refuses desktop watch on old helpers and propagates stream errors', async () => {
    const old = setup({ helper: new FakeHelper() })
    harnesses.push(old)
    old.helper.info = helloInfo(false)
    const unsupported = await old.call('cua_watch', { target: 'desktop' })
    expect(unsupported.isError).toBe(true)
    expect(textOf(unsupported)).toContain('STREAM_UNSUPPORTED')
    expect(old.approve).not.toHaveBeenCalled()
    expect(old.helper.calls).toHaveLength(0)

    const clock = { now: 1_000 }
    const helper = new FakeHelper()
    helper.info = helloInfo()
    helper.responses.streamStart = () => {
      throw new CuaHelperError('STREAM_LIMIT', 'Too many concurrent streams')
    }
    helper.responses.streamStop = () => ({ stopped: true })
    const limited = setup({ helper, now: () => clock.now })
    harnesses.push(limited)
    const limit = await runWatch(clock, limited.call('cua_watch', { target: 'desktop', duration_ms: 500 }))
    expect(limit.isError).toBe(true)
    expect(textOf(limit)).toContain('STREAM_LIMIT')
    expect(helper.callsOf('streamStop')).toHaveLength(0)

    let calls = 0
    helper.responses.streamStart = () => ({
      streamId: 'sx',
      target: 'desktop',
      fps: 2,
      maxSide: 480,
      maxFrameBytes: 131072,
      width: 2560,
      height: 1440,
    })
    helper.responses.streamFrame = () => {
      calls += 1
      if (calls === 1) {
        return {
          streamId: 'sx',
          active: true,
          state: 'active',
          seq: 1,
          width: 480,
          height: 270,
          mimeType: 'image/jpeg',
          capturedAt: clock.now,
          data: jpeg(1),
        }
      }
      return {
        streamId: 'sx',
        active: false,
        state: 'error',
        reason: 'desktop_locked',
        seq: 1,
        error: { code: 'DESKTOP_LOCKED', message: 'The desktop is locked.' },
      }
    }
    const errored = await runWatch(clock, limited.call('cua_watch', {
      target: 'desktop',
      fps: 2,
      duration_ms: 1500,
      max_frames: 4,
    }))
    expect(errored.isError).toBe(true)
    expect(textOf(errored)).toContain('DESKTOP_LOCKED')
    expect(helper.callsOf('streamStop')).toHaveLength(1)

    helper.responses.streamFrame = () => ({
      streamId: 'sx',
      active: false,
      state: 'stopped',
      reason: 'stopped',
      seq: 0,
    })
    const stoppedEarly = await runWatch(clock, limited.call('cua_watch', { target: 'desktop', duration_ms: 500 }))
    expect(stoppedEarly.isError).toBe(true)
    expect(textOf(stoppedEarly)).toContain('NO_FRAMES')
  })

  it('starts the helper before checking stream capability when watch is the first call', async () => {
    const clock = { now: 1_000 }
    const helper = new FakeHelper()
    helper.responses.ping = () => {
      helper.info = helloInfo()
      return { pong: true }
    }
    helper.responses.streamStart = () => ({
      streamId: 's1',
      target: 'desktop',
      fps: 2,
      maxSide: 480,
      maxFrameBytes: 131072,
      width: 2560,
      height: 1440,
    })
    helper.responses.streamFrame = (params) => ({
      streamId: params.streamId,
      active: true,
      state: 'active',
      seq: 1,
      width: 480,
      height: 270,
      mimeType: 'image/jpeg',
      capturedAt: clock.now,
      data: jpeg(1),
    })
    helper.responses.streamStop = () => ({ stopped: true })
    const h = setup({ helper, now: () => clock.now })
    harnesses.push(h)
    expect(helper.info).toBeNull()
    const result = await runWatch(clock, h.call('cua_watch', {
      target: 'desktop',
      duration_ms: 500,
      max_frames: 1,
    }))
    expect(result.isError).toBeFalsy()
    expect(helper.callsOf('ping')).toHaveLength(1)
    expect(helper.callsOf('streamStart')).toHaveLength(1)
    expect(helper.callsOf('streamStop')).toHaveLength(1)
  })

  it('caps window samples and reports sample_limit for a static burst', async () => {
    const clock = { now: 1_000 }
    const helper = new FakeHelper()
    helper.info = helloInfo()
    let shots = 0
    helper.responses.screenshot = () => {
      shots += 1
      return {
        captureId: `c${shots}`,
        windowId: 'w1',
        mimeType: 'image/png',
        data: 'c3RhdGlj',
        pixelWidth: 320,
        pixelHeight: 240,
        windowWidth: 640,
        windowHeight: 480,
        scale: 0.5,
        capturedAt: clock.now,
      }
    }
    const h = setup({ helper, now: () => clock.now })
    harnesses.push(h)
    await h.call('cua_observe', { window_id: 'w1' })
    const result = await runWatch(clock, h.call('cua_watch', {
      target: 'window',
      fps: 4,
      duration_ms: 5000,
      max_frames: 8,
    }), 25, 800)
    expect(result.isError).toBeFalsy()
    const summary = JSON.parse(textOf(result)) as {
      reason: string
      skipped: number
      frames: Array<{ mimeType: string }>
    }
    expect(summary.reason).toBe('sample_limit')
    expect(summary.frames).toHaveLength(1)
    expect(summary.frames[0].mimeType).toBe('image/png')
    expect(summary.skipped).toBe(11)
    expect(shots).toBe(12)
  })

  it('rejects an unknown monitor id before asking for the screen grant', async () => {
    const helper = new FakeHelper()
    helper.info = helloInfo()
    const h = setup({ helper })
    harnesses.push(h)
    const result = await h.call('cua_watch', { target: 'monitor', monitor_id: 'MON-X' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('INVALID_ARGUMENT')
    expect(textOf(result)).toContain('MON-A')
    expect(h.approve).not.toHaveBeenCalled()
    expect(helper.calls).toHaveLength(0)
  })

  it('maps stopped stream reasons to desktop and display errors', async () => {
    const clock = { now: 1_000 }
    const helper = new FakeHelper()
    helper.info = helloInfo()
    helper.responses.streamStart = () => ({
      streamId: 'sl',
      target: 'desktop',
      fps: 2,
      maxSide: 480,
      maxFrameBytes: 131072,
      width: 2560,
      height: 1440,
    })
    helper.responses.streamStop = () => ({ stopped: true })
    helper.responses.streamFrame = () => ({
      streamId: 'sl',
      active: false,
      state: 'stopped',
      reason: 'desktop_locked',
      seq: 0,
    })
    const h = setup({ helper, now: () => clock.now })
    harnesses.push(h)
    const locked = await runWatch(clock, h.call('cua_watch', { target: 'desktop', duration_ms: 500 }))
    expect(locked.isError).toBe(true)
    expect(textOf(locked)).toContain('NO_INTERACTIVE_DESKTOP')
    expect(helper.callsOf('streamStop')).toHaveLength(1)

    helper.responses.streamFrame = () => ({
      streamId: 'sl',
      active: false,
      state: 'stopped',
      reason: 'monitor_changed',
      seq: 0,
    })
    const changed = await runWatch(clock, h.call('cua_watch', { target: 'desktop', duration_ms: 500 }))
    expect(changed.isError).toBe(true)
    expect(textOf(changed)).toContain('DISPLAY_CHANGED')
  })

  it('attaches a post-action frame only when the actionFrame config is enabled', async () => {
    const clock = { now: 1_000 }
    const helper = new FakeHelper()
    helper.info = helloInfo()
    helper.responses.click = () => ({ clicked: true })
    helper.responses.screenshot = () => ({
      captureId: 'post-1',
      windowId: 'w1',
      mimeType: 'image/png',
      data: 'cG9zdA==',
      pixelWidth: 480,
      pixelHeight: 360,
      windowWidth: 800,
      windowHeight: 600,
      scale: 0.6,
      capturedAt: clock.now,
      preview: { mimeType: 'image/jpeg', data: 'cHJldmlldw==', width: 240, height: 180 },
    })
    const enabled = setup({ helper, now: () => clock.now, actionFrame: true })
    harnesses.push(enabled)
    await enabled.call('cua_observe', { window_id: 'w1' })
    const clicked = await enabled.call('cua_click', { element_id: 'e1' })
    expect(clicked.isError).toBeFalsy()
    expect(clicked.content).toHaveLength(2)
    expect(textOf(clicked)).toContain('Clicked left on element e1.')
    expect(textOf(clicked)).toContain('Post-action frame 480x360 attached.')
    expect(clicked.content[1]).toEqual({ type: 'image', data: 'cG9zdA==', mimeType: 'image/png' })
    const shot = helper.callsOf('screenshot')[0]
    expect(shot.params).toEqual({ windowId: 'w1', maxSide: 480 })
    const status = enabled.service.status('sess-1')
    expect(status.windowId).toBe('w1')
    expect(status.captureId).toBeNull()
    // No preview/panel-state side effect from the post-action frame.
    expect(status.preview).toBeNull()

    // A failing post-action capture never fails the action.
    helper.responses.screenshot = () => {
      throw new CuaHelperError('SCREENSHOT_FAILED', 'capture failed')
    }
    const clickAgain = await enabled.call('cua_click', { element_id: 'e1' })
    expect(clickAgain.isError).toBeFalsy()
    expect(clickAgain.content).toHaveLength(1)
    expect(textOf(clickAgain)).toBe('Clicked left on element e1.')

    // Key and text input results carry the post-action frame too.
    helper.responses.screenshot = () => ({
      captureId: 'post-2',
      windowId: 'w1',
      mimeType: 'image/jpeg',
      data: 'cG9zdDI=',
      pixelWidth: 480,
      pixelHeight: 360,
      windowWidth: 800,
      windowHeight: 600,
      scale: 0.6,
      capturedAt: clock.now,
    })
    helper.responses.pressKey = () => ({ pressed: true })
    helper.responses.typeText = () => ({ typed: 1, inputMode: 'unicode' })
    const keyResult = await enabled.call('cua_key', { chord: 'enter' })
    expect(keyResult.isError).toBeFalsy()
    expect(keyResult.content).toHaveLength(2)
    expect(keyResult.content[1]).toEqual({ type: 'image', data: 'cG9zdDI=', mimeType: 'image/jpeg' })
    const typeResult = await enabled.call('cua_type', { text: 'a' })
    expect(typeResult.isError).toBeFalsy()
    expect(typeResult.content).toHaveLength(2)

    const disabled = setup({ now: () => clock.now })
    harnesses.push(disabled)
    await disabled.call('cua_observe', { window_id: 'w1' })
    disabled.helper.responses.click = () => ({ clicked: true })
    const plain = await disabled.call('cua_click', { element_id: 'e1' })
    expect(plain.content).toHaveLength(1)
    expect(disabled.helper.count('screenshot')).toBe(0)
  })
})
