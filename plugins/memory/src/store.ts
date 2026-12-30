// Learned-memory store: directory resolution + write-isolation guard, candidate
// enumeration, bounded reads, audit snapshot and touched-session scan.
//
// Self-contained (no host imports): the plugin owns the memory layout and
// passes only paths/text to the host.

import { lstat, mkdir, open, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { parse as parseYaml } from 'yaml'
import { projectSlug } from '../../../shared/project-slug.js'
import { decodeFirstZstdFrame, hasZstdMagic } from './zstd-log.js'
import type {
  MemoryExternalStore,
  MemoryFileEntry,
  MemoryFileResponse,
  MemoryStoreIndex,
  MemoryStoreSnapshot,
} from '../../../shared/memory-store.js'

export const INDEX_FILE = 'MEMORY.md'
export const MEMORY_MAX_BYTES = 4096
export const MEMORY_MAX_LINES = 200
export const INDEX_MAX_BYTES = 25000
export const INDEX_MAX_LINES = 200
export const FRONTMATTER_MAX_BYTES = 8192
export const MEMORY_AUDIT_MAX_BYTES = 65536

const NATIVE_SESSIONS_DIR = 'native-sessions'
const SESSION_LOG_FILE = 'session.v1.jsonl'
const SESSION_LOG_ZSTD_FILE = 'session.v1.jsonl.zstd'
export type SessionLogEncoding = 'jsonl' | 'zstd'
export interface TouchedSession {
  id: string
  logPath: string
  encoding: SessionLogEncoding
}

export type MemoryType = 'user' | 'feedback' | 'project' | 'reference'

export interface MemoryCandidate {
  dir: string
  filename: string
  path: string
  bytes: number
  mtimeMs: number
  description: string | null
  memoryType: MemoryType | null
  excerpt: string
}

/** External read-only store as seen by the provider (id, title, dir). */
export interface ExternalStoreInfo {
  id: string
  title: unknown
  dir: string
}

export function isAbsent(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function isAtOrBelow(dir: string, base: string): boolean {
  const d = process.platform === 'win32' ? dir.toLowerCase() : dir
  const b = process.platform === 'win32' ? base.toLowerCase() : base
  return d === b || d.startsWith(b.endsWith(sep) ? b : b + sep)
}

export function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

export function memorySettingEnabled(settings: Record<string, unknown>): boolean {
  return settings.autoMemoryEnabled !== false
}

export function memoryDirectoryOverride(settings: Record<string, unknown>): string | undefined {
  const raw = settings.autoMemoryDirectory
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

function lexicalOverrideRoot(override: string, externalDirs: readonly string[]): string {
  if (override.split(/[/\\]/).includes('..')) {
    throw new Error('autoMemoryDirectory must not contain ".." segments')
  }
  const expanded = expandHome(override)
  if (!isAbsolute(expanded)) {
    throw new Error('autoMemoryDirectory must be an absolute path')
  }
  const root = resolve(expanded)
  for (const dir of externalDirs) {
    if (isAtOrBelow(root, dir)) {
      throw new Error('autoMemoryDirectory must not be inside a read-only memory store')
    }
  }
  return root
}

/** Lexical own-root computation (no filesystem access). */
export function computeOwnDir(
  stateDir: string,
  cwd: string,
  override: string | undefined,
  externalDirs: readonly string[],
): string {
  return override
    ? lexicalOverrideRoot(override, externalDirs)
    : join(stateDir, 'native-memory', projectSlug(cwd))
}

async function realpathNearestExisting(p: string): Promise<string> {
  const tail: string[] = []
  let current = p
  for (;;) {
    try {
      const real = await realpath(current)
      return tail.length > 0 ? join(real, ...tail.reverse()) : real
    } catch (err) {
      if (!isAbsent(err)) throw err
      let isLink = false
      try {
        isLink = (await lstat(current)).isSymbolicLink()
      } catch (lerr) {
        if (!isAbsent(lerr)) throw lerr
      }
      if (isLink) throw new Error(`memory path traverses a dangling symlink: ${current}`)
      const up = dirname(current)
      if (up === current) throw err
      tail.push(basename(current))
      current = up
    }
  }
}

/** Resolve + validate the writable own root, then ensure the directory and an
 *  empty MEMORY.md exist. Throws on invalid overrides (the host maps a
 *  settings-write throw to 400). */
export async function resolveOwnRoot(
  stateDir: string,
  cwd: string,
  override: string | undefined,
  externalDirs: readonly string[],
): Promise<string> {
  const own = computeOwnDir(stateDir, cwd, override, externalDirs)
  const realOwn = await realpathNearestExisting(own)
  for (const dir of externalDirs) {
    const realStore = await realpathNearestExisting(dir)
    if (isAtOrBelow(realOwn, realStore)) {
      throw new Error('autoMemoryDirectory must not resolve inside a read-only memory store')
    }
  }
  await mkdir(own, { recursive: true })
  try {
    await writeFile(join(own, INDEX_FILE), '', { flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  return own
}

interface MemoryFrontmatter {
  description: string | null
  memoryType: MemoryType | null
}

function isMemoryType(v: unknown): v is MemoryType {
  return v === 'user' || v === 'feedback' || v === 'project' || v === 'reference'
}

function parseMemoryFrontmatter(content: string): MemoryFrontmatter | null {
  const normalized = content.replace(/^\uFEFF/, '')
  const lines = normalized.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { description: null, memoryType: null }
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
  if (end < 0) return null
  let doc: unknown
  try {
    doc = parseYaml(lines.slice(1, end).join('\n'))
  } catch {
    return null
  }
  if (doc == null) return { description: null, memoryType: null }
  if (typeof doc !== 'object' || Array.isArray(doc)) return null
  const rec = doc as Record<string, unknown>
  const description = typeof rec.description === 'string' && rec.description !== '' ? rec.description : null
  const metadata = rec.metadata
  const type = metadata !== null && typeof metadata === 'object'
    ? (metadata as Record<string, unknown>).type
    : undefined
  return { description, memoryType: isMemoryType(type) ? type : null }
}

function bodyExcerpt(content: string): string {
  let body = content
  if (body.startsWith('---')) {
    const afterOpen = body.indexOf('\n')
    const close = afterOpen === -1 ? -1 : body.indexOf('\n---', afterOpen)
    if (close !== -1) body = body.slice(close + 4)
  }
  return body.trim().slice(0, 1024)
}

export async function readBounded(
  path: string,
  maxBytes: number,
  maxLines: number,
): Promise<{ content: string; truncated: boolean }> {
  const fh = await open(path, 'r')
  try {
    const st = await fh.stat()
    const size = Math.min(st.size, maxBytes)
    const buf = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await fh.read(buf, offset, size - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    let text = buf.subarray(0, offset).toString('utf8')
    const truncated = st.size > maxBytes
    if (truncated && text.endsWith('\uFFFD')) text = text.slice(0, -1)
    const lines = text.split(/\r?\n/)
    const lineCount = lines.length > 1 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
    if (lineCount > maxLines) {
      return { content: lines.slice(0, maxLines).join('\n'), truncated: true }
    }
    return { content: text, truncated }
  } finally {
    await fh.close()
  }
}

async function collectCandidates(root: string, current: string, out: MemoryCandidate[]): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(current, entry.name)
    if (entry.isDirectory()) {
      await collectCandidates(root, full, out)
      continue
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md') || entry.name === INDEX_FILE) continue
    try {
      const [st, head] = await Promise.all([stat(full), readBounded(full, FRONTMATTER_MAX_BYTES, Infinity)])
      const fm = parseMemoryFrontmatter(head.content)
      if (fm === null) continue
      const rel = relative(root, full)
      out.push({
        dir: root,
        filename: rel.split(sep).join('/'),
        path: full,
        bytes: st.size,
        mtimeMs: st.mtimeMs,
        description: fm.description,
        memoryType: fm.memoryType,
        excerpt: bodyExcerpt(head.content),
      })
    } catch {
      // candidate read skipped — never fail the turn path
    }
  }
}

export async function listCandidates(dirs: readonly string[]): Promise<MemoryCandidate[]> {
  const out: MemoryCandidate[] = []
  for (const dir of dirs) {
    try {
      await collectCandidates(dir, dir, out)
    } catch {
      // skip an unreadable dir
    }
  }
  out.sort((a, b) =>
    b.mtimeMs - a.mtimeMs || (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))
  return out
}

export async function readIndex(dir: string): Promise<string | null> {
  try {
    const { content } = await readBounded(join(dir, INDEX_FILE), INDEX_MAX_BYTES, INDEX_MAX_LINES)
    return content
  } catch {
    return null
  }
}

async function assertInsideRoot(root: string, file: string): Promise<string> {
  const realRoot = await realpath(root)
  const realFile = await realpath(file)
  if (!isAtOrBelow(realFile, realRoot)) {
    throw new Error('memory file resolves outside its memory directory')
  }
  return realFile
}

export async function readMemoryFile(
  path: string,
  limit = MEMORY_MAX_BYTES,
  maxLines = MEMORY_MAX_LINES,
): Promise<{ content: string; truncated: boolean; bytes: number }> {
  await assertInsideRoot(dirname(path), path)
  const [st, read] = await Promise.all([stat(path), readBounded(path, limit, maxLines)])
  return { ...read, bytes: st.size }
}

async function readIndexEntry(dir: string): Promise<MemoryStoreIndex | null> {
  const path = join(dir, INDEX_FILE)
  try {
    const [st, read] = await Promise.all([stat(path), readBounded(path, INDEX_MAX_BYTES, INDEX_MAX_LINES)])
    const lines = read.content === ''
      ? 0
      : read.content.split('\n').length - (read.content.endsWith('\n') ? 1 : 0)
    return { path, bytes: st.size, lines, truncated: read.truncated, mtimeMs: st.mtimeMs }
  } catch {
    return null
  }
}

async function collectStoreEntries(
  root: string,
  source: MemoryFileEntry['source'],
  out: MemoryFileEntry[],
): Promise<void> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md') || entry.name === INDEX_FILE) continue
    const full = join(root, entry.name)
    try {
      await assertInsideRoot(root, full)
      const [st, head] = await Promise.all([stat(full), readBounded(full, FRONTMATTER_MAX_BYTES, Infinity)])
      const fm = parseMemoryFrontmatter(head.content)
      out.push({
        filename: entry.name,
        path: full,
        source,
        bytes: st.size,
        mtimeMs: st.mtimeMs,
        description: fm?.description ?? null,
        memoryType: fm?.memoryType ?? null,
      })
    } catch {
      // skip an escaping/unreadable entry
    }
  }
}

export interface StoreRoots {
  ownDir: string
  externalStores: ExternalStoreInfo[]
}

export async function buildStoreSnapshot(roots: StoreRoots): Promise<MemoryStoreSnapshot> {
  const index = await readIndexEntry(roots.ownDir)
  const files: MemoryFileEntry[] = []
  await collectStoreEntries(roots.ownDir, 'own', files)
  for (const store of roots.externalStores) {
    await collectStoreEntries(store.dir, store.id, files)
  }
  files.sort((a, b) => {
    if (a.source !== b.source) {
      if (a.source === 'own') return -1
      if (b.source === 'own') return 1
      return a.source < b.source ? -1 : 1
    }
    return a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0
  })
  return {
    ownDir: roots.ownDir,
    externalStores: roots.externalStores as unknown as MemoryExternalStore[],
    index,
    files,
  }
}

/** Read one topic file by BARE filename for the audit panel. Returns null for
 *  an absent file / unknown store. */
export async function readAuditFile(
  roots: StoreRoots,
  source: 'own' | string,
  rawName: string,
): Promise<MemoryFileResponse | null> {
  if (typeof source !== 'string' || source.trim() === '') return null
  if (!/^[^/\\\0]+\.md$/i.test(rawName)) return null
  const root = source === 'own'
    ? roots.ownDir
    : roots.externalStores.find((store) => store.id === source)?.dir
  if (!root) return null
  const path = join(root, rawName)
  try {
    await assertInsideRoot(root, path)
    const [st, read] = await Promise.all([
      stat(path),
      readBounded(path, MEMORY_AUDIT_MAX_BYTES, Infinity),
    ])
    return { source, name: rawName, content: read.content, truncated: read.truncated, bytes: st.size }
  } catch {
    return null
  }
}

async function readHeaderLine(path: string): Promise<Record<string, unknown> | null> {
  const HEADER_READ_BYTES = 64 * 1024
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(HEADER_READ_BYTES)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const bytes = buf.subarray(0, bytesRead)
    let text: string
    if (hasZstdMagic(bytes)) {
      const frame = decodeFirstZstdFrame(bytes)
      if (!frame) return null
      text = frame.toString('utf8')
    } else {
      text = bytes.toString('utf8')
    }
    const nl = text.indexOf('\n')
    const line = nl === -1 ? text : text.slice(0, nl)
    const parsed = JSON.parse(line)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  } finally {
    await fh.close()
  }
}

/** Same-cwd native sessions whose session log was modified at/after `sinceMs`.
 *  Reads only each log's header frame/line for its cwd. */
export async function listSessionsTouchedSince(
  stateDir: string,
  cwd: string,
  sinceMs: number,
): Promise<TouchedSession[]> {
  const root = join(stateDir, NATIVE_SESSIONS_DIR)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (err) {
    if (isAbsent(err)) return []
    throw err
  }
  const out: TouchedSession[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[A-Za-z0-9._-]+$/.test(entry.name)) continue
    const dir = join(root, entry.name)
    try {
      const candidates: Array<{ path: string; encoding: SessionLogEncoding }> = [
        { path: join(dir, SESSION_LOG_ZSTD_FILE), encoding: 'zstd' },
        { path: join(dir, SESSION_LOG_FILE), encoding: 'jsonl' },
      ]
      const existing: Array<{ path: string; encoding: SessionLogEncoding; mtimeMs: number }> = []
      for (const candidate of candidates) {
        try {
          const st = await stat(candidate.path)
          existing.push({ ...candidate, mtimeMs: st.mtimeMs })
        } catch (err) {
          if (!isAbsent(err)) throw err
        }
      }
      // Both encodings present is ambiguous/corrupt; skip it like a corrupt log.
      if (existing.length !== 1) continue
      const found = existing[0]!
      if (found.mtimeMs < sinceMs) continue
      const header = await readHeaderLine(found.path)
      if (!header || header.type !== 'session/header' || header.cwd !== cwd) continue
      const id = typeof header.id === 'string' ? header.id : entry.name
      out.push({ id, logPath: found.path, encoding: found.encoding })
    } catch {
      // skip missing/corrupt log
    }
  }
  return out
}
