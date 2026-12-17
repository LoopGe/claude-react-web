// Host upstream-skills service backing `ctx.upstreamSkills.register`.
//
// A CLI connector keeps its entry SKILL.md in its plugin package and pins
// sub-guides published only in the vendor's GitHub repository by commit,
// directory, retained byte budget and digest. The host downloads the archive,
// verifies it in memory, publishes it atomically under the plugin's data
// directory, and lists the entry skill with that directory as its baseDir.

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  UpstreamSkillHandle,
  UpstreamSkillRegistration,
  UpstreamSkillSet,
} from '../../shared/app-plugins/connector.js'
import type { SkillRecord } from '../../shared/skills.js'
import { parseSkillFrontmatter } from '../../shared/skills.js'
import { extractUpstreamFiles } from './archive.js'
import { fetchHttpsBuffer } from './download.js'
import { createLogger } from '../log.js'

const log = createLogger('upstream-skills')

export const DEFAULT_UPSTREAM_SKILL_URLS = ['https://codeload.github.com'] as const
export const DEFAULT_UPSTREAM_SKILL_TIMEOUT_MS = 120_000
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024

export interface UpstreamSkillsServiceOptions {
  stateDir: string
  pluginId: string
  urls?: readonly string[]
  timeoutMs?: number
  /** Test seam: replace the HTTPS downloader. */
  fetchBuffer?: (url: string, opts: { timeoutMs: number; maxBytes: number; signal?: AbortSignal }) => Promise<Buffer>
}

export function createUpstreamSkillsService(opts: UpstreamSkillsServiceOptions) {
  const urls = parseUrls(opts.urls ?? DEFAULT_UPSTREAM_SKILL_URLS)
  const timeoutMs = opts.timeoutMs ?? DEFAULT_UPSTREAM_SKILL_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error(`invalid upstream skills timeout: ${String(timeoutMs)}`)
  }
  const fetchBuffer = opts.fetchBuffer ?? fetchHttpsBuffer

  function register(entry: UpstreamSkillRegistration): UpstreamSkillHandle {
    validateEntry(entry)
    const entryPath = resolve(entry.entry)
    let document: string
    try {
      document = readFileSync(entryPath, 'utf8')
    } catch (err) {
      throw new Error(`entry skill is not readable: ${entryPath} (${(err as Error).message})`)
    }
    const parsed = parseSkillFrontmatter(document)
    if (parsed.errors.length > 0) throw new Error(`invalid entry skill ${entryPath}: ${parsed.errors.join('; ')}`)
    if (!parsed.name) throw new Error(`entry skill ${entryPath} must declare frontmatter.name`)
    if (!parsed.description) throw new Error(`entry skill ${entryPath} must declare frontmatter.description`)
    const skillName = parsed.name
    const skillDescription = parsed.description
    const digest16 = entry.set.sha256.toLowerCase().slice(0, 16)
    const cacheDir = join(opts.stateDir, 'app-plugins', 'data', opts.pluginId, 'upstream-skills', entry.name)
    const target = join(cacheDir, `skills-${digest16}`)
    const overrideDir = entry.skillsDir !== undefined ? resolve(entry.skillsDir) : undefined
    if (overrideDir !== undefined) {
      if (!isDirectory(overrideDir)) {
        throw new Error(`skillsDir is not a directory: ${overrideDir}`)
      }
    }
    const directory = overrideDir ?? target
    let disposed = false
    let installing: Promise<void> | null = null
    let sharedController: AbortController | null = null
    let pruned = false

    const installed = (): boolean => isDirectory(directory)

    const pruneOld = (): void => {
      if (pruned || overrideDir !== undefined) return
      pruned = true
      void (async () => {
        try {
          const entries = await fs.readdir(cacheDir, { withFileTypes: true })
          for (const item of entries) {
            if (!item.isDirectory() || !item.name.startsWith('skills-')) continue
            const full = join(cacheDir, item.name)
            if (resolve(full) === resolve(target)) continue
            await fs.rm(full, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
          }
        } catch (err) {
          log.warn(`pruning old upstream skill caches for ${entry.name} failed: ${(err as Error).message}`)
        }
      })()
    }

    const install = async (signal?: AbortSignal): Promise<void> => {
      if (disposed) throw new Error('upstream skill registration is disposed')
      if (overrideDir !== undefined) {
        if (!isDirectory(overrideDir)) throw new Error(`skillsDir is missing: ${overrideDir}`)
        return
      }
      if (isDirectory(target)) {
        pruneOld()
        return
      }
      if (installing) {
        const onAbort = (): void => { sharedController?.abort() }
        if (signal?.aborted) throw new Error('upstream skills download aborted')
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          await installing
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
        if (signal?.aborted) throw new Error('upstream skills download aborted')
        return
      }
      const controller = new AbortController()
      sharedController = controller
      const onCallerAbort = (): void => { controller.abort() }
      if (signal) {
        if (signal.aborted) throw new Error('upstream skills download aborted')
        signal.addEventListener('abort', onCallerAbort, { once: true })
      }
      const task = (async () => {
        const archive = await downloadArchive(entry, urls, timeoutMs, fetchBuffer, controller.signal)
        if (controller.signal.aborted) throw new Error('upstream skills download aborted')
        const files = extractUpstreamFiles(archive, entry.set)
        await publishFiles(cacheDir, target, files)
        pruneOld()
      })().finally(() => {
        signal?.removeEventListener('abort', onCallerAbort)
        if (sharedController === controller) sharedController = null
        installing = null
      })
      installing = task
      await task
    }

    const entrySkill = (): SkillRecord | null => {
      if (!installed()) return null
      let size: number | undefined
      let updatedAt: number | undefined
      try {
        const stat = statSync(entryPath)
        size = stat.size
        updatedAt = stat.mtimeMs
      } catch {
        // entry file vanished after registration; keep the record usable.
      }
      return {
        scope: 'plugin',
        name: skillName,
        description: skillDescription,
        path: entryPath,
        relativePath: entryPath,
        readOnly: true,
        valid: true,
        errors: [],
        ...(size !== undefined ? { size } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        baseDir: directory,
      }
    }

    // The pin may already be in place from an earlier activation: prune older
    // cache directories at registration as well as after a fresh download.
    if (isDirectory(target)) pruneOld()

    return {
      get directory() {
        return directory
      },
      installed,
      install,
      entrySkill,
      dispose: () => {
        disposed = true
        sharedController?.abort()
      },
    }
  }

  return { register }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function parseUrls(raw: readonly string[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('at least one upstream skills URL prefix is required')
  }
  return raw.map((value) => {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      throw new Error(`invalid upstream skills URL prefix: ${JSON.stringify(value)}`)
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error(`upstream skills URL prefix must be a plain HTTPS URL: ${JSON.stringify(value)}`)
    }
    return url.toString().replace(/\/+$/, '')
  })
}

function validateEntry(entry: UpstreamSkillRegistration): void {
  if (!entry || typeof entry !== 'object') throw new Error('upstream skill registration is required')
  if (typeof entry.name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(entry.name)) {
    throw new Error(`invalid upstream skill name: ${JSON.stringify(entry.name)}`)
  }
  if (typeof entry.entry !== 'string' || !isAbsolute(entry.entry)) {
    throw new Error('upstream skill entry must be an absolute path')
  }
  const set = entry.set
  if (!set || typeof set !== 'object') throw new Error('upstream skill set is required')
  if (typeof set.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(set.repository)) {
    throw new Error(`invalid upstream repository: ${JSON.stringify(set.repository)}`)
  }
  if (typeof set.commit !== 'string' || !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(set.commit)) {
    throw new Error('upstream skill commit must be a full lowercase commit SHA')
  }
  if (typeof set.directory !== 'string' || !set.directory.trim()) {
    throw new Error('upstream skill directory is required')
  }
  for (const segment of set.directory.replace(/^\/+|\/+$/g, '').split('/')) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('\\')) {
      throw new Error(`invalid upstream skill directory: ${JSON.stringify(set.directory)}`)
    }
  }
  if (typeof set.license !== 'string' || !set.license.trim()) {
    throw new Error('upstream skill license path is required')
  }
  if (!Number.isSafeInteger(set.bytes) || set.bytes <= 0) {
    throw new Error('upstream skill bytes must be a positive integer')
  }
  if (typeof set.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(set.sha256)) {
    throw new Error('upstream skill sha256 must be a 64-character hex digest')
  }
  if (set.exclude !== undefined) {
    if (!Array.isArray(set.exclude) || !set.exclude.every((value) => typeof value === 'string')) {
      throw new Error('upstream skill exclude must be an array of strings')
    }
  }
  if (entry.skillsDir !== undefined && (typeof entry.skillsDir !== 'string' || !isAbsolute(entry.skillsDir))) {
    throw new Error('upstream skill skillsDir must be an absolute path')
  }
}

