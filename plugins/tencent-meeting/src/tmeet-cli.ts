// Managed Tencent Meeting CLI: pinned @tencentcloud/tmeet tarball download,
// safe extraction, integrity verification, and atomic cache publication.

import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

export const TMEET_VERSION = '1.1.4'
export const TMEET_INTEGRITY = 'sha512-VyZkRpLy884NWrEumqqkQnO/6Nk5yHT6iHmyPzRwh0zMLMUhQQ24o5CXkV2QATRgTsVqptA3LCK7mx6SpbsPxQ=='
export const TMEET_PLATFORM_FILES: Readonly<Record<string, string>> = {
  'win32-x64': 'tmeet-Windows-x86_64.exe',
  'darwin-x64': 'tmeet-macOS-Intel',
  'darwin-arm64': 'tmeet-macOS-AppleSilicon',
  'linux-x64': 'tmeet-Linux-x86_64',
  'linux-arm64': 'tmeet-Linux-ARM64',
}

const REGISTRIES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
const MAX_TAR_BYTES = 256 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 120_000

export interface TmeetCliOptions {
  dataDir: string
  signal?: AbortSignal
  platform?: NodeJS.Platform
  arch?: string
  fetchImpl?: typeof fetch
  log?: { warn(message: string): void }
}

export function tmeetCliInstallDir(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(dataDir, `tmeet-${TMEET_VERSION}-${platform}-${arch}`)
}

export function tmeetCliExecutablePath(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const file = TMEET_PLATFORM_FILES[`${platform}-${arch}`]
  if (!file) throw new Error(`tencent-meeting: unsupported platform ${platform}-${arch}`)
  return join(tmeetCliInstallDir(dataDir, platform, arch), 'dist', file)
}

export function isTmeetCliInstalled(executable: string): boolean {
  try {
    const stat = statSync(executable)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

export async function ensureTmeetCli(opts: TmeetCliOptions): Promise<string> {
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  const key = `${platform}-${arch}`
  const file = TMEET_PLATFORM_FILES[key]
  if (!file) throw new Error(`tencent-meeting: unsupported platform ${key}`)
  const dir = tmeetCliInstallDir(opts.dataDir, platform, arch)
  const executable = join(dir, 'dist', file)
  if (isTmeetCliInstalled(executable)) return executable

  const tarballName = `tmeet-${TMEET_VERSION}.tgz`
  const packagePath = `@tencentcloud/tmeet/-/${tarballName}`
  let lastError: unknown
  for (const registry of candidateRegistries()) {
    if (opts.signal?.aborted) throw new Error('tencent-meeting: download aborted')
    try {
      const buffer = await downloadBuffer(`${registry}/${packagePath}`, opts.signal, opts.fetchImpl)
      const actual = `sha512-${createHash('sha512').update(buffer).digest('base64')}`
      if (actual !== TMEET_INTEGRITY) {
        throw new Error(`integrity mismatch for @tencentcloud/tmeet@${TMEET_VERSION}`)
      }
      const files = extractNpmTarball(buffer)
      const binary = files.get(`dist/${file}`)
      if (!binary || binary.length === 0) throw new Error(`tencent-meeting: ${tarballName} holds no ${file}`)
      publishBinary(opts.dataDir, dir, 'dist', file, binary)
      return executable
    } catch (err) {
      if (opts.signal?.aborted) throw new Error('tencent-meeting: download aborted')
      lastError = err
      opts.log?.warn(`tencent-meeting: download from ${new URL(registry).host} failed: ${(err as Error).message}`)
    }
  }
  throw new Error(`tencent-meeting: could not download @tencentcloud/tmeet@${TMEET_VERSION}: ${(lastError as Error)?.message ?? 'no registry succeeded'}`)
}

function candidateRegistries(): string[] {
  const candidates: string[] = []
  const envRegistry = process.env.npm_config_registry?.trim()
  if (envRegistry) candidates.push(envRegistry)
  candidates.push(...REGISTRIES)
  const usable: string[] = []
  for (const raw of candidates) {
    try {
      const url = new URL(raw)
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) continue
      const value = url.toString().replace(/\/+$/, '')
      if (!usable.includes(value)) usable.push(value)
    } catch {
      // Ignore malformed env configuration.
    }
  }
  return usable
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
    const data = Buffer.from(await response.arrayBuffer())
    if (data.length > MAX_PACKAGE_BYTES) throw new Error('package exceeds the 64 MiB limit')
    return data
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onAbort)
  }
}

function publishBinary(dataDir: string, dir: string, subdir: string, fileName: string, binary: Buffer): void {
  mkdirSync(dataDir, { recursive: true })
  const staging = join(dataDir, `.tmeet-${randomBytes(6).toString('hex')}`)
  try {
    mkdirSync(join(staging, subdir), { recursive: true })
    const staged = join(staging, subdir, basename(fileName))
    writeFileSync(staged, binary, { mode: 0o755 })
    try { chmodSync(staged, 0o755) } catch { /* Windows: no POSIX modes */ }
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    try {
      renameSync(staging, dir)
    } catch (err) {
      if (!isTmeetCliInstalled(join(dir, subdir, basename(fileName)))) throw err
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
  }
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

function safeRelativePath(raw: string): string {
  if (!raw || raw.startsWith('/') || raw.includes('\\')) throw new Error(`unsafe tar path ${JSON.stringify(raw)}`)
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') throw new Error(`unsafe tar path ${JSON.stringify(raw)}`)
  }
  return segments.join('/')
}

export function extractNpmTarball(tgz: Buffer): Map<string, Buffer> {
  let tar: Buffer
  try {
    tar = gunzipSync(tgz, { maxOutputLength: MAX_TAR_BYTES })
  } catch (err) {
    throw new Error(`invalid gzip package: ${(err as Error).message}`)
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
    if (offset + size > tar.length) throw new Error('truncated tar package')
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
    const safe = safeRelativePath(rawPath)
    const slash = safe.indexOf('/')
    if (slash === -1) continue
    const path = safe.slice(slash + 1)
    if (path) files.set(path, Buffer.from(data))
  }
  return files
}
