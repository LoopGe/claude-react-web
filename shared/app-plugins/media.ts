// Narrow, panel-scoped binary media stream contract for App Plugin panels.
//
// This is the binary sibling of `panel-state.ts`: a plugin service may publish
// encoded media frames (currently `image/jpeg` only) for one of its own
// manifest-declared panels and a session, and a panel connects to the same
// channel through `PluginPanelServices.watchPanelMedia`. The host validates the
// frame shape, caps its size, rate-limits publishes and fans the encoded
// envelope out to every subscribed browser tab over the binary WS transport.
//
// Wire envelope (binary, not JSON):
//   [4-byte little-endian uint32 header length][UTF-8 JSON header][payload bytes]
//
// Client-safe: no Node imports (the browser decodes with the same module).

export const PLUGIN_PANEL_MEDIA_MAX_BYTES = 256 * 1024
export const PLUGIN_PANEL_MEDIA_MAX_HEADER_BYTES = 4096
export const PLUGIN_PANEL_MEDIA_MAX_FPS = 12
export const PLUGIN_PANEL_MEDIA_MAX_BYTES_PER_SEC = 4 * 1024 * 1024
export const PLUGIN_PANEL_MEDIA_MIME_TYPES = ['image/jpeg'] as const
/** Rate-limit window for the fps / bytes-per-second budgets. */
export const PLUGIN_PANEL_MEDIA_RATE_WINDOW_MS = 1000
export const PLUGIN_PANEL_MEDIA_MAX_STREAM_ID_CHARS = 128
export const PLUGIN_PANEL_MEDIA_MAX_DIMENSION = 16384

export type PluginPanelMediaMimeType = (typeof PLUGIN_PANEL_MEDIA_MIME_TYPES)[number]

/** One frame a plugin service hands to `ctx.panelMedia.publish`. */
export interface PluginPanelMediaFrameInput {
  /** Stream identity chosen by the plugin (e.g. one capture stream per
   *  panel/session). Non-empty, at most 128 chars. */
  streamId: string
  /** Monotonic per-stream sequence number (integer >= 0). */
  seq: number
  mimeType: PluginPanelMediaMimeType
  width: number
  height: number
  /** Epoch milliseconds when the frame was captured. */
  capturedAt: number
  /** Encoded payload bytes (0 < byteLength <= PLUGIN_PANEL_MEDIA_MAX_BYTES). */
  bytes: Uint8Array
}

/** JSON header carried in the binary envelope ahead of the payload. */
export interface PluginPanelMediaHeader {
  pluginId: string
  panelId: string
  sessionId: string
  streamId: string
  seq: number
  mimeType: string
  width: number
  height: number
  capturedAt: number
  byteLength: number
}

/** Decoded envelope: the validated header plus a Uint8Array view of the
 *  payload bytes (a view into the decoded input buffer). */
export interface PluginPanelMediaFrame {
  header: PluginPanelMediaHeader
  bytes: Uint8Array
}

const HEADER_LENGTH_BYTES = 4

function isPositiveIntInRange(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isValidHeaderShape(value: unknown): value is PluginPanelMediaHeader {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const h = value as Record<string, unknown>
  return (
    isNonEmptyString(h.pluginId)
    && isNonEmptyString(h.panelId)
    && isNonEmptyString(h.sessionId)
    && isNonEmptyString(h.streamId)
    && typeof h.seq === 'number' && Number.isInteger(h.seq) && h.seq >= 0
    && isNonEmptyString(h.mimeType)
    && isPositiveIntInRange(h.width, PLUGIN_PANEL_MEDIA_MAX_DIMENSION)
    && isPositiveIntInRange(h.height, PLUGIN_PANEL_MEDIA_MAX_DIMENSION)
    && typeof h.capturedAt === 'number' && Number.isFinite(h.capturedAt)
    && isPositiveIntInRange(h.byteLength, PLUGIN_PANEL_MEDIA_MAX_BYTES)
  )
}

/** Validate one `ctx.panelMedia.publish` frame (shape + payload cap). Used by
 *  the host sink; the plugin-visible types already constrain most fields, but
 *  the runtime boundary never trusts them. */
export function validatePanelMediaFrameInput(
  frame: unknown,
): { ok: true; frame: PluginPanelMediaFrameInput } | { ok: false; error: string } {
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
    return { ok: false, error: 'frame must be an object' }
  }
  const f = frame as Record<string, unknown>
  if (typeof f.streamId !== 'string' || f.streamId.length === 0) {
    return { ok: false, error: 'streamId must be a non-empty string' }
  }
  if (f.streamId.length > PLUGIN_PANEL_MEDIA_MAX_STREAM_ID_CHARS) {
    return { ok: false, error: `streamId exceeds ${PLUGIN_PANEL_MEDIA_MAX_STREAM_ID_CHARS} chars` }
  }
  if (typeof f.seq !== 'number' || !Number.isInteger(f.seq) || f.seq < 0) {
    return { ok: false, error: 'seq must be an integer >= 0' }
  }
  if (typeof f.mimeType !== 'string' || !(PLUGIN_PANEL_MEDIA_MIME_TYPES as readonly string[]).includes(f.mimeType)) {
    return { ok: false, error: `unsupported mimeType '${String(f.mimeType)}'` }
  }
  if (!isPositiveIntInRange(f.width, PLUGIN_PANEL_MEDIA_MAX_DIMENSION)) {
    return { ok: false, error: `width must be an integer in 1..${PLUGIN_PANEL_MEDIA_MAX_DIMENSION}` }
  }
  if (!isPositiveIntInRange(f.height, PLUGIN_PANEL_MEDIA_MAX_DIMENSION)) {
    return { ok: false, error: `height must be an integer in 1..${PLUGIN_PANEL_MEDIA_MAX_DIMENSION}` }
  }
  if (typeof f.capturedAt !== 'number' || !Number.isFinite(f.capturedAt)) {
    return { ok: false, error: 'capturedAt must be a finite number' }
  }
  if (!(f.bytes instanceof Uint8Array)) {
    return { ok: false, error: 'bytes must be a Uint8Array' }
  }
  if (f.bytes.byteLength === 0) {
    return { ok: false, error: 'bytes must not be empty' }
  }
  if (f.bytes.byteLength > PLUGIN_PANEL_MEDIA_MAX_BYTES) {
    return { ok: false, error: `payload exceeds ${PLUGIN_PANEL_MEDIA_MAX_BYTES} bytes` }
  }
  return { ok: true, frame: frame as PluginPanelMediaFrameInput }
}

