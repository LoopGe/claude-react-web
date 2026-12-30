// Zstandard frame codec for the compressed native session log.
//
// The compressed artifact is a concatenation of independent RFC 8878
// Zstandard frames: one checksummed frame containing exactly the header line,
// then one checksummed frame per durable append batch (large initial/import
// batches are split into bounded frames on line boundaries). Each frame is
// independently validated and decompressed; a torn final frame is detected by
// the structural scanner and reported as a byte offset, never decoded.
//
// Node's one-shot zstdDecompress stops after the first frame (the RFC allows a
// concatenated stream), so the scanner walks the framing structure itself and
// decodes frame by frame.

import { createReadStream } from 'node:fs'
import { constants as zlibConstants, zstdCompress, zstdCompressSync, zstdDecompress, zstdDecompressSync } from 'node:zlib'
import { promisify } from 'node:util'

const FRAME_MAGIC = 0xfd2fb528
const BLOCK_MAX_BYTES = 128 * 1024
const FCS_SIZES = [0, 2, 4, 8] as const
const DICT_ID_SIZES = [0, 1, 2, 4] as const

/** Default upper bound for one frame's plaintext payload. A writer batch
 *  normally fits in one frame; oversized seeds/imports split on line
 *  boundaries into multiple frames. */
export const DEFAULT_ZSTD_FRAME_PLAINTEXT_BYTES = 1024 * 1024

const COMPRESS_OPTIONS = {
  params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
}

const zstdDecompressAsync = promisify(zstdDecompress) as (buffer: Buffer) => Promise<Buffer>

export class ZstdFrameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZstdFrameError'
  }
}

export interface ZstdFrameSpan {
  start: number
  end: number
}

export interface ZstdScanResult {
  frames: ZstdFrameSpan[]
  /** Start byte of an incomplete final frame, or null when every byte belongs
   *  to a complete frame. */
  tornStart: number | null
}

export interface ZstdDecodeResult {
  text: string
  frames: number
  /** End byte of the last complete frame (0 when no complete frame exists). */
  completeBytes: number
  totalBytes: number
  tornStart: number | null
}

/** Return the end offset of the complete frame starting at `start`, or null
 *  when the buffer ends inside that frame (a torn tail). Malformed framing
 *  throws ZstdFrameError. */
function frameEndAt(buffer: Buffer, start: number): number | null {
  let offset = start
  if (buffer.length - offset < 4) return null
  if (buffer.readUInt32LE(offset) !== FRAME_MAGIC) {
    throw new ZstdFrameError(`invalid zstd frame magic at byte ${offset}`)
  }
  offset += 4
  if (offset >= buffer.length) return null
  const descriptor = buffer[offset]!
  offset += 1
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const reserved = (descriptor >> 3) & 1
  const checksumFlag = (descriptor >> 2) & 1
  const dictIdFlag = descriptor & 3
  if (reserved !== 0) throw new ZstdFrameError('zstd frame header reserved bit is set')
  if (singleSegment === 0) offset += 1 // Window_Descriptor
  offset += DICT_ID_SIZES[dictIdFlag]!
  offset += fcsFlag === 0 ? (singleSegment === 1 ? 1 : 0) : FCS_SIZES[fcsFlag]!
  if (offset > buffer.length) return null

  let last = false
  while (!last) {
    if (offset + 3 > buffer.length) return null
    const header = buffer[offset]! | (buffer[offset + 1]! << 8) | (buffer[offset + 2]! << 16)
    offset += 3
    last = (header & 1) === 1
    const blockType = (header >> 1) & 3
    const blockSize = header >>> 3
    if (blockType === 3) throw new ZstdFrameError('reserved zstd block type')
    if (blockSize > BLOCK_MAX_BYTES) {
      throw new ZstdFrameError(`zstd block size ${blockSize} exceeds ${BLOCK_MAX_BYTES}`)
    }
    const payload = blockType === 1 ? 1 : blockSize // RLE stores one byte
    if (offset + payload > buffer.length) return null
    offset += payload
  }
  if (checksumFlag === 1) {
    if (offset + 4 > buffer.length) return null
    offset += 4
  }
  return offset
}

/** Walk the frame structure without decoding payloads. */
export function scanZstdFrames(buffer: Buffer): ZstdScanResult {
  const frames: ZstdFrameSpan[] = []
  let offset = 0
  while (offset < buffer.length) {
    const end = frameEndAt(buffer, offset)
    if (end === null) return { frames, tornStart: offset }
    frames.push({ start: offset, end })
    offset = end
  }
  return { frames, tornStart: null }
}

function decompressFrameSync(frame: Buffer): Buffer {
  try {
    return zstdDecompressSync(frame)
  } catch (err) {
    throw new ZstdFrameError(`zstd frame decompression failed: ${(err as Error).message}`)
  }
}

async function decompressFrame(frame: Buffer): Promise<Buffer> {
  try {
    return await zstdDecompressAsync(frame)
  } catch (err) {
    throw new ZstdFrameError(`zstd frame decompression failed: ${(err as Error).message}`)
  }
}

/** Encode one plaintext payload as a checksummed zstd frame. */
export function encodeZstdFrameSync(data: Buffer | string): Buffer {
  return zstdCompressSync(typeof data === 'string' ? Buffer.from(data, 'utf8') : data, COMPRESS_OPTIONS)
}

