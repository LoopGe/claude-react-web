import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ZstdFrameError,
  decodeFirstZstdFrameSync,
  decodeZstdFrames,
  decodeZstdFramesSync,
  encodeZstdFrameSync,
  encodeZstdTextFramesSync,
  iterateZstdFramePayloads,
  scanZstdFrames,
  splitTextLines,
  groupLinesIntoFramePayloads,
  encodeZstdPayloadsSync,
} from './zstd.js'

const lines = (n: number): string => Array.from({ length: n }, (_, i) => JSON.stringify({ seq: i, text: `line-${i}` }) + '\n').join('')

describe('zstd frame codec', () => {
  it('round-trips concatenated frames and reports frame boundaries', () => {
    const header = JSON.stringify({ type: 'session/header', v: 3 }) + '\n'
    const text = header + lines(5)
    const encoded = encodeZstdTextFramesSync(text, { headerFirst: true })
    const scan = scanZstdFrames(encoded)
    expect(scan.tornStart).toBeNull()
    expect(scan.frames).toHaveLength(2)
    const decoded = decodeZstdFramesSync(encoded)
    expect(decoded.text).toBe(text)
    expect(decoded.frames).toBe(2)
    expect(decoded.completeBytes).toBe(encoded.length)
    expect(decoded.totalBytes).toBe(encoded.length)
    expect(decoded.tornStart).toBeNull()
    expect(Buffer.from(decodeFirstZstdFrameSync(encoded) ?? []).toString('utf8')).toBe(header)
  })

  it('async decode matches sync decode', async () => {
    const text = lines(3)
    const encoded = encodeZstdPayloadsSync(groupLinesIntoFramePayloads(splitTextLines(text), 40))
    expect(scanZstdFrames(encoded).frames.length).toBeGreaterThan(1)
    const sync = decodeZstdFramesSync(encoded)
    const asyncResult = await decodeZstdFrames(encoded)
    expect(asyncResult).toEqual(sync)
    expect(asyncResult.text).toBe(text)
  })

  it('splits line groups at the plaintext cap but keeps a large line whole', () => {
    const big = 'x'.repeat(100) + '\n'
    const payloads = groupLinesIntoFramePayloads(splitTextLines(big + 'a\nb\n'), 12)
    expect(payloads.map((p) => p.toString('utf8'))).toEqual([big, 'a\nb\n'])
  })

  it('treats every truncation inside the final frame as a torn tail', () => {
    const first = encodeZstdFrameSync('{"a":1}\n')
    const second = encodeZstdFrameSync('{"b":2}\n{"c":3}\n')
    const full = Buffer.concat([first, second])
    for (let cut = 1; cut < second.length; cut++) {
      const truncated = full.subarray(0, first.length + cut)
      const decoded = decodeZstdFramesSync(truncated)
      expect(decoded.text).toBe('{"a":1}\n')
      expect(decoded.completeBytes).toBe(first.length)
      expect(decoded.totalBytes).toBe(truncated.length)
      expect(decoded.tornStart).toBe(first.length)
    }
  })

  it('treats a truncated first frame as torn with no complete bytes', () => {
    const frame = encodeZstdFrameSync('{"a":1}\n')
    const decoded = decodeZstdFramesSync(frame.subarray(0, frame.length - 1))
    expect(decoded.text).toBe('')
    expect(decoded.completeBytes).toBe(0)
    expect(decoded.tornStart).toBe(0)
  })

  it('rejects corrupt complete frames and invalid magic/block structure', () => {
    const frame = Buffer.from(encodeZstdFrameSync('{"a":1}\n'))
    frame[frame.length - 1] = frame[frame.length - 1]! ^ 0xff // checksum trailer
    expect(() => decodeZstdFramesSync(frame)).toThrow(ZstdFrameError)
    expect(() => scanZstdFrames(Buffer.from([1, 2, 3, 4, 5]))).toThrow(/magic/)
    const reservedBlock = Buffer.concat([
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
      Buffer.from([0x20, 0x01]), // single-segment descriptor + 1-byte FCS
      Buffer.from([0x07, 0x00, 0x00]), // last block, type 3 (reserved)
    ])
    expect(() => scanZstdFrames(reservedBlock)).toThrow(/block type/)
  })

  it('streams frame payloads from a file and stops at a torn tail', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zstd-frames-'))
    try {
      const path = join(dir, 'log.zstd')
      const a = encodeZstdFrameSync('one\n')
      const b = encodeZstdFrameSync('two\n')
      await writeFile(path, Buffer.concat([a, b, encodeZstdFrameSync('three\n').subarray(0, 5)]))
      const out: string[] = []
      for await (const payload of iterateZstdFramePayloads(path)) out.push(payload.toString('utf8'))
      expect(out).toEqual(['one\n', 'two\n'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