async function downloadArchive(
  entry: UpstreamSkillRegistration,
  urls: readonly string[],
  timeoutMs: number,
  fetchBuffer: NonNullable<UpstreamSkillsServiceOptions['fetchBuffer']>,
  signal: AbortSignal,
): Promise<Buffer> {
  let lastError: Error | null = null
  for (const prefix of urls) {
    if (signal.aborted) throw new Error('upstream skills download aborted')
    const url = `${prefix}/${entry.set.repository}/tar.gz/${entry.set.commit}`
    try {
      return await fetchBuffer(url, { timeoutMs, maxBytes: MAX_ARCHIVE_BYTES, signal })
    } catch (err) {
      if (signal.aborted) throw new Error('upstream skills download aborted')
      lastError = err instanceof Error ? err : new Error(String(err))
      log.warn(`upstream skills download from ${prefix} failed for ${entry.name}: ${lastError.message}`)
    }
  }
  throw new Error(`failed to download upstream skills for ${entry.name}: ${lastError?.message ?? 'no prefix succeeded'}`)
}

async function publishFiles(
  cacheDir: string,
  target: string,
  files: ReadonlyArray<{ path: string; data: Buffer }>,
): Promise<void> {
  await fs.mkdir(cacheDir, { recursive: true })
  if (isDirectory(target)) return
  const hash = createHash('sha256').update(String(process.pid)).update(String(randomUUID())).digest('hex').slice(0, 8)
  const temp = join(cacheDir, `.skills-${hash}-${randomUUID()}`)
  try {
    for (const file of files) {
      const dest = resolve(temp, file.path)
      const rel = relative(temp, dest)
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`archive entry escapes the publish directory: ${file.path}`)
      }
      await fs.mkdir(dirname(dest), { recursive: true })
      await fs.writeFile(dest, file.data)
    }
    try {
      await fs.rename(temp, target)
    } catch (err) {
      // Another host/process may have published the same digest first; keep it.
      if (isDirectory(target)) {
        await fs.rm(temp, { recursive: true, force: true }).catch(() => undefined)
        return
      }
      throw err
    }
  } catch (err) {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => undefined)
    throw err
  }
}

export type { UpstreamSkillSet }
