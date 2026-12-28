// Minimal stand-in for CuaHelper.exe used by helper-client tests. It speaks
// the same 4-byte length-prefixed JSON protocol and exposes failure modes.
//   node fake-helper.mjs <mode> [logPath]
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { clearTimeout, setTimeout } from 'node:timers'

const mode = process.argv[2] ?? 'normal'
const logPath = process.argv[3] ?? ''
const STREAM_MODES = new Set(['stream', 'streamStopped', 'streamMalformed'])
const streamCapable = STREAM_MODES.has(mode)
const overlayCapable = mode === 'overlay'
const OVERLAY_CAPABILITY = {
  supported: true,
  kinds: ['rect', 'ellipse', 'arrow', 'line', 'text'],
  maxElements: 64,
  maxTextLength: 200,
  maxTtlMs: 60000,
  captureExcluded: true,
}
const TINY_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
const STREAM_DISPLAYS = [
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
const STREAM_CAPABILITY = {
  supported: true,
  maxFps: 8,
  maxSide: 480,
  maxFrameBytes: 131072,
  formats: ['image/jpeg'],
  targets: ['desktop', 'monitor'],
}

let buffer = Buffer.alloc(0)
const timers = new Map()
const streams = new Map()
let streamCounter = 0
let activeSlow = 0
let maxActiveSlow = 0

function send(value, callback) {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(payload.length, 0)
  process.stdout.write(Buffer.concat([header, payload]), callback)
}

function sendRaw(json) {
  const payload = Buffer.from(json, 'utf8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(payload.length, 0)
  process.stdout.write(Buffer.concat([header, payload]))
}

function log(line) {
  if (logPath) appendFileSync(logPath, `${line}\n`)
}

function helloResult(params = {}) {
  const requestedResponse = Number(params.maxResponseBytes)
  const maxResponseBytes = Number.isFinite(requestedResponse)
    ? Math.max(64 * 1024, Math.min(16 * 1024 * 1024, Math.trunc(requestedResponse)))
    : 16 * 1024 * 1024
  const requestedScreenshot = Number(params.maxScreenshotBytes)
  const maxScreenshotBytes = Number.isFinite(requestedScreenshot)
    ? Math.max(64 * 1024, Math.min(maxResponseBytes, Math.trunc(requestedScreenshot)))
    : 4718592
  const requestedSide = Number(params.maxImageSide)
  const maxImageSide = Number.isFinite(requestedSide) ? Math.max(64, Math.min(8000, Math.trunc(requestedSide))) : 2000
  return {
    protocol: mode === 'bad-protocol' ? 2 : 1,
    name: 'fake-helper',
    helperVersion: 'test',
    pid: process.pid,
    arch: 'x64',
    osBuild: 22631,
    capabilities: {
      interactiveDesktop: true,
      uia: true,
      capture: 'printWindow',
      input: 'sendInput',
      ...(mode === 'extended' ? { dpiAwareness: 'perMonitorV2', inputModes: ['unicode'] } : {}),
      ...(streamCapable ? { stream: STREAM_CAPABILITY } : {}),
      ...(overlayCapable ? { overlay: OVERLAY_CAPABILITY } : {}),
      ...(mode === 'streamMalformed'
        ? {
            stream: {
              supported: true,
              maxFps: 'fast',
              maxSide: -5,
              maxFrameBytes: null,
              formats: ['image/jpeg', 7],
              targets: 'desktop',
            },
          }
        : {}),
    },
    ...(mode === 'extended'
      ? { environment: { monitors: 2, primaryDpi: 96, mixedDpi: true, monitorScales: [1, 1.5] } }
      : {}),
    ...(streamCapable && mode !== 'streamMalformed'
      ? {
          environment: {
            monitors: 2,
            primaryDpi: 144,
            mixedDpi: true,
            monitorScales: [1.5, 1],
            displays: STREAM_DISPLAYS,
          },
        }
      : {}),
    ...(mode === 'streamMalformed'
      ? {
          environment: {
            monitors: 2,
            primaryDpi: 96,
            mixedDpi: false,
            monitorScales: [1],
            displays: [STREAM_DISPLAYS[0], { id: 'broken' }, null, 'nope'],
          },
        }
      : {}),
    limits: {
      maxRequestBytes: 1024 * 1024,
      maxResponseBytes,
      maxScreenshotBytes,
      maxImageSide,
    },
  }
}

function handle(message) {
  if (!message || typeof message !== 'object') return
  if (message.kind === 'cancel') {
    const timer = timers.get(message.id)
    if (timer) {
      clearTimeout(timer)
      timers.delete(message.id)
      log('cancel-received')
      send({ id: message.id, ok: false, error: { code: 'CANCELLED', message: 'Request cancelled' } })
    }
    return
  }
  const { id, method, params = {} } = message
  switch (method) {
    case 'hello':
      if (mode === 'hangHelloOnce') {
        if (logPath && existsSync(logPath) && readFileSync(logPath, 'utf8').includes('hello:hang')) {
          send({ id, ok: true, result: helloResult(params) })
        } else {
          log('hello:hang')
          timers.set(id, setTimeout(() => timers.delete(id), 60_000))
        }
        return
      }
      send({ id, ok: true, result: mode === 'bad-hello' ? { protocol: 1, pid: process.pid } : helloResult(params) })
      return
    case 'ping':
      send({ id, ok: true, result: { pong: true, pid: process.pid } })
      return
    case 'listWindows':
      if (mode === 'crashOnceRead') {
        const seen = logPath && existsSync(logPath) && readFileSync(logPath, 'utf8').includes('listWindows:crashed')
        if (!seen) {
          log('listWindows:crashed')
          process.exit(1)
        }
        log('listWindows:recovered')
      }
      send({ id, ok: true, result: { windows: [], truncated: false } })
      return
    case 'echo':
      send({ id, ok: true, result: params })
      return
    case 'slow': {
      activeSlow += 1
      maxActiveSlow = Math.max(maxActiveSlow, activeSlow)
      const delayMs = Number(params.delayMs ?? 50)
      const timer = setTimeout(() => {
        timers.delete(id)
        activeSlow -= 1
        send({ id, ok: true, result: { value: params.value ?? null, maxActive: maxActiveSlow, active: activeSlow } })
      }, delayMs)
      timers.set(id, timer)
      return
    }
    case 'hang':
      return
    case 'crash':
      log(method)
      process.exit(1)
      return
    case 'crashOnce': {
      const seen = logPath && existsSync(logPath) && readFileSync(logPath, 'utf8').includes('crashOnce:crashed')
      if (!seen) {
        log('crashOnce:crashed')
        process.exit(1)
      }
      log('crashOnce:recovered')
      send({ id, ok: true, result: { recovered: true } })
      return
    }
    case 'garbage':
      sendRaw('not valid json')
      return
    case 'oversized': {
      const header = Buffer.alloc(4)
      header.writeUInt32LE(32 * 1024 * 1024, 0)
      process.stdout.write(header)
      return
    }
    case 'badUtf8': {
      const payload = Buffer.from([0xff, 0xfe, 0xfd])
      const header = Buffer.alloc(4)
      header.writeUInt32LE(payload.length, 0)
      process.stdout.write(Buffer.concat([header, payload]))
      return
    }
    case 'exitAfterReply':
      send({ id, ok: true, result: { bye: true } }, () => process.exit(0))
      return
    case 'streamStart': {
      if (!streamCapable) {
        send({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: `Unknown method: ${method}` } })
        return
      }
      const streamId = `stream-${++streamCounter}`
      const target = params.target === 'monitor' ? 'monitor' : 'desktop'
      const monitorId = typeof params.monitorId === 'string' && params.monitorId.length > 0
        ? params.monitorId
        : undefined
      const fps = Number.isFinite(Number(params.fps)) ? Number(params.fps) : 4
      const maxSide = Number.isFinite(Number(params.maxSide)) ? Number(params.maxSide) : 480
      const maxFrameBytes = Number.isFinite(Number(params.maxFrameBytes)) ? Number(params.maxFrameBytes) : 131072
      streams.set(streamId, { streamId, target, monitorId, fps, seq: 0, calls: 0 })
      send({
        id,
        ok: true,
        result: {
          streamId,
          target,
          ...(monitorId ? { monitorId } : {}),
          fps,
          maxSide,
          maxFrameBytes,
          width: target === 'monitor' ? 1920 : 2560,
          height: target === 'monitor' ? 1080 : 1440,
          sources: [
            {
              monitorId: 'MON-A',
              bounds: { x: 0, y: 0, width: 2560, height: 1440 },
              dpi: 144,
              scale: 1.5,
            },
          ],
        },
      })
      return
    }
    case 'streamFrame': {
      if (!streamCapable) {
        send({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: `Unknown method: ${method}` } })
        return
      }
      const stream = streams.get(params.streamId)
      if (!stream) {
        send({ id, ok: false, error: { code: 'STREAM_NOT_FOUND', message: 'The stream is not active.' } })
        return
      }
      if (mode === 'streamStopped' && stream.calls > 0) {
        send({
          id,
          ok: true,
          result: {
            streamId: stream.streamId,
            active: false,
            state: 'error',
            reason: 'desktop_locked',
            seq: stream.seq,
            error: { code: 'DESKTOP_LOCKED', message: 'The desktop is locked.' },
          },
        })
        return
      }
      stream.calls += 1
      const sinceSeq = typeof params.sinceSeq === 'number' ? params.sinceSeq : -1
      if (sinceSeq === stream.seq && stream.seq > 0) {
        send({
          id,
          ok: true,
          result: { streamId: stream.streamId, active: true, state: 'active', seq: stream.seq },
        })
        return
      }
      stream.seq += 1
      send({
        id,
        ok: true,
        result: {
          streamId: stream.streamId,
          active: true,
          state: 'active',
          seq: stream.seq,
          width: 480,
          height: 270,
          mimeType: 'image/jpeg',
          capturedAt: Date.now(),
          data: TINY_JPEG_BASE64,
        },
      })
      return
    }
    case 'streamStop': {
      if (!streamCapable) {
        send({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: `Unknown method: ${method}` } })
        return
      }
      const stopped = streams.delete(params.streamId)
      send({ id, ok: true, result: { stopped } })
      return
    }
    case 'overlayShow': {
      if (!overlayCapable) {
        send({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: `Unknown method: ${method}` } })
        return
      }
      const elements = Array.isArray(params.elements) ? params.elements : []
      const ids = elements.map((element, index) =>
        element && typeof element.id === 'string' && element.id.length > 0 ? element.id : `o${index + 1}`)
      send({ id, ok: true, result: { ids, expiresAt: 9_999 } })
      return
    }
    case 'overlayClear': {
      if (!overlayCapable) {
        send({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: `Unknown method: ${method}` } })
        return
      }
      const ids = Array.isArray(params.ids) ? params.ids : []
      send({ id, ok: true, result: { cleared: ids.length } })
      return
    }
    case 'errorDetails':
      send({
        id,
        ok: false,
        error: {
          code: 'OWNED_MODAL_OPEN',
          message: 'The window is blocked by a visible modal dialog w9; operate that dialog instead.',
          details: { popupWindowId: 'w9' },
        },
      })
      return
    case 'shutdown':
      send({ id, ok: true, result: { closing: true } })
      setTimeout(() => process.exit(0), 5)
      return
    default:
      send({ id, ok: false, error: { code: 'UNKNOWN_METHOD', message: `Unknown method: ${method}` } })
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0)
    if (length === 0 || buffer.length < 4 + length) break
    const payload = buffer.subarray(4, 4 + length)
    buffer = buffer.subarray(4 + length)
    let message
    try {
      message = JSON.parse(payload.toString('utf8'))
    } catch {
      continue
    }
    handle(message)
  }
})

process.stdin.on('end', () => process.exit(0))