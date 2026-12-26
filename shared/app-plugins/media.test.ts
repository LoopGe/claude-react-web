import { describe, expect, it } from 'vitest'
import {
  PLUGIN_PANEL_MEDIA_MAX_BYTES,
  PLUGIN_PANEL_MEDIA_MAX_HEADER_BYTES,
  decodePluginPanelMediaFrame,
  encodePluginPanelMediaFrame,
  validatePanelMediaFrameInput,
  type PluginPanelMediaHeader,
} from './media.js'

function header(overrides: Partial<PluginPanelMediaHeader> = {}): PluginPanelMediaHeader {
  return {
    pluginId: 'com.acme.demo',
    panelId: 'viewer',
    sessionId: 'sess-1',
    streamId: 'main',
    seq: 7,
    mimeType: 'image/jpeg',
    width: 640,
    height: 480,
    capturedAt: 1_700_000_000_000,
    byteLength: 4,
    ...overrides,
  }
}

describe('panel media envelope codec', () => {
  it('round-trips the header and payload bytes', () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
    const h = header()
    const envelope = encodePluginPanelMediaFrame(h, bytes)
    expect(envelope).toBeInstanceOf(Uint8Array)
    // 4-byte LE header length + header JSON + payload.
    const headerLen = new DataView(envelope.buffer, envelope.byteOffset, 4).getUint32(0, true)
    expect(headerLen).toBeGreaterThan(0)
    expect(envelope.byteLength).toBe(4 + headerLen + bytes.byteLength)

    const decoded = decodePluginPanelMediaFrame(envelope)
    expect(decoded).not.toBeNull()
    expect(decoded!.header).toEqual(h)
    expect(Array.from(decoded!.bytes)).toEqual([0xff, 0xd8, 0xff, 0xe0])
  })

  it('decodes from ArrayBuffer and from a view with a non-zero offset', () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6])
    const envelope = encodePluginPanelMediaFrame(header({ byteLength: bytes.byteLength }), bytes)
    const exact = envelope.buffer.slice(envelope.byteOffset, envelope.byteOffset + envelope.byteLength) as ArrayBuffer
    expect(decodePluginPanelMediaFrame(exact)!.bytes.byteLength).toBe(6)

    const padded = new Uint8Array(envelope.byteLength + 10)
    padded.set(envelope, 5)
    const view = new DataView(padded.buffer, 5, envelope.byteLength)
    const decoded = decodePluginPanelMediaFrame(view)
    expect(decoded).not.toBeNull()
    expect(Array.from(decoded!.bytes)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('throws when encoding invalid input', () => {
    const bytes = new Uint8Array([1, 2])
    expect(() => encodePluginPanelMediaFrame(header({ byteLength: 3 }), bytes)).toThrow(/byteLength/)
    expect(() => encodePluginPanelMediaFrame(header({ byteLength: 0 }), new Uint8Array(0))).toThrow()
    expect(() => encodePluginPanelMediaFrame(header({ seq: -1, byteLength: 2 }), bytes)).toThrow()
    expect(() => encodePluginPanelMediaFrame(header({ width: 0, byteLength: 2 }), bytes)).toThrow()
    expect(() => encodePluginPanelMediaFrame(header({ byteLength: 2 }), 'nope' as unknown as Uint8Array)).toThrow()
    // Header over the 4 KiB cap.
    expect(() =>
      encodePluginPanelMediaFrame(header({ pluginId: 'x'.repeat(PLUGIN_PANEL_MEDIA_MAX_HEADER_BYTES), byteLength: 2 }), bytes),
    ).toThrow(/header/)
    // Payload over the 256 KiB cap (header.byteLength must match to reach the cap check,
    // but the header shape check rejects > MAX_BYTES first — either way it throws).
    expect(() =>
      encodePluginPanelMediaFrame(
        header({ byteLength: PLUGIN_PANEL_MEDIA_MAX_BYTES + 1 }),
        new Uint8Array(PLUGIN_PANEL_MEDIA_MAX_BYTES + 1),
      ),
    ).toThrow()
  })

  it('returns null on every malformed envelope (never throws)', () => {
    const bytes = new Uint8Array([9, 8, 7])
    const good = encodePluginPanelMediaFrame(header({ byteLength: 3 }), bytes)
    const headerLen = new DataView(good.buffer, good.byteOffset, 4).getUint32(0, true)

    expect(decodePluginPanelMediaFrame(new Uint8Array(0))).toBeNull()
    expect(decodePluginPanelMediaFrame(new Uint8Array([1, 2, 3]))).toBeNull()
    expect(decodePluginPanelMediaFrame(good.subarray(0, 4 + headerLen - 1))).toBeNull()
    expect(decodePluginPanelMediaFrame(good.subarray(0, good.byteLength - 1))).toBeNull()
    expect(decodePluginPanelMediaFrame(new Uint8Array(good.byteLength + 1).fill(0, good.byteLength))).toBeNull()

    // Zero header length.
    const zeroLen = new Uint8Array(8)
    expect(decodePluginPanelMediaFrame(zeroLen)).toBeNull()

    // Header length larger than the advertised cap.
    const hugeHeaderLen = new Uint8Array(8)
    new DataView(hugeHeaderLen.buffer).setUint32(0, PLUGIN_PANEL_MEDIA_MAX_HEADER_BYTES + 1, true)
    expect(decodePluginPanelMediaFrame(hugeHeaderLen)).toBeNull()

    // Header length within cap but past the buffer.
    const truncated = new Uint8Array(8)
    new DataView(truncated.buffer).setUint32(0, 100, true)
    expect(decodePluginPanelMediaFrame(truncated)).toBeNull()

    // Invalid UTF-8 header bytes.
    const badUtf8 = new Uint8Array([2, 0, 0, 0, 0xff, 0xfe])
    expect(decodePluginPanelMediaFrame(badUtf8)).toBeNull()

    // Valid JSON header that is not a valid media header.
    const badShape = new TextEncoder().encode(JSON.stringify({ pluginId: 'p' }))
    const shapeEnv = new Uint8Array(4 + badShape.length + 1)
    new DataView(shapeEnv.buffer).setUint32(0, badShape.length, true)
    shapeEnv.set(badShape, 4)
    shapeEnv[4 + badShape.length] = 1
    expect(decodePluginPanelMediaFrame(shapeEnv)).toBeNull()

    // Trailing bytes beyond the advertised byteLength.
    const trailing = new Uint8Array(good.byteLength + 2)
    trailing.set(good)
    expect(decodePluginPanelMediaFrame(trailing)).toBeNull()

    // Non-buffer input (bad runtime type from an untrusted caller).
    expect(decodePluginPanelMediaFrame(null as unknown as ArrayBuffer)).toBeNull()
  })
})

describe('validatePanelMediaFrameInput', () => {
  const base = {
    streamId: 'screen',
    seq: 0,
    mimeType: 'image/jpeg',
    width: 1280,
    height: 720,
    capturedAt: 1_700_000_000_000,
    bytes: new Uint8Array([1, 2, 3]),
  }

  it('accepts a valid frame (including a Node Buffer as bytes)', () => {
    const ok = validatePanelMediaFrameInput(base)
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.frame).toBe(base)
    expect(validatePanelMediaFrameInput({ ...base, bytes: Buffer.from([1, 2]) }).ok).toBe(true)
    expect(validatePanelMediaFrameInput({ ...base, bytes: new Uint8Array(PLUGIN_PANEL_MEDIA_MAX_BYTES) }).ok).toBe(true)
  })

  it('rejects invalid shape, mime, dimensions, seq, capturedAt and payload bytes', () => {
    const bad = (patch: Record<string, unknown>) => validatePanelMediaFrameInput({ ...base, ...patch }).ok
    expect(validatePanelMediaFrameInput(null).ok).toBe(false)
    expect(validatePanelMediaFrameInput([]).ok).toBe(false)
    expect(bad({ streamId: '' })).toBe(false)
    expect(bad({ streamId: 'x'.repeat(129) })).toBe(false)
    expect(bad({ seq: -1 })).toBe(false)
    expect(bad({ seq: 1.5 })).toBe(false)
    expect(bad({ seq: NaN })).toBe(false)
    expect(bad({ mimeType: 'image/png' })).toBe(false)
    expect(bad({ width: 0 })).toBe(false)
    expect(bad({ width: 16385 })).toBe(false)
    expect(bad({ height: -5 })).toBe(false)
    expect(bad({ height: 1.5 })).toBe(false)
    expect(bad({ capturedAt: Number.NaN })).toBe(false)
    expect(bad({ capturedAt: Number.POSITIVE_INFINITY })).toBe(false)
    expect(bad({ bytes: 'not bytes' })).toBe(false)
    expect(bad({ bytes: new Uint8Array(0) })).toBe(false)
    expect(bad({ bytes: new Uint8Array(PLUGIN_PANEL_MEDIA_MAX_BYTES + 1) })).toBe(false)
  })
})
