// Managed Lark/Feishu CLI: pinned @larksuite/cli package download, safe
// extraction, integrity verification, and the package's own checksum-verified
// binary installer.

import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'

export const LARK_CLI_VERSION = '1.0.101'
export const LARK_CLI_INTEGRITY = 'sha512-TmSw0UtsF4+JorLpTBoqZFU7JjhQwJYptCBHDI4H2zw+RnU0i/8c3Sbqkoudm5qIWXBxlkTQSH8ILOSr+26RgA=='

const REGISTRIES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024
const MAX_TAR_BYTES = 128 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 120_000

export interface LarkCliOptions {
  dataDir: string
  signal?: AbortSignal
  platform?: NodeJS.Platform
  arch?: string
  fetchImpl?: typeof fetch
  log?: { warn(message: string): void }
}

export function larkExecutableName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'
}

export function larkCliInstallDir(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(dataDir, `lark-cli-${LARK_CLI_VERSION}-${platform}-${arch}`)
}

export function larkCliExecutablePath(dataDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return join(larkCliInstallDir(dataDir, platform, arch), 'bin', larkExecutableName(platform))
}

export function isLarkCliInstalled(executable: string): boolean {
  try {
    const stat = statSync(executable)
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

/** Ensure the pinned Lark CLI binary is installed in the plugin cache. */
export async function ensureLarkCli(opts: LarkCliOptions): Promise<string> {
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  const dir = larkCliInstallDir(opts.dataDir, platform, arch)
  const executable = join(dir, 'bin', larkExecutableName(platform))
  if (isLarkCliInstalled(executable)) return executable

  if (!existsSync(join(dir, 'scripts', 'install.js')) || !existsSync(join(dir, 'checksums.txt')) || !existsSync(join(dir, 'package.json'))) {
    await downloadAndExtractPackage(opts, dir)
  }
  if (isLarkCliInstalled(executable)) return executable
  if (opts.signal?.aborted) throw new Error('feishu: install aborted')
  await runInstaller(join(dir, 'scripts', 'install.js'), dir, opts.signal)
  if (!isLarkCliInstalled(executable)) throw new Error('feishu: lark-cli installer left no executable')
  return executable
}

async function downloadAndExtractPackage(opts: LarkCliOptions, dir: string): Promise<void> {
  const tarballName = `cli-${LARK_CLI_VERSION}.tgz`
  const packagePath = `@larksuite/cli/-/${tarballName}`
  let lastError: unknown
  for (const registry of candidateRegistries()) {
    if (opts.signal?.aborted) throw new Error('feishu: download aborted')
    try {
      const buffer = await downloadBuffer(`${registry}/${packagePath}`, opts.signal, opts.fetchImpl)
      const actual = `sha512-${createHash('sha512').update(buffer).digest('base64')}`
      if (actual !== LARK_CLI_INTEGRITY) {
        throw new Error(`integrity mismatch for @larksuite/cli@${LARK_CLI_VERSION}`)
      }
      const files = extractNpmTarball(buffer)
      publishPackage(opts.dataDir, dir, files)
      return
    } catch (err) {
      if (opts.signal?.aborted) throw new Error('feishu: download aborted')
      lastError = err
      opts.log?.warn(`feishu: download from ${new URL(registry).host} failed: ${(err as Error).message}`)
    }
  }
  throw new Error(`feishu: could not download @larksuite/cli@${LARK_CLI_VERSION}: ${(lastError as Error)?.message ?? 'no registry succeeded'}`)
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

function publishPackage(dataDir: string, dir: string, files: Map<string, Buffer>): void {
  mkdirSync(dataDir, { recursive: true })
  const staging = join(dataDir, `.lark-cli-${randomBytes(6).toString('hex')}`)
  try {
    for (const [relative, data] of files) {
      const target = join(staging, relative)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, data)
    }
    if (existsSync(dir)) {
      if (existsSync(join(dir, 'scripts', 'install.js')) && existsSync(join(dir, 'checksums.txt')) && existsSync(join(dir, 'package.json'))) return
      rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    }
    try {
      renameSync(staging, dir)
    } catch (err) {
      if (!existsSync(join(dir, 'scripts', 'install.js'))) throw err
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
  }
}

/** Environment for the upstream installer child. The installer runs under the
 *  host's own binary (`process.execPath`), which inside the desktop app is
 *  Electron, not Node: without ELECTRON_RUN_AS_NODE the spawn boots a second
 *  copy of the app, the single-instance lock quits it with exit 0, and the
 *  installer never runs. */
export function installerEnv(
  base: NodeJS.ProcessEnv,
  versions: { electron?: string } = process.versions as { electron?: string },
): NodeJS.ProcessEnv {
  return { ...base, LARK_CLI_RUN: 'true', ...(versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: '1' }) }
}

function runInstaller(script: string, cwd: string, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('feishu: install aborted'))
      return
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(process.execPath, [script], {
        cwd,
        env: installerEnv(process.env),
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        ...(signal ? { signal } : {}),
      })
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4096)
    })
    child.on('error', (err) => reject(err instanceof Error ? err : new Error(String(err))))
    child.on('exit', (code, sig) => {
      if (code === 0) resolve()
      else reject(new Error(`feishu: installer exited with ${code === null ? (sig ?? 'null') : String(code)}${stderr ? `: ${stderr.trim().slice(-500)}` : ''}`))
    })
  })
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

/** Extract regular files from an npm package tarball, stripping the top-level
 *  `package/` directory. Links and unsafe paths are rejected. */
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
