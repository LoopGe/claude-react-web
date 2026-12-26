// Opt-in checks for the live screen stream against a real interactive Windows
// desktop. Run with CUA_INTERACTIVE_TESTS=1 on an unlocked desktop; normal
// test runs stay headless and skip this file.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
const enabled =
  process.platform === 'win32' && process.env.CUA_INTERACTIVE_TESTS === '1' && existsSync(helperPath)

interface RawMonitor {
  id: string
  deviceName: string
  bounds: { x: number; y: number; width: number; height: number }
  dpi: number
  scale: number
  primary: boolean
}

interface RawHello {
  capabilities: {
    stream?: {
      supported: boolean
      maxFps: number
      maxSide: number
      maxFrameBytes: number
      formats: string[]
      targets: string[]
    }
  }
  environment: {
    displays?: RawMonitor[]
  }
}

interface StreamSource {
  monitorId: string
  bounds: { x: number; y: number; width: number; height: number }
  dpi: number
  scale: number
}

interface StreamStartResult {
  streamId: string
  target: 'desktop' | 'monitor'
  monitorId?: string
  fps: number
  maxSide: number
  maxFrameBytes: number
  width: number
  height: number
  sources: StreamSource[]
}

interface StreamFrameResult {
  streamId: string
  active: boolean
  state: 'starting' | 'active' | 'stopped' | 'error'
  reason?: string
  seq: number
  width?: number
  height?: number
  mimeType?: string
  capturedAt?: number
  data?: string
  error?: { code: string; message: string }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Reads the unfiltered hello result straight from the helper frame stream so
// the display list and stream capability are available even when the typed
// client has not learned about them yet.
function readRawHello(): Promise<RawHello> {
  return new Promise((resolve, reject) => {
    const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = Buffer.alloc(0)
    let stderr = ''
    let settled = false
    const finish = (error?: Error, value?: RawHello) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      if (error) reject(error)
      else resolve(value as RawHello)
    }
    const timer = setTimeout(
      () => finish(new Error(`helper hello timed out${stderr ? `: ${stderr}` : ''}`)),
      10_000,
    )
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.stdout.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < 4) return
      const length = buffer.readUInt32LE(0)
      if (buffer.length < 4 + length) return
      try {
        const frame = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8')) as {
          ok?: boolean
          result?: RawHello
          error?: { code?: string; message?: string }
        }
        if (!frame.ok || !frame.result) finish(new Error(`hello failed: ${JSON.stringify(frame.error)}`))
        else finish(undefined, frame.result)
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
    child.on('error', (error) => finish(error))
    const payload = Buffer.from(
      JSON.stringify({ id: 1, method: 'hello', params: { protocol: 1, parentPid: 0 } }),
      'utf8',
    )
    const header = Buffer.alloc(4)
    header.writeUInt32LE(payload.length, 0)
    child.stdin.write(Buffer.concat([header, payload]))
  })
}

// Minimal JPEG SOF scan so the test can prove the encoded dimensions match the
// width/height the helper reports for the frame.
function jpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null
    let marker = bytes[offset + 1]
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1
      marker = bytes[offset + 1]
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return null
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2) return null
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isSof) {
      if (offset + 9 > bytes.length) return null
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
}

function expectValidJpegFrame(frame: StreamFrameResult, maxSide: number, maxFrameBytes: number): Buffer {
  expect(frame.data).toBeTruthy()
  const data = frame.data as string
  expect(data.startsWith('/9j/')).toBe(true)
  const bytes = Buffer.from(data, 'base64')
  expect(bytes[0]).toBe(0xff)
  expect(bytes[1]).toBe(0xd8)
  expect(bytes[bytes.length - 2]).toBe(0xff)
  expect(bytes[bytes.length - 1]).toBe(0xd9)
  expect(bytes.length).toBeGreaterThan(0)
  expect(bytes.length).toBeLessThanOrEqual(maxFrameBytes)
  expect(frame.mimeType).toBe('image/jpeg')
  expect(typeof frame.capturedAt).toBe('number')
  expect(frame.capturedAt as number).toBeGreaterThan(0)
  expect(frame.width).toBeGreaterThan(0)
  expect(frame.height).toBeGreaterThan(0)
  expect(frame.width as number).toBeLessThanOrEqual(maxSide)
  expect(frame.height as number).toBeLessThanOrEqual(maxSide)
  const dimensions = jpegDimensions(bytes)
  expect(dimensions).toEqual({ width: frame.width, height: frame.height })
  return bytes
}

async function waitForFrame(
  client: CuaHelperClient,
  streamId: string,
  sinceSeq: number,
): Promise<StreamFrameResult> {
  let last: StreamFrameResult | null = null
  for (let attempt = 0; attempt < 80; attempt++) {
    const frame = await client.call<StreamFrameResult>('streamFrame', { streamId, sinceSeq })
    last = frame
    if (frame.data) return frame
    if (frame.state === 'stopped' || frame.state === 'error') {
      throw new Error(`stream ${streamId} ended before a frame arrived: ${JSON.stringify(frame)}`)
    }
    await sleep(100)
  }
  throw new Error(`stream ${streamId} produced no frame: ${JSON.stringify(last)}`)
}

describe.skipIf(!enabled)('interactive screen stream', () => {
  it('streams the whole desktop as bounded JPEG frames and stops cleanly', async () => {
    const hello = await readRawHello()
    const streamCapability = hello.capabilities.stream
    expect(streamCapability?.supported).toBe(true)
    const displays = hello.environment.displays ?? []
    expect(displays.length).toBeGreaterThanOrEqual(1)

    const client = new CuaHelperClient({
      executablePath: helperPath,
      cancelGraceMs: 500,
      shutdownGraceMs: 2_000,
    })
    let streamId: string | null = null
    try {
      await client.start()
      const started = await client.call<StreamStartResult>('streamStart', {
        target: 'desktop',
        fps: 4,
        maxSide: 480,
        quality: 60,
        maxFrameBytes: 131072,
      })
      streamId = started.streamId
      expect(started.streamId).toMatch(/^st\d+$/)
      expect(started.target).toBe('desktop')
      expect(started.monitorId).toBeUndefined()
      expect(started.fps).toBe(4)
      expect(started.maxSide).toBe(480)
      expect(started.maxFrameBytes).toBe(131072)
      expect(started.width).toBeGreaterThan(0)
      expect(started.height).toBeGreaterThan(0)
      expect(started.width).toBeLessThanOrEqual(480)
      expect(started.height).toBeLessThanOrEqual(480)
      expect(started.sources.length).toBe(displays.length)
      for (const source of started.sources) {
        const display = displays.find((candidate) => candidate.id === source.monitorId)
        expect(display).toBeTruthy()
        expect(source.bounds).toEqual(display?.bounds)
        expect(source.dpi).toBe(display?.dpi)
        expect(source.scale).toBeCloseTo(source.dpi / 96, 2)
      }

      const first = await waitForFrame(client, started.streamId, 0)
      expect(first.streamId).toBe(started.streamId)
      expect(first.active).toBe(true)
      expect(first.state).toBe('active')
      expect(first.seq).toBeGreaterThanOrEqual(1)
      expect(first.width).toBeLessThanOrEqual(started.width)
      expect(first.height).toBeLessThanOrEqual(started.height)
      expectValidJpegFrame(first, started.maxSide, started.maxFrameBytes)

      // Polling with the seq we already have must not resend the same frame.
      // If the desktop changed in between, the newer frame is valid instead.
      const follow = await client.call<StreamFrameResult>('streamFrame', {
        streamId: started.streamId,
        sinceSeq: first.seq,
      })
      expect(follow.active).toBe(true)
      expect(follow.state).toBe('active')
      expect(follow.seq).toBeGreaterThanOrEqual(first.seq)
      expect(follow.streamId).toBe(started.streamId)
      if (follow.seq === first.seq) {
        expect(follow.data).toBeUndefined()
      } else {
        expectValidJpegFrame(follow, started.maxSide, started.maxFrameBytes)
        const repeated = await client.call<StreamFrameResult>('streamFrame', {
          streamId: started.streamId,
          sinceSeq: follow.seq,
        })
        expect(repeated.seq).toBeGreaterThanOrEqual(follow.seq)
        if (repeated.seq === follow.seq) expect(repeated.data).toBeUndefined()
        else expectValidJpegFrame(repeated, started.maxSide, started.maxFrameBytes)
      }

      const stopped = await client.call<{ stopped: boolean }>('streamStop', { streamId: started.streamId })
      expect(stopped.stopped).toBe(true)
      const stoppedAgain = await client.call<{ stopped: boolean }>('streamStop', {
        streamId: started.streamId,
      })
      expect(stoppedAgain.stopped).toBe(false)

      const afterStop = await client.call<StreamFrameResult>('streamFrame', {
        streamId: started.streamId,
        sinceSeq: 0,
      })
      expect(afterStop.active).toBe(false)
      expect(afterStop.state).toBe('stopped')
      expect(afterStop.data).toBeUndefined()
      expect(afterStop.seq).toBeGreaterThanOrEqual(first.seq)
      expect(typeof afterStop.reason).toBe('string')
      streamId = null
    } finally {
      if (streamId) await client.call('streamStop', { streamId }).catch(() => undefined)
      await client.dispose().catch(() => undefined)
    }
  }, 30_000)

  it('captures a single monitor, enforces the stream limit and reports unknown streams', async () => {
    const hello = await readRawHello()
    const displays = hello.environment.displays ?? []
    expect(displays.length).toBeGreaterThanOrEqual(1)
    const display = displays[0]

    const client = new CuaHelperClient({
      executablePath: helperPath,
      cancelGraceMs: 500,
      shutdownGraceMs: 2_000,
    })
    const streamIds: string[] = []
    try {
      await client.start()
      await expect(client.call('streamFrame', { streamId: 'st999999' })).rejects.toMatchObject({
        code: 'STREAM_NOT_FOUND',
      })
      await expect(client.call('streamStop', { streamId: 'st999999' })).resolves.toEqual({ stopped: false })

      const started = await client.call<StreamStartResult>('streamStart', {
        target: 'monitor',
        monitorId: display.id,
        fps: 2,
        maxSide: 320,
        quality: 50,
        maxFrameBytes: 65536,
      })
      streamIds.push(started.streamId)
      expect(started.target).toBe('monitor')
      expect(started.monitorId).toBe(display.id)
      expect(started.fps).toBe(2)
      expect(started.maxSide).toBe(320)
      expect(started.maxFrameBytes).toBe(65536)
      expect(started.width).toBeLessThanOrEqual(320)
      expect(started.height).toBeLessThanOrEqual(320)
      expect(started.sources.length).toBe(1)
      expect(started.sources[0].monitorId).toBe(display.id)
      expect(started.sources[0].bounds).toEqual(display.bounds)
      expect(started.sources[0].dpi).toBe(display.dpi)
      expect(started.sources[0].scale).toBeCloseTo(display.dpi / 96, 2)

      const frame = await waitForFrame(client, started.streamId, 0)
      expect(frame.active).toBe(true)
      expect(frame.state).toBe('active')
      expectValidJpegFrame(frame, 320, 65536)

      const second = await client.call<StreamStartResult>('streamStart', { target: 'desktop', fps: 1 })
      streamIds.push(second.streamId)
      expect(second.target).toBe('desktop')

      await expect(client.call('streamStart', { target: 'desktop', fps: 1 })).rejects.toMatchObject({
        code: 'STREAM_LIMIT',
      })

      await expect(client.call('streamStop', { streamId: started.streamId })).resolves.toEqual({
        stopped: true,
      })
      await expect(client.call('streamStop', { streamId: second.streamId })).resolves.toEqual({
        stopped: true,
      })
      const afterStop = await client.call<StreamFrameResult>('streamFrame', { streamId: started.streamId })
      expect(afterStop.active).toBe(false)
      expect(afterStop.state).toBe('stopped')
      expect(afterStop.data).toBeUndefined()
      streamIds.length = 0
    } finally {
      for (const streamId of streamIds) {
        await client.call('streamStop', { streamId }).catch(() => undefined)
      }
      await client.dispose().catch(() => undefined)
    }
  }, 30_000)
})
