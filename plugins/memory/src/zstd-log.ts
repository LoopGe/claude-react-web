// Self-contained decoder for the compressed native session log (zstd frames).
// The memory plugin runs outside the server bundle, so it carries this small
// frame scanner; it mirrors server/providers/native/session-log/zstd.ts.

import { zstdDecompressSync } from 'node:zlib'

const FRAME_MAGIC = 0xfd2fb528
const BLOCK_MAX_BYTES = 128 * 1024
const FCS_SIZES = [0, 2, 4, 8] as const
const DICT_ID_SIZES = [0, 1, 2, 4] as const

export function hasZstdMagic(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === FRAME_MAGIC
}

function frameEndAt(buffer: Buffer, start: number): number | null {
  let offset = start
  if (buffer.length - offset < 4) return null
  if (buffer.readUInt32LE(offset) !== FRAME_MAGIC) throw new Error('invalid zstd frame magic')
  offset += 4
  if (offset >= buffer.length) return null
  const descriptor = buffer[offset]!
  offset += 1
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const reserved = (descriptor >> 3) & 1
  const checksumFlag = (descriptor >> 2) & 1
  const dictIdFlag = descriptor & 3
  if (reserved !== 0) throw new Error('reserved zstd frame header bit is set')
  if (singleSegment === 0) offset += 1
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
    if (blockType === 3) throw new Error('reserved zstd block type')
    if (blockSize > BLOCK_MAX_BYTES) throw new Error('zstd block size out of range')
    const payload = blockType === 1 ? 1 : blockSize
    if (offset + payload > buffer.length) return null
    offset += payload
  }
  if (checksumFlag === 1) {
    if (offset + 4 > buffer.length) return null
    offset += 4
  }
  return offset
}

/** Decompress the first complete frame (the header frame), or null when the
 *  buffer does not contain one yet. */
export function decodeFirstZstdFrame(buffer: Buffer): Buffer | null {
  const end = frameEndAt(buffer, 0)
  return end === null ? null : zstdDecompressSync(buffer.subarray(0, end))
}

/** Decode every complete frame; an incomplete final frame (torn tail) is
 *  ignored. Throws on malformed framing or a corrupt complete frame. */
export function decodeZstdLogBuffer(buffer: Buffer): { text: string; torn: boolean } {
  const payloads: Buffer[] = []
  let offset = 0
  while (offset < buffer.length) {
    const end = frameEndAt(buffer, offset)
    if (end === null) return { text: Buffer.concat(payloads).toString('utf8'), torn: true }
    payloads.push(zstdDecompressSync(buffer.subarray(offset, end)))
    offset = end
  }
  return { text: Buffer.concat(payloads).toString('utf8'), torn: false }
}
