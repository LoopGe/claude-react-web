import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CuaHelperClient,
  CuaHelperError,
  DEFAULT_HELPER_TIMEOUTS,
  FRAME_HEADER_BYTES,
  FrameDecoder,
  encodeFrame,
  type CuaHelperClientOptions,
} from '../src/helper-client.js'

const fakeHelper = fileURLToPath(new URL('./fixtures/fake-helper.mjs', import.meta.url))

function frameOf(value: unknown): Buffer {
  return encodeFrame(value)
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition was not met in time')
}

describe('frame codec', () => {
  it('decodes frames split at arbitrary byte boundaries', () => {
    const first = frameOf({ id: 1, ok: true, result: { a: 1 } })
    const second = frameOf({ id: 2, ok: true, result: { b: 'x' } })
    const wire = Buffer.concat([first, second])
    const decoder = new FrameDecoder(1024)
    const frames: unknown[] = []
    for (let i = 0; i < wire.length; i++) {
      frames.push(...decoder.push(wire.subarray(i, i + 1)))
    }
    expect(frames).toEqual([
      { id: 1, ok: true, result: { a: 1 } },
      { id: 2, ok: true, result: { b: 'x' } },
    ])
  })

  it('rejects oversized, empty and malformed frames', () => {
    const oversized = Buffer.alloc(FRAME_HEADER_BYTES + 11)
    oversized.writeUInt32LE(11, 0)
    expect(() => new FrameDecoder(10).push(oversized)).toThrowError(
      expect.objectContaining({ code: 'FRAME_TOO_LARGE' }),
    )

    const empty = Buffer.alloc(FRAME_HEADER_BYTES)
    empty.writeUInt32LE(0, 0)
    expect(() => new FrameDecoder(1024).push(empty)).toThrowError(
      expect.objectContaining({ code: 'PROTOCOL_ERROR' }),
    )

    const badBody = Buffer.from('{not json', 'utf8')
    const bad = Buffer.alloc(FRAME_HEADER_BYTES + badBody.length)
    bad.writeUInt32LE(badBody.length, 0)
    badBody.copy(bad, FRAME_HEADER_BYTES)
    expect(() => new FrameDecoder(1024).push(bad)).toThrowError(
      expect.objectContaining({ code: 'PROTOCOL_ERROR' }),
    )
  })
})

describe('CuaHelperClient', () => {
  const clients: CuaHelperClient[] = []
  const tempDirs: string[] = []

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cua-helper-test-'))
    tempDirs.push(dir)
    return dir
  }

  function createClient(
    mode = 'normal',
    options: Partial<CuaHelperClientOptions> = {},
    logPath = '',
  ): CuaHelperClient {
    const { timeouts, ...rest } = options
    const client = new CuaHelperClient({
      executablePath: process.execPath,
      args: [fakeHelper, mode, logPath],
      platform: 'win32',
      cancelGraceMs: 80,
      shutdownGraceMs: 500,
      ...rest,
      timeouts: { hello: 2_000, ping: 2_000, shutdown: 500, ...(timeouts ?? {}) },
    })
    clients.push(client)
    return client
  }

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      await client.dispose().catch(() => undefined)
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  it('performs the handshake and forwards requests', async () => {
    const client = createClient()
    const info = await client.start()
    expect(info.protocol).toBe(1)
    expect(info.helperVersion).toBe('test')
    expect(info.capabilities.interactiveDesktop).toBe(true)
    expect(client.running).toBe(true)

    const pong = await client.call<{ pong: boolean; pid: number }>('ping')
    expect(pong.pong).toBe(true)
    expect(pong.pid).toBe(info.pid)

    const echoed = await client.call<{ value: string }>('echo', { value: 'hello' })
    expect(echoed.value).toBe('hello')
  })

  it('serializes concurrent requests', async () => {
    const client = createClient()
    const [first, second] = await Promise.all([
      client.call<{ value: number; maxActive: number }>('slow', { delayMs: 40, value: 1 }),
      client.call<{ value: number; maxActive: number }>('slow', { delayMs: 40, value: 2 }),
    ])
    expect(first.value).toBe(1)
    expect(second.value).toBe(2)
    expect(first.maxActive).toBe(1)
    expect(second.maxActive).toBe(1)
  })

  it('cancels an in-flight request and keeps serving later calls', async () => {
    const log = join(tempDir(), 'calls.log')
    const client = createClient('normal', {}, log)
    await client.start()
    const controller = new AbortController()
    const pending = client.call('slow', { delayMs: 5_000, value: 'never' }, { signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    const pong = await client.call<{ pong: boolean }>('ping')
    expect(pong.pong).toBe(true)
    expect(readFileSync(log, 'utf8')).toContain('cancel-received')
  })

  it('rejects a queued call as soon as its signal aborts', async () => {
    const client = createClient()
    let firstDone = false
    const first = client.call('slow', { delayMs: 80, value: 'first' }).then((value) => {
      firstDone = true
      return value
    })
    const controller = new AbortController()
    const queued = client.call('slow', { delayMs: 10, value: 'second' }, { signal: controller.signal })
    setTimeout(() => controller.abort(), 10)
    await expect(queued).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(firstDone).toBe(false)
    await expect(first).resolves.toMatchObject({ value: 'first' })
    await expect(client.call('ping')).resolves.toMatchObject({ pong: true })
  })

  it('kills a helper that ignores cancellation past the grace period', async () => {
    const client = createClient()
    const firstPid = (await client.start()).pid
    await expect(client.call('hang', {}, { timeoutMs: 40 })).rejects.toMatchObject({ code: 'HELPER_HUNG' })
    const pong = await client.call<{ pong: boolean; pid: number }>('ping')
    expect(pong.pong).toBe(true)
    expect(pong.pid).not.toBe(firstPid)
  })

  it('retries read-only calls once after the helper exits', async () => {
    const log = join(tempDir(), 'calls.log')
    const client = createClient('crashOnceRead', {}, log)
    await expect(client.call('listWindows', {}, { retryOnExit: true })).resolves.toMatchObject({ windows: [] })
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['listWindows:crashed', 'listWindows:recovered'])
  })

  it('does not retry mutating calls after the helper exits', async () => {
    const log = join(tempDir(), 'calls.log')
    const client = createClient('normal', {}, log)
    await expect(client.call('crash')).rejects.toMatchObject({ code: 'HELPER_EXITED' })
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['crash'])
    await expect(client.call('ping')).resolves.toMatchObject({ pong: true })
    await expect(client.call('click', {}, { retryOnExit: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  })

  it('surfaces protocol mismatches during hello', async () => {
    const client = createClient('bad-protocol')
    await expect(client.call('ping')).rejects.toMatchObject({ code: 'PROTOCOL_MISMATCH' })
    expect(client.running).toBe(false)
  })

  it('restarts after a malformed helper frame', async () => {
    const client = createClient()
    await expect(client.call('garbage')).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' })
    await expect(client.call('ping')).resolves.toMatchObject({ pong: true })
  })

  it('rejects invalid UTF-8 frames and preserves decoder error codes', async () => {
    const client = createClient()
    await expect(client.call('badUtf8')).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' })
    await expect(client.call('oversized')).rejects.toMatchObject({ code: 'FRAME_TOO_LARGE' })
    await expect(client.call('ping')).resolves.toMatchObject({ pong: true })
  })

  it('keeps a reply written immediately before the helper exits', async () => {
    const client = createClient()
    await expect(client.call('exitAfterReply')).resolves.toEqual({ bye: true })
    await waitUntil(() => !client.running, 1_000)
    await expect(client.call('ping')).resolves.toMatchObject({ pong: true })
  })

  it('rejects malformed hello responses instead of fabricating facts', async () => {
    const client = createClient('bad-hello')
    await expect(client.call('ping')).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' })
    expect(client.running).toBe(false)
  })

  it('clamps maxResponseBytes to the helper minimum before decoding', async () => {
    const client = createClient('normal', { maxResponseBytes: 1024 })
    const info = await client.start()
    expect(info.limits.maxResponseBytes).toBe(64 * 1024)
    await expect(client.call('ping')).resolves.toMatchObject({ pong: true })
  })

  it('cancels a hung handshake so later calls start a fresh helper', async () => {
    const log = join(tempDir(), 'calls.log')
    const client = createClient('hangHelloOnce', { timeouts: { hello: 2_000 }, cancelGraceMs: 300 }, log)
    const controller = new AbortController()
    const pending = client.call('ping', {}, { signal: controller.signal })
    await waitUntil(() => existsSync(log) && readFileSync(log, 'utf8').includes('hello:hang'), 3_000)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(client.call('ping')).resolves.toMatchObject({ pong: true })
    expect(readFileSync(log, 'utf8')).toContain('cancel-received')
  })

  it('surfaces unknown helper errors with their code and message', async () => {
    const client = createClient()
    const error = await client.call('doesNotExist').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CuaHelperError)
    expect(error).toMatchObject({ code: 'UNKNOWN_METHOD' })
    expect((error as CuaHelperError).details).toBeUndefined()
  })

  it('preserves structured error details from the helper', async () => {
    const client = createClient()
    const error = await client.call('errorDetails').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CuaHelperError)
    expect(error).toMatchObject({
      code: 'OWNED_MODAL_OPEN',
      message: 'The window is blocked by a visible modal dialog w9; operate that dialog instead.',
      details: { popupWindowId: 'w9' },
    })
  })

  it('parses additive display/input capabilities and environment fields and degrades for old helpers', async () => {
    const extended = createClient('extended')
    const info = await extended.start()
    expect(info.capabilities.dpiAwareness).toBe('perMonitorV2')
    expect(info.capabilities.inputModes).toEqual(['unicode'])
    expect(info.capabilities.stream).toBeUndefined()
    expect(info.environment).toEqual({ monitors: 2, primaryDpi: 96, mixedDpi: true, monitorScales: [1, 1.5] })

    const legacy = createClient('normal')
    const legacyInfo = await legacy.start()
    expect(legacyInfo.capabilities.dpiAwareness).toBeUndefined()
    expect(legacyInfo.capabilities.inputModes).toBeUndefined()
    expect(legacyInfo.capabilities.stream).toBeUndefined()
    expect(legacyInfo.environment).toBeUndefined()
  })

  it('parses stream capabilities and displays and forwards stream methods', async () => {
    const client = createClient('stream')
    const info = await client.start()
    expect(info.capabilities.stream).toEqual({
      supported: true,
      maxFps: 8,
      maxSide: 480,
      maxFrameBytes: 131072,
      formats: ['image/jpeg'],
      targets: ['desktop', 'monitor'],
    })
    expect(info.environment?.displays).toEqual([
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
    ])

    const started = await client.call<{
      streamId: string
      target: string
      monitorId?: string
      fps: number
      width: number
      height: number
      sources: Array<{ monitorId: string }>
    }>('streamStart', {
      target: 'monitor',
      monitorId: 'MON-A',
      fps: 4,
      maxSide: 480,
      quality: 60,
      maxFrameBytes: 131072,
    })
    expect(started).toMatchObject({
      streamId: 'stream-1',
      target: 'monitor',
      monitorId: 'MON-A',
      fps: 4,
      width: 1920,
      height: 1080,
    })
    expect(started.sources[0]?.monitorId).toBe('MON-A')

    const frame = await client.call<{
      streamId: string
      active: boolean
      state: string
      seq: number
      width?: number
      height?: number
      mimeType?: string
      capturedAt?: number
      data?: string
    }>('streamFrame', { streamId: started.streamId, sinceSeq: 0 })
    expect(frame).toMatchObject({
      streamId: 'stream-1',
      active: true,
      state: 'active',
      seq: 1,
      width: 480,
      height: 270,
      mimeType: 'image/jpeg',
    })
    expect(frame.data).toBeTypeOf('string')
    expect(Buffer.from(frame.data ?? '', 'base64')).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    expect(typeof frame.capturedAt).toBe('number')

    const unchanged = await client.call<{ seq: number; data?: string }>('streamFrame', {
      streamId: started.streamId,
      sinceSeq: 1,
    })
    expect(unchanged.seq).toBe(1)
    expect(unchanged.data).toBeUndefined()

    const stopped = await client.call<{ stopped: boolean }>('streamStop', { streamId: started.streamId })
    expect(stopped.stopped).toBe(true)
  })

  it('surfaces helper stream stopped/error states', async () => {
    const client = createClient('streamStopped')
    await client.start()
    const started = await client.call<{ streamId: string }>('streamStart', { target: 'desktop', fps: 2 })
    const first = await client.call<{ seq: number; data?: string }>('streamFrame', {
      streamId: started.streamId,
      sinceSeq: 0,
    })
    expect(first.data).toBeTypeOf('string')
    const stopped = await client.call<{
      active: boolean
      state: string
      reason?: string
      error?: { code: string; message: string }
    }>('streamFrame', { streamId: started.streamId, sinceSeq: 1 })
    expect(stopped).toMatchObject({
      active: false,
      state: 'error',
      reason: 'desktop_locked',
      error: { code: 'DESKTOP_LOCKED', message: 'The desktop is locked.' },
    })
  })

  it('tolerates malformed stream capabilities and display entries', async () => {
    const client = createClient('streamMalformed')
    const info = await client.start()
    expect(info.capabilities.stream).toEqual({
      supported: true,
      maxFps: 0,
      maxSide: 0,
      maxFrameBytes: 0,
      formats: ['image/jpeg'],
      targets: [],
    })
    expect(info.environment?.displays).toEqual([
      {
        id: 'MON-A',
        deviceName: '\\\\.\\DISPLAY1',
        bounds: { x: 0, y: 0, width: 2560, height: 1440 },
        dpi: 144,
        scale: 1.5,
        primary: true,
      },
    ])
  })

  it('defines stream helper timeouts', () => {
    expect(DEFAULT_HELPER_TIMEOUTS.streamStart).toBe(5_000)
    expect(DEFAULT_HELPER_TIMEOUTS.streamFrame).toBe(3_000)
    expect(DEFAULT_HELPER_TIMEOUTS.streamStop).toBe(2_000)
  })

  it('parses the additive overlay capability and forwards overlay methods', async () => {
    const legacy = createClient('normal')
    const legacyInfo = await legacy.start()
    expect(legacyInfo.capabilities.overlay).toBeUndefined()

    const client = createClient('overlay')
    const info = await client.start()
    expect(info.capabilities.overlay).toEqual({
      supported: true,
      kinds: ['rect', 'ellipse', 'arrow', 'line', 'text'],
      maxElements: 64,
      maxTextLength: 200,
      maxTtlMs: 60000,
      captureExcluded: true,
    })
    const shown = await client.call<{ ids: string[]; expiresAt: number }>('overlayShow', {
      elements: [{ kind: 'rect', x: 1, y: 2, width: 3, height: 4 }],
      ttlMs: 1000,
    })
    expect(shown.ids).toEqual(['o1'])
    const cleared = await client.call<{ cleared: number }>('overlayClear', { ids: shown.ids })
    expect(cleared.cleared).toBe(1)
    expect(DEFAULT_HELPER_TIMEOUTS.overlayShow).toBe(3_000)
    expect(DEFAULT_HELPER_TIMEOUTS.overlayClear).toBe(2_000)
  })

  it('surfaces spawn failures and refuses unsupported platforms', async () => {
    const missing = createClient('normal', {
      executablePath: join(tempDir(), 'does-not-exist.exe'),
      platform: 'win32',
    })
    const error = await missing.call('ping').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CuaHelperError)
    expect(['HELPER_SPAWN_FAILED', 'HELPER_EXITED']).toContain((error as CuaHelperError).code)

    const linux = createClient('normal', { platform: 'linux' })
    await expect(linux.call('ping')).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  })

  it('shuts the helper down on dispose and rejects later calls', async () => {
    const client = createClient()
    await expect(client.call('ping')).resolves.toMatchObject({ pong: true })
    await client.dispose()
    expect(client.running).toBe(false)
    await expect(client.call('ping')).rejects.toMatchObject({ code: 'HELPER_DISPOSED' })
    await client.dispose()
  })
})