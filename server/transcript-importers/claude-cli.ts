// First-party Claude CLI adapter for the host transcript-import pipeline.
// T0 keeps this in-tree: it is the same disk format and the same converter
// used by adopt-on-resume, exposed through the generic importer registry so
// T1 can move the format I/O into a bundled plugin without changing the
// host validation/publication contract.

import { lstat, open, readdir } from 'node:fs/promises'
import { isAbsolute, join, normalize, resolve } from 'node:path'
import { claudeConfigDir } from '../claude-config-dir.js'
import { readClaudeTranscriptFile } from '../providers/native-adopt.js'
import { isSafeSessionId } from '../../shared/transcript-format.js'
import { parseLastUserPrompt } from '../history-reader.js'
import type {
  TranscriptImporterAdapter,
  TranscriptImporterCandidate,
  TranscriptProposal,
} from './types.js'

export const CLAUDE_CLI_IMPORTER_ID = 'claude-cli'
export const MAX_IMPORT_SOURCE_BYTES = 64 * 1024 * 1024

const HEAD_BYTES = 64 * 1024
const TAIL_BYTES = 64 * 1024
const MAX_FILES = 2_000

function cwdKey(value: string): string {
  const normalized = normalize(resolve(value)).normalize('NFC')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

async function readRange(filePath: string, start: number, length: number): Promise<string> {
  if (length <= 0) return ''
  const fh = await open(filePath, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buffer, 0, length, start)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close()
  }
}

async function firstLineCwd(filePath: string, size: number): Promise<string | undefined> {
  const head = await readRange(filePath, 0, Math.min(size, HEAD_BYTES))
  for (const line of head.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as { cwd?: unknown }
      if (typeof parsed.cwd === 'string' && parsed.cwd) return parsed.cwd
    } catch {
      return undefined
    }
  }
  return undefined
}

async function previewOf(filePath: string, size: number): Promise<string | undefined> {
  const start = Math.max(0, size - TAIL_BYTES)
  const tail = await readRange(filePath, start, Math.min(size, TAIL_BYTES))
  return parseLastUserPrompt(tail)
}

/** Enumerate `<claudeConfigDir>/projects/<project>/<session-id>.jsonl`.
 *  Symlinked project dirs/files are skipped: a declared root must not become a
 *  path-escape primitive. The registry caps returned rows and scan time. */
export async function scanClaudeCliTranscripts(query: { cwd?: string } = {}): Promise<TranscriptImporterCandidate[]> {
  const projectsDir = join(claudeConfigDir(), 'projects')
  const wantedCwd = query.cwd ? cwdKey(query.cwd) : undefined
  let projectEntries
  try {
    projectEntries = await readdir(projectsDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error('Claude projects directory is unavailable')
  }

  const found = new Map<string, TranscriptImporterCandidate>()
  let filesSeen = 0
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) continue
    if (filesSeen >= MAX_FILES) break
    let fileEntries
    try {
      fileEntries = await readdir(join(projectsDir, projectEntry.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const fileEntry of fileEntries) {
      if (filesSeen >= MAX_FILES) break
      if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) continue
      if (!fileEntry.name.endsWith('.jsonl')) continue
      const sourceId = fileEntry.name.slice(0, -'.jsonl'.length)
      if (!isSafeSessionId(sourceId) || sourceId.includes('.')) continue
      filesSeen++
      const absolutePath = join(projectsDir, projectEntry.name, fileEntry.name)
      let s
      try {
        s = await lstat(absolutePath)
      } catch {
        continue
      }
      if (s.isSymbolicLink() || !s.isFile() || s.size > MAX_IMPORT_SOURCE_BYTES) continue
      let cwd: string | undefined
      try {
        cwd = await firstLineCwd(absolutePath, s.size)
      } catch {
        continue
      }
      if (!cwd || !isAbsolute(cwd)) continue
      if (wantedCwd && cwdKey(cwd) !== wantedCwd) continue
      let preview: string | undefined
      try {
        preview = await previewOf(absolutePath, s.size)
      } catch {
        // A preview is optional; keep the candidate even when the tail read fails.
      }
      const candidate: TranscriptImporterCandidate = {
        sourceId, cwd, updatedAt: s.mtimeMs, bytes: s.size, mtimeMs: s.mtimeMs, absolutePath,
        ...(preview === undefined || preview === '' ? {} : { preview }),
      }
      const previous = found.get(sourceId)
      if (!previous || candidate.mtimeMs > previous.mtimeMs) found.set(sourceId, candidate)
    }
  }
  return Array.from(found.values()).sort((a, b) => b.updatedAt - a.updatedAt)
}

export function createClaudeCliImporter(): TranscriptImporterAdapter {
  return {
    id: CLAUDE_CLI_IMPORTER_ID,
    title: 'Claude CLI',
    format: 'claude-cli',
    scan: scanClaudeCliTranscripts,
    async convert(candidate: TranscriptImporterCandidate): Promise<TranscriptProposal> {
      let s
      try {
        s = await lstat(candidate.absolutePath)
      } catch {
        return { ok: false, reason: 'source is unavailable' }
      }
      if (s.isSymbolicLink() || !s.isFile() || s.size > MAX_IMPORT_SOURCE_BYTES) {
        return { ok: false, reason: 'source is no longer a regular file within the size cap' }
      }
      return readClaudeTranscriptFile(candidate.absolutePath, { id: candidate.sourceId, cwd: candidate.cwd })
    },
  }
}
