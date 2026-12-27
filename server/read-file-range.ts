// Read a byte range of a file without loading the prefix.
//
// History caches refresh on append by parsing only bytes past the last
// complete line. readFile + subarray paid for the whole transcript on every
// refresh (and again for any other reader of the same file); open + stat +
// positioned read pays only for the appended suffix.
//
// The caller owns freshness semantics: `stat` is the fstat of the exact
// handle the bytes came from, so it is at least as fresh as any earlier
// path stat and safe to store as the cache entry's new freshness key.

import { open } from 'node:fs/promises'

export interface FileRangeRead {
  /** Bytes actually read, starting at `startByte`. Short when the file is
   *  smaller than `startByte` or shrank between open and read. */
  buffer: Buffer
  size: number
  mtimeMs: number
}

export async function readFileRange(
  path: string,
  startByte: number,
  endByte?: number,
): Promise<FileRangeRead> {
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    const stat = { size: info.size, mtimeMs: info.mtimeMs }
    if (startByte >= info.size) return { buffer: Buffer.alloc(0), ...stat }
    const end = endByte === undefined ? info.size : Math.min(endByte, info.size)
    const length = end - startByte
    if (length <= 0) return { buffer: Buffer.alloc(0), ...stat }
    const buffer = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, startByte + offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return { buffer: offset === length ? buffer : buffer.subarray(0, offset), ...stat }
  } finally {
    await handle.close()
  }
}
