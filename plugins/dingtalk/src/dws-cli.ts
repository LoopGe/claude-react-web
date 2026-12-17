// Managed DingTalk CLI (dws): pinned release archive download with exact size
// and SHA-256 checks, zip / tar.gz extraction, and atomic cache publication.

import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { gunzipSync, inflateRawSync } from 'node:zlib'

export const DWS_VERSION = '1.0.71'

export interface DwsArchive {
  name: string
  bytes: number
  sha256: string
}

const ARCHIVES: Readonly<Record<string, DwsArchive>> = {
  'darwin-arm64': { name: 'dws-darwin-arm64.tar.gz', bytes: 18_407_054, sha256: '9f6a33341bdcdeace1110c5067c0f54ab059037e26fd8b15258ce307c4ac7897' },
  'darwin-x64': { name: 'dws-darwin-amd64.tar.gz', bytes: 20_214_958, sha256: '15bdb5c6367ee4d61081d5162a2973e954193a6671f65596d16606ae72289796' },
  'linux-arm64': { name: 'dws-linux-arm64.tar.gz', bytes: 19_480_268, sha256: '615b8d5eea72961b008b4b5cbc7c734c6ef88e5d4615e0320deba067cd48d851' },
  'linux-x64': { name: 'dws-linux-amd64.tar.gz', bytes: 20_762_076, sha256: '5fbd26ca9861cefef071b02c0bde05826abb9bc48226bc4644d8f6d3d34dce2f' },
  'win32-x64': { name: 'dws-windows-amd64.zip', bytes: 25_966_350, sha256: '8d9e0f00d7f58104bbf523bde55fa3517086b1396ce3412d4a6b86ddb895bd56' },
}

const SKILLS: DwsArchive = {
  name: 'dws-skills.zip',
  bytes: 3_656_376,
  sha256: '34957be184831f82ef6419e7ca95c1279155b358ee013e6b42c19c38263228c4',
}

const RELEASE_PREFIXES = [
  'https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download',
  'https://gitee.com/dingtalk-real-ai/dingtalk-workspace-cli/releases/download',
]

const MAX_UNZIPPED_BYTES = 256 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 300_000

export interface DwsCliOptions {
  dataDir: string
  signal?: AbortSignal
  platform?: NodeJS.Platform
  arch?: string
  fetchImpl?: typeof fetch
  log?: { warn(message: string): void }
}

export function dwsExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'dws.exe' : 'dws'
}

export function dwsReleaseDir(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(dataDir, `dws-${DWS_VERSION}-${platform}-${arch}`)
}

export function dwsExecutablePath(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(dwsReleaseDir(dataDir, platform, arch), dwsExecutableName(platform))
}

export function dwsSkillRoot(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(dataDir, `dws-skill-${DWS_VERSION}-${platform}-${arch}`)
}

export function isDwsExecutableInstalled(executable: string): boolean {
  try {
    const stat = statSync(executable)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

export function isDwsSkillsInstalled(skillRoot: string): boolean {
  try {
    const guides = join(skillRoot, 'guides')
    if (!statSync(guides).isDirectory()) return false
    return readdirSync(guides).some((entry) => entry !== 'LICENSE' && entry !== 'NOTICE')
  } catch {
    return false
  }
}

export async function ensureDwsExecutable(opts: DwsCliOptions): Promise<string> {
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  const key = `${platform}-${arch}`
  const archive = ARCHIVES[key]
  if (!archive) throw new Error(`dingtalk: dws ${DWS_VERSION} has no release archive for ${key}`)
  const dir = dwsReleaseDir(opts.dataDir, platform, arch)
  const executable = join(dir, dwsExecutableName(platform))
  if (isDwsExecutableInstalled(executable)) return executable

  const data = await downloadAsset(archive, opts)
  const fileName = dwsExecutableName(platform)
  let binary: Buffer | undefined
  if (archive.name.endsWith('.zip')) {
    binary = extractZip(data).get(fileName)
  } else {
    const files = extractTarGzFiles(data)
    binary = files.get(fileName) ?? [...files.entries()].find(([path]) => basename(path) === fileName)?.[1]
  }
  if (!binary || binary.length === 0) throw new Error(`dingtalk: ${archive.name} holds no ${fileName}`)
  publishExecutable(opts.dataDir, dir, executable, binary)
  return executable
}

export async function ensureDwsSkills(opts: DwsCliOptions): Promise<string> {
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  const root = dwsSkillRoot(opts.dataDir, platform, arch)
  if (isDwsSkillsInstalled(root)) return root
  const data = await downloadAsset(SKILLS, opts)
  const entries = extractZip(data)
  const files = new Map<string, Buffer>()
  for (const [name, content] of entries) {
    if (!/^(?:multi\/.+|LICENSE|NOTICE)$/u.test(name)) continue
    const relative = name.replace(/^multi\//u, '')
    const safe = safeRelativePath(relative)
    files.set(join('guides', ...safe.split('/')), content)
  }
  if (files.size === 0) throw new Error('dingtalk: dws-skills.zip holds no guides')
  publishSkillRoot(opts.dataDir, root, files)
  return root
}

async function downloadAsset(asset: DwsArchive, opts: DwsCliOptions): Promise<Buffer> {
  let lastError: unknown
  for (const prefix of RELEASE_PREFIXES) {
    if (opts.signal?.aborted) throw new Error('dingtalk: download aborted')
    const url = `${prefix.replace(/\/+$/u, '')}/v${DWS_VERSION}/${asset.name}`
    try {
      const data = await downloadBuffer(url, opts.signal, opts.fetchImpl)
      if (data.length !== asset.bytes) throw new Error(`expected ${asset.bytes} bytes, got ${data.length}`)
      const actual = createHash('sha256').update(data).digest('hex')
      if (actual !== asset.sha256) throw new Error(`checksum mismatch for ${asset.name}`)
      return data
    } catch (err) {
      if (opts.signal?.aborted) throw new Error('dingtalk: download aborted')
      lastError = err
      let host = prefix
      try { host = new URL(prefix).host } catch { /* keep raw prefix */ }
      opts.log?.warn(`dingtalk: download of ${asset.name} from ${host} failed: ${(err as Error).message}`)
    }
  }
  throw new Error(`dingtalk: could not download ${asset.name} of dws ${DWS_VERSION}: ${(lastError as Error)?.message ?? 'no release URL succeeded'}`)
}

async function downloadBuffer(url: string, parentSignal: AbortSignal | undefined, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  const controller = new AbortController()
  const onAbort = (): void => { controller.abort() }
  parentSignal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => { controller.abort() }, DOWNLOAD_TIMEOUT_MS)
  timer.unref?.()
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`HTTP ${response.status}`)
    }
    const declared = response.headers.get('content-length')
    if (declared !== null && Number(declared) > MAX_UNZIPPED_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error('release archive exceeds the size limit')
    }
    const data = Buffer.from(await response.arrayBuffer())
    if (data.length > MAX_UNZIPPED_BYTES) throw new Error('release archive exceeds the size limit')
    return data
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onAbort)
  }
}

function publishExecutable(dataDir: string, dir: string, executable: string, binary: Buffer): void {
  mkdirSync(dataDir, { recursive: true })
  const staging = join(dataDir, `.dws-${randomBytes(6).toString('hex')}`)
  try {
    mkdirSync(staging, { recursive: true })
    const staged = join(staging, basename(executable))
    writeFileSync(staged, binary, { mode: 0o755 })
    try { chmodSync(staged, 0o755) } catch { /* Windows: no POSIX modes */ }
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    try {
      renameSync(staging, dir)
    } catch (err) {
      if (!isDwsExecutableInstalled(executable)) throw err
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
  }
  if (!isDwsExecutableInstalled(executable)) throw new Error('dingtalk: dws executable missing after extraction')
}

function publishSkillRoot(dataDir: string, root: string, files: Map<string, Buffer>): void {
  mkdirSync(dataDir, { recursive: true })
  const staging = join(dataDir, `.dws-skill-${randomBytes(6).toString('hex')}`)
  try {
    for (const [relative, data] of files) {
      const target = join(staging, relative)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, data)
    }
    if (existsSync(root)) rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    try {
      renameSync(staging, root)
    } catch (err) {
      if (!isDwsSkillsInstalled(root)) throw err
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
  }
}

function safeRelativePath(raw: string): string {
  if (!raw || raw.startsWith('/') || raw.includes('\\')) throw new Error(`unsafe archive path ${JSON.stringify(raw)}`)
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') throw new Error(`unsafe archive path ${JSON.stringify(raw)}`)
  }
  return segments.join('/')
}

/** Minimal ZIP extractor for release archives: stored/deflate entries, no
 *  encryption or ZIP64. Paths are validated; directories are skipped. */
