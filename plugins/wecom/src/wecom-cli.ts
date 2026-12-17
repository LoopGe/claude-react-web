// Managed WeCom CLI binary: pinned platform package download, tarball
// extraction, integrity verification, and atomic cache publication.
//
// The plugin process is trusted in-process code (model B); this module keeps
// the binary download reproducible and bounded without adding host deps.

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

export const WECOM_CLI_VERSION = '1.3.6'

/** npm dist.integrity (sha512 base64) for each published platform package. */
export const WECOM_CLI_INTEGRITY: Readonly<Record<string, string>> = {
  'win32-x64': 'sha512-QsSpK03NGYSn3tksmVH/0FOv42aJJ3t1VVn3qvrUI5Uyvd7ac5i0fTPUmRFMOP7ZbJ4TWDvZoXxJTzMRZ08yHQ==',
  'darwin-arm64': 'sha512-fy5vx9bAld21h5k0DUldWmqqpwiWX5k1wWrBPWAgHAoky9xYsGaSbWRbPmSotSckrwC/oRcmgC0qdlBxgiNpVQ==',
  'darwin-x64': 'sha512-z6tp3dppyvWA1nrBlPZTLxui93tJyEYqQq+tJwBDFACuvpmNqXNMT0enUqW8Qv6kS588g+MV6pvS4xeAl8B23A==',
  'linux-x64': 'sha512-we4fXu8qqxTGRi8EZTfK5fCuYozBuhpsEDwcMzm40GjLOO9Ay3tlR3EnUvllcuM1mbwC26bchfoIfG6TvgKhXA==',
  'linux-arm64': 'sha512-AJZVqdCLtIP23e4cRKXyBW4TblmYijw7Yz4YvGRzAdw7AOfixLWwYUAZBRJx0ep2mq4H8RFZrvNEGbGBNXKPeg==',
}

const DEFAULT_REGISTRIES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
const MAX_TAR_BYTES = 128 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 120_000

export interface WecomCliOptions {
  /** Plugin data dir (`ctx.dataDir`). */
  dataDir: string
  signal?: AbortSignal
  platform?: NodeJS.Platform
  arch?: string
  fetchImpl?: typeof fetch
  log?: { warn(message: string): void }
}

export function wecomExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'wecom-cli.exe' : 'wecom-cli'
}

export function wecomCliInstallDir(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(dataDir, `wecom-cli-${WECOM_CLI_VERSION}-${platform}-${arch}`)
}

export function wecomCliExecutablePath(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(wecomCliInstallDir(dataDir, platform, arch), 'bin', wecomExecutableName(platform))
}

export function isWecomCliInstalled(executable: string): boolean {
  try {
    const stat = statSync(executable)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

/** Ensure the pinned WeCom CLI binary is in the plugin cache; returns its
 *  absolute executable path. */
export async function ensureWecomCli(opts: WecomCliOptions): Promise<string> {
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  const key = `${platform}-${arch}`
  const integrity = WECOM_CLI_INTEGRITY[key]
  if (!integrity) throw new Error(`wecom: unsupported platform ${key}`)

  const dir = wecomCliInstallDir(opts.dataDir, platform, arch)
  const executable = join(dir, 'bin', wecomExecutableName(platform))
  if (isWecomCliInstalled(executable)) return executable

  const tarballName = `cli-${key}-${WECOM_CLI_VERSION}.tgz`
  const packagePath = `@wecom/cli-${key}/-/${tarballName}`
  let lastError: unknown
  for (const registry of candidateRegistries()) {
    if (opts.signal?.aborted) throw new Error('wecom: download aborted')
    const url = `${registry}/${packagePath}`
    try {
      const buffer = await downloadBuffer(url, opts.signal, opts.fetchImpl)
      verifyIntegrity(buffer, integrity, key)
      const files = extractNpmTarball(buffer)
      const binary = files.get(`bin/${wecomExecutableName(platform)}`)
      if (!binary || binary.length === 0) {
        throw new Error(`wecom: ${tarballName} holds no ${wecomExecutableName(platform)}`)
      }
      publishBinary(opts.dataDir, dir, executable, binary)
      return executable
    } catch (err) {
      if (opts.signal?.aborted) throw new Error('wecom: download aborted')
      lastError = err
      opts.log?.warn(`wecom: download from ${new URL(registry).host} failed: ${(err as Error).message}`)
    }
  }
  throw new Error(`wecom: could not download wecom-cli ${WECOM_CLI_VERSION} for ${key}: ${(lastError as Error)?.message ?? 'no registry succeeded'}`)
}

function candidateRegistries(): string[] {
  const candidates: string[] = []
  const envRegistry = process.env.npm_config_registry?.trim()
  if (envRegistry) candidates.push(envRegistry)
  candidates.push(...DEFAULT_REGISTRIES)
  const usable: string[] = []
  for (const raw of candidates) {
    try {
      const url = new URL(raw)
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) continue
      const value = url.toString().replace(/\/+$/, '')
      if (!usable.includes(value)) usable.push(value)
    } catch {
      // Ignore malformed env configuration; fall back to the public registries.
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
    const declared = Number(response.headers.get('content-length') ?? Number.NaN)
    if (Number.isFinite(declared) && declared > MAX_PACKAGE_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error('package exceeds the 64 MiB limit')
    }
    const data = Buffer.from(await response.arrayBuffer())
    if (data.length > MAX_PACKAGE_BYTES) throw new Error('package exceeds the 64 MiB limit')
    return data
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onAbort)
  }
}

function verifyIntegrity(buffer: Buffer, expected: string, label: string): void {
  const actual = `sha512-${createHash('sha512').update(buffer).digest('base64')}`
  if (actual !== expected) {
    throw new Error(`integrity mismatch for @wecom/cli-${label}@${WECOM_CLI_VERSION}`)
  }
}

function publishBinary(dataDir: string, dir: string, executable: string, binary: Buffer): void {
  mkdirSync(dataDir, { recursive: true })
  const staging = join(dataDir, `.wecom-cli-${randomBytes(6).toString('hex')}`)
  try {
    mkdirSync(join(staging, 'bin'), { recursive: true })
    const staged = join(staging, 'bin', basename(executable))
    writeFileSync(staged, binary, { mode: 0o755 })
    try { chmodSync(staged, 0o755) } catch { /* Windows: no POSIX modes */ }
    if (existsSync(dir) && !isWecomCliInstalled(executable)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    }
    try {
      renameSync(staging, dir)
    } catch (err) {
      if (!isWecomCliInstalled(executable)) throw err
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
  }
  if (!isWecomCliInstalled(executable)) throw new Error('wecom: executable missing after extraction')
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

/** Extract regular files from an npm package tarball, stripping its single
 *  top-level `package/` directory. Directories are skipped; links and unsafe
 *  paths are rejected. */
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