/** Encode a media frame into the binary envelope. Throws on invalid input
 *  (bad header, byteLength mismatch, payload/header over cap). */
export function encodePluginPanelMediaFrame(header: PluginPanelMediaHeader, bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new Error('media frame bytes must be a Uint8Array')
  if (!isValidHeaderShape(header)) throw new Error('invalid media frame header')
  if (header.byteLength !== bytes.byteLength) {
    throw new Error(`media frame byteLength ${header.byteLength} does not match payload ${bytes.byteLength}`)
  }
  if (bytes.byteLength > PLUGIN_PANEL_MEDIA_MAX_BYTES) {
    throw new Error(`media frame payload exceeds ${PLUGIN_PANEL_MEDIA_MAX_BYTES} bytes`)
  }
  const headerJson = JSON.stringify({
    pluginId: header.pluginId,
    panelId: header.panelId,
    sessionId: header.sessionId,
    streamId: header.streamId,
    seq: header.seq,
    mimeType: header.mimeType,
    width: header.width,
    height: header.height,
    capturedAt: header.capturedAt,
    byteLength: header.byteLength,
  })
  const headerBytes = new TextEncoder().encode(headerJson)
  if (headerBytes.byteLength > PLUGIN_PANEL_MEDIA_MAX_HEADER_BYTES) {
    throw new Error(`media frame header exceeds ${PLUGIN_PANEL_MEDIA_MAX_HEADER_BYTES} bytes`)
  }
  const out = new Uint8Array(HEADER_LENGTH_BYTES + headerBytes.byteLength + bytes.byteLength)
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(0, headerBytes.byteLength, true)
  out.set(headerBytes, HEADER_LENGTH_BYTES)
  out.set(bytes, HEADER_LENGTH_BYTES + headerBytes.byteLength)
  return out
}

function toBytes(data: ArrayBuffer | Uint8Array | ArrayBufferView): Uint8Array | null {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return null
}

/** Decode one binary envelope. Returns null on ANY malformed input — never
 *  throws (the client calls this on every incoming binary WS message). */
export function decodePluginPanelMediaFrame(
  data: ArrayBuffer | Uint8Array | ArrayBufferView,
): PluginPanelMediaFrame | null {
  try {
    const all = toBytes(data)
    if (!all) return null
    if (all.byteLength < HEADER_LENGTH_BYTES) return null
    const view = new DataView(all.buffer, all.byteOffset, all.byteLength)
    const headerLength = view.getUint32(0, true)
    if (headerLength === 0 || headerLength > PLUGIN_PANEL_MEDIA_MAX_HEADER_BYTES) return null
    const payloadStart = HEADER_LENGTH_BYTES + headerLength
    if (all.byteLength < payloadStart) return null
    const headerText = new TextDecoder('utf-8', { fatal: true }).decode(all.subarray(HEADER_LENGTH_BYTES, payloadStart))
    let parsed: unknown
    try {
      parsed = JSON.parse(headerText)
    } catch {
      return null
    }
    if (!isValidHeaderShape(parsed)) return null
    const payloadLength = all.byteLength - payloadStart
    if (payloadLength !== parsed.byteLength) return null
    return {
      header: {
        pluginId: parsed.pluginId,
        panelId: parsed.panelId,
        sessionId: parsed.sessionId,
        streamId: parsed.streamId,
        seq: parsed.seq,
        mimeType: parsed.mimeType,
        width: parsed.width,
        height: parsed.height,
        capturedAt: parsed.capturedAt,
        byteLength: parsed.byteLength,
      },
      bytes: all.subarray(payloadStart, payloadStart + payloadLength),
    }
  } catch {
    return null
  }
}