export function extractZip(zip: Buffer): Map<string, Buffer> {
  if (zip.length < 22) throw new Error('invalid zip archive')
  let eocd = -1
  const min = Math.max(0, zip.length - 65_557)
  for (let i = zip.length - 22; i >= min; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd === -1) throw new Error('invalid zip archive: missing central directory')
  const entries = zip.readUInt16LE(eocd + 10)
  const cdOffset = zip.readUInt32LE(eocd + 16)
  if (entries === 0xffff || cdOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported')
  const files = new Map<string, Buffer>()
  let total = 0
  let offset = cdOffset
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('invalid zip central directory entry')
    }
    const method = zip.readUInt16LE(offset + 10)
    const compressedSize = zip.readUInt32LE(offset + 20)
    const uncompressedSize = zip.readUInt32LE(offset + 24)
    const nameLength = zip.readUInt16LE(offset + 28)
    const extraLength = zip.readUInt16LE(offset + 30)
    const commentLength = zip.readUInt16LE(offset + 32)
    const localOffset = zip.readUInt32LE(offset + 42)
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    offset += 46 + nameLength + extraLength + commentLength
    if (name.endsWith('/')) continue
    const safe = safeRelativePath(name)
    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('invalid zip local header')
    }
    const localNameLength = zip.readUInt16LE(localOffset + 26)
    const localExtraLength = zip.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (dataStart + compressedSize > zip.length) throw new Error('truncated zip entry')
    const raw = zip.subarray(dataStart, dataStart + compressedSize)
    let data: Buffer
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: MAX_UNZIPPED_BYTES })
    else throw new Error(`unsupported zip compression method ${method}`)
    if (uncompressedSize > 0 && data.length !== uncompressedSize) throw new Error('zip entry size mismatch')
    total += data.length
    if (total > MAX_UNZIPPED_BYTES) throw new Error('zip archive exceeds the size limit')
    files.set(safe, data)
  }
  return files
}

export function extractTarGzFiles(tgz: Buffer): Map<string, Buffer> {
  let tar: Buffer
  try {
    tar = gunzipSync(tgz, { maxOutputLength: MAX_UNZIPPED_BYTES })
  } catch (err) {
    throw new Error(`invalid gzip archive: ${(err as Error).message}`)
  }
  const files = new Map<string, Buffer>()
  let offset = 0
  let longName: string | null = null
  let paxPath: string | null = null
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512)
    offset += 512
    if (block.every((byte) => byte === 0)) break
    const size = parseOctal(block, 124, 12)
    const type = String.fromCharCode(block[156] === 0 ? 0x30 : block[156])
    if (offset + size > tar.length) throw new Error('truncated tar archive')
    const data = tar.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512
    if (type === 'L') { longName = data.toString('utf8').replace(/\0+$/, ''); continue }
    if (type === 'x' || type === 'g') {
      const path = parsePaxPath(data)
      if (type === 'x' && path) paxPath = path
      continue
    }
    if (type === 'K') continue
    const prefix = cString(block, 345, 155)
    const baseName = cString(block, 0, 100)
    const rawPath = paxPath ?? longName ?? (prefix ? `${prefix}/${baseName}` : baseName)
    paxPath = null
    longName = null
    const isDir = type === '5' || rawPath.endsWith('/')
    if (!isDir && type !== '0') throw new Error(`unsupported tar entry type ${JSON.stringify(type)}`)
    if (isDir) continue
    files.set(safeRelativePath(rawPath), Buffer.from(data))
  }
  return files
}

function cString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length)
  const zero = slice.indexOf(0)
  return slice.subarray(0, zero === -1 ? undefined : zero).toString('utf8')
}

function parseOctal(buf: Buffer, start: number, length: number): number {
  const raw = buf.subarray(start, start + length)
  if ((raw[0] & 0x80) !== 0) throw new Error('unsupported base-256 tar size')
  const text = cString(buf, start, length).trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw new Error(`invalid tar size ${JSON.stringify(text)}`)
  return Number.parseInt(text, 8)
}

function parsePaxPath(data: Buffer): string | undefined {
  let offset = 0
  let path: string | undefined
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) break
    const length = Number.parseInt(data.subarray(offset, space).toString('utf8'), 10)
    if (!Number.isFinite(length) || length <= 0 || offset + length > data.length) break
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8')
    const eq = record.indexOf('=')
    if (eq !== -1 && record.slice(0, eq) === 'path') path = record.slice(eq + 1)
    offset += length
  }
  return path
}