export async function encodeZstdFrame(data: Buffer | string): Promise<Buffer> {
  const input = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  return await new Promise<Buffer>((resolve, reject) => {
    zstdCompress(input, COMPRESS_OPTIONS, (err, result) => {
      if (err) reject(new ZstdFrameError(`zstd frame compression failed: ${err.message}`))
      else resolve(result)
    })
  })
}

/** Group complete line buffers into frame payloads bounded by plaintext bytes.
 *  A single line larger than the cap stays in its own frame. */
export function groupLinesIntoFramePayloads(
  lines: readonly Buffer[],
  maxFrameBytes: number = DEFAULT_ZSTD_FRAME_PLAINTEXT_BYTES,
): Buffer[] {
  const payloads: Buffer[] = []
  let current: Buffer[] = []
  let currentBytes = 0
  const flush = (): void => {
    if (current.length === 0) return
    payloads.push(Buffer.concat(current))
    current = []
    currentBytes = 0
  }
  for (const line of lines) {
    if (currentBytes > 0 && currentBytes + line.length > maxFrameBytes) flush()
    current.push(line)
    currentBytes += line.length
  }
  flush()
  return payloads
}

/** Split text into complete line buffers (a trailing unterminated tail, if
 *  any, becomes its own buffer). */
export function splitTextLines(text: string): Buffer[] {
  if (text.length === 0) return []
  const lines: Buffer[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x0a) continue
    lines.push(Buffer.from(text.slice(start, i + 1), 'utf8'))
    start = i + 1
  }
  if (start < text.length) lines.push(Buffer.from(text.slice(start), 'utf8'))
  return lines
}

/** Encode text as frames. With `headerFirst`, the first line gets its own
 *  frame (the header-only read path); the rest are grouped into bounded
 *  frames. */
export function encodeZstdTextFramesSync(
  text: string,
  opts: { headerFirst?: boolean; maxFrameBytes?: number } = {},
): Buffer {
  const lines = splitTextLines(text)
  const frames: Buffer[] = []
  if (opts.headerFirst === true && lines.length > 0) {
    frames.push(encodeZstdFrameSync(lines[0]!))
    frames.push(...groupLinesIntoFramePayloads(lines.slice(1), opts.maxFrameBytes).map(encodeZstdFrameSync))
  } else {
    frames.push(...groupLinesIntoFramePayloads(lines, opts.maxFrameBytes).map(encodeZstdFrameSync))
  }
  return Buffer.concat(frames)
}

export function encodeZstdPayloadsSync(payloads: readonly Buffer[]): Buffer {
  return Buffer.concat(payloads.map(encodeZstdFrameSync))
}

function finishDecode(
  buffer: Buffer,
  scan: ZstdScanResult,
  payloads: readonly Buffer[],
): ZstdDecodeResult {
  const text = Buffer.concat(payloads).toString('utf8')
  return {
    text,
    frames: scan.frames.length,
    completeBytes: scan.frames.length > 0 ? scan.frames[scan.frames.length - 1]!.end : 0,
    totalBytes: buffer.length,
    tornStart: scan.tornStart,
  }
}

/** Decode every complete frame in `buffer`, ignoring an incomplete final
 *  frame. Throws ZstdFrameError on malformed framing or a corrupt complete
 *  frame. */
export function decodeZstdFramesSync(buffer: Buffer): ZstdDecodeResult {
  const scan = scanZstdFrames(buffer)
  const payloads = scan.frames.map((frame) => decompressFrameSync(buffer.subarray(frame.start, frame.end)))
  return finishDecode(buffer, scan, payloads)
}

export async function decodeZstdFrames(buffer: Buffer): Promise<ZstdDecodeResult> {
  const scan = scanZstdFrames(buffer)
  const payloads: Buffer[] = []
  for (const frame of scan.frames) {
    payloads.push(await decompressFrame(buffer.subarray(frame.start, frame.end)))
  }
  return finishDecode(buffer, scan, payloads)
}

/** Decompress only the first frame (the header frame) without reading the
 *  rest of the log. Returns null when the buffer holds no complete frame. */
export function decodeFirstZstdFrameSync(buffer: Buffer): Buffer | null {
  const end = frameEndAt(buffer, 0)
  return end === null ? null : decompressFrameSync(buffer.subarray(0, end))
}

/** Stream-decompress a compressed log file frame by frame. Stops silently at
 *  an incomplete final frame (torn tail); malformed framing/corrupt complete
 *  frames throw. */
export async function* iterateZstdFramePayloads(filePath: string): AsyncGenerator<Buffer> {
  const stream = createReadStream(filePath)
  let pending: Buffer = Buffer.alloc(0)
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
      pending = pending.length === 0 ? bytes : Buffer.concat([pending, bytes])
      for (;;) {
        if (pending.length === 0) break
        const end = frameEndAt(pending, 0)
        if (end === null) break
        const frame = pending.subarray(0, end)
        pending = pending.subarray(end)
        yield await decompressFrame(frame)
      }
    }
    // Remaining pending bytes are a torn final frame; it stays unread.
  } finally {
    stream.destroy()
  }
}
