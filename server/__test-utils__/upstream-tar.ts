import { gzipSync } from 'node:zlib'

export interface TestTarEntry {
  path: string
  content?: string | Buffer
  /** '0' file (default) | '5' dir | '2' symlink | 'x' pax | 'L' GNU longname */
  type?: '0' | '5' | '2' | 'x' | 'L'
  linkname?: string
  /** Emit a pax extended header overriding the path (>100 chars). */
  paxPath?: string
  /** Emit a GNU longname header overriding the path. */
  longName?: string
}

function writeString(buf: Buffer, offset: number, length: number, value: string): void {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length > length) throw new Error(`tar field too long: ${value}`)
  bytes.copy(buf, offset)
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0')
  writeString(buf, offset, length - 1, text)
  buf[offset + length - 1] = 0
}

function header(entry: TestTarEntry, dataLength: number): Buffer {
  const buf = Buffer.alloc(512)
  writeString(buf, 0, 100, entry.path)
  writeOctal(buf, 100, 8, entry.type === '5' ? 0o755 : 0o644)
  writeOctal(buf, 108, 8, 0)
  writeOctal(buf, 116, 8, 0)
  writeOctal(buf, 124, 12, dataLength)
  writeOctal(buf, 136, 12, 1_700_000_000)
  buf.fill(0x20, 148, 156)
  writeString(buf, 156, 1, entry.type ?? '0')
  if (entry.linkname) writeString(buf, 157, 100, entry.linkname)
  writeString(buf, 257, 6, 'ustar\0')
  writeString(buf, 263, 2, '00')
  let sum = 0
  for (const byte of buf) sum += byte
  writeString(buf, 148, 6, sum.toString(8).padStart(6, '0'))
  buf[154] = 0
  buf[155] = 0x20
  return buf
}

function padded(data: Buffer): Buffer {
  const remainder = data.length % 512
  if (remainder === 0) return data
  return Buffer.concat([data, Buffer.alloc(512 - remainder)])
}

function paxRecord(key: string, value: string): Buffer {
  const rest = ` ${key}=${value}\n`
  let len = Buffer.byteLength(rest, 'utf8') + 1
  while (String(len).length + Buffer.byteLength(rest, 'utf8') !== len) {
    len = String(len).length + Buffer.byteLength(rest, 'utf8')
  }
  return Buffer.from(`${len}${rest}`, 'utf8')
}

export function buildTarGz(entries: readonly TestTarEntry[]): Buffer {
  const parts: Buffer[] = []
  for (const entry of entries) {
    if (entry.paxPath !== undefined) {
      const data = paxRecord('path', entry.paxPath)
      parts.push(header({ path: 'PaxHeaders/entry', type: 'x' }, data.length), padded(data))
    }
    if (entry.longName !== undefined) {
      const data = Buffer.from(`${entry.longName}\0`, 'utf8')
      parts.push(header({ path: '././@LongLink', type: 'L' }, data.length), padded(data))
    }
    const data = entry.type === '5' || entry.type === '2'
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? '', 'utf8')
    parts.push(header(entry, data.length), padded(data))
  }
  parts.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(parts))
}
