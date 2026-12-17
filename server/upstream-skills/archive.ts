// Pinned upstream skill archive validation.
//
// GitHub commit archives are tar.gz with one top-level directory. We keep only
// regular files under the pinned directory plus the license file, reject
// links / duplicates / traversal / over-budget entries, and verify the digest
// BEFORE anything is written to disk.

import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import type { UpstreamSkillSet } from '../../shared/app-plugins/connector.js'

const TAR_BLOCK = 512
const MAX_TAR_BYTES = 128 * 1024 * 1024

export interface UpstreamArchiveFile {
  /** Repository-relative path (top-level archive directory stripped). */
  path: string
  data: Buffer
}

/** Digest over sorted kept files, matching DSH's upstream-skills algorithm:
 *  for each file, `path`, NUL, byte length, NUL, then the content bytes. */
export function digestUpstreamFiles(files: readonly UpstreamArchiveFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const hash = createHash('sha256')
  for (const file of sorted) {
    hash.update(`${file.path}\0${String(file.data.length)}\0`)
    hash.update(file.data)
  }
  return hash.digest('hex')
}

function cString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length)
  const zero = slice.indexOf(0)
  return slice.subarray(0, zero === -1 ? undefined : zero).toString('utf8')
}

function parseOctal(buf: Buffer, start: number, length: number): number {
  const raw = buf.subarray(start, start + length)
  if ((raw[0] & 0x80) !== 0) {
    // GNU base-256 size (uncommon in GitHub archives; reject loudly).
    throw new Error('base-256 tar values are not supported')
  }
  const text = cString(buf, start, length).trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw new Error(`invalid tar numeric field: ${JSON.stringify(text)}`)
  return parseInt(text, 8)
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) break
    const len = parseInt(data.subarray(offset, space).toString('utf8'), 10)
    if (!Number.isFinite(len) || len <= 0 || offset + len > data.length) break
    const record = data.subarray(space + 1, offset + len - 1).toString('utf8')
    const eq = record.indexOf('=')
    if (eq !== -1) out[record.slice(0, eq)] = record.slice(eq + 1)
    offset += len
  }
  return out
}

function normalizeDirectory(directory: string): string {
  const trimmed = directory.replace(/^\/+|\/+$/g, '')
  if (!trimmed) throw new Error('upstream skill directory is empty')
  for (const segment of trimmed.split('/')) {
    if (segment === '' || segment === '.' || segment === '..' || segment.includes('\\')) {
      throw new Error(`invalid upstream skill directory: ${JSON.stringify(directory)}`)
    }
  }
  return trimmed
}

function validatePath(rawPath: string): string[] {
  if (!rawPath || rawPath.startsWith('/') || rawPath.includes('\\')) {
    throw new Error(`unsafe archive path: ${JSON.stringify(rawPath)}`)
  }
  const segments = rawPath.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`unsafe archive path: ${JSON.stringify(rawPath)}`)
    }
  }
  return segments
}

/** Extract the kept files from a tar.gz archive and verify them against the
 *  pinned set. Throws on any structural or digest violation. */
export function extractUpstreamFiles(tgz: Buffer, set: UpstreamSkillSet): UpstreamArchiveFile[] {
  let tar: Buffer
  try {
    // maxOutputLength bounds a decompression bomb.
    tar = gunzipSync(tgz, { maxOutputLength: MAX_TAR_BYTES })
  } catch (err) {
    throw new Error(`invalid gzip archive: ${(err as Error).message}`)
  }
  const directory = normalizeDirectory(set.directory)
  const excludes = (set.exclude ?? []).map((entry) => entry.replace(/^\/+|\/+$/g, '')).filter(Boolean)
  const kept: UpstreamArchiveFile[] = []
  const keptPaths = new Set<string>()
  let topLevel: string | null = null
  let totalBytes = 0
  let licenseFound = false
  let contentFound = false

  let offset = 0
  let pendingLongName: string | null = null
  let pendingPaxPath: string | null = null
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK)
    offset += TAR_BLOCK
    if (header.every((byte) => byte === 0)) break
    const size = parseOctal(header, 124, 12)
    const typeFlag = String.fromCharCode(header[156] === 0 ? 0x30 : header[156])
    if (offset + size > tar.length) throw new Error('truncated tar archive')
    const data = tar.subarray(offset, offset + size)
    offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK

    if (typeFlag === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0+$/, '')
      continue
    }
    if (typeFlag === 'x' || typeFlag === 'g') {
      const records = parsePaxRecords(data)
      if (typeFlag === 'x' && records.path) pendingPaxPath = records.path
      continue
    }
    if (typeFlag === 'K') {
      // GNU long link name — the link entry itself is rejected below.
      continue
    }

    const prefix = cString(header, 345, 155)
    const baseName = cString(header, 0, 100)
    const rawPath = pendingPaxPath ?? pendingLongName ?? (prefix ? `${prefix}/${baseName}` : baseName)
    pendingPaxPath = null
    pendingLongName = null

    const isDirectory = typeFlag === '5' || rawPath.endsWith('/')
    if (!isDirectory && typeFlag !== '0') {
      throw new Error(`unsupported tar entry type ${JSON.stringify(typeFlag)} for ${rawPath}`)
    }
    const cleaned = isDirectory ? rawPath.replace(/\/+$/, '') : rawPath
    const segments = validatePath(cleaned)
    if (segments.length === 1) {
      if (typeFlag !== '5' && !isDirectory) {
        throw new Error(`archive entry outside the single top-level directory: ${rawPath}`)
      }
      if (topLevel !== null && topLevel !== segments[0]) {
        throw new Error('archive has more than one top-level directory')
      }
      topLevel = segments[0]
      continue
    }
    if (topLevel !== null && topLevel !== segments[0]) {
      throw new Error('archive has more than one top-level directory')
    }
    topLevel = segments[0]
    if (isDirectory) continue

    const repoPath = segments.slice(1).join('/')
    const dirPrefix = `${directory}/`
    const licenseMatch = repoPath === set.license.replace(/^\/+|\/+$/g, '')
    let keep = false
    if (licenseMatch) {
      keep = true
      licenseFound = true
    } else if (repoPath.startsWith(dirPrefix) && repoPath.length > dirPrefix.length) {
      const relative = repoPath.slice(dirPrefix.length)
      const excluded = excludes.some((ex) =>
        relative === ex || relative.startsWith(`${ex}/`) || repoPath === ex || repoPath.startsWith(`${ex}/`))
      if (!excluded) {
        keep = true
        contentFound = true
      }
    }
    if (!keep) continue
    if (keptPaths.has(repoPath)) throw new Error(`duplicate archive entry: ${repoPath}`)
    keptPaths.add(repoPath)
    totalBytes += data.length
    if (totalBytes > set.bytes) throw new Error(`retained files exceed the pinned byte budget (${set.bytes})`)
    kept.push({ path: repoPath, data: Buffer.from(data) })
  }

  if (topLevel === null) throw new Error('empty tar archive')
  if (!licenseFound) throw new Error(`license file missing from archive: ${set.license}`)
  if (!contentFound) throw new Error(`no files kept under directory ${JSON.stringify(directory)}`)
  const digest = digestUpstreamFiles(kept)
  if (digest !== set.sha256.toLowerCase()) {
    throw new Error(`upstream skills digest mismatch (expected ${set.sha256}, got ${digest})`)
  }
  return kept
}
