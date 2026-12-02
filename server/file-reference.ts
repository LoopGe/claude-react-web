// Ranged file references: `@src/a.ts#L10-L20`.
//
// Phase 5.5 decision: the ranged form is a PAYLOAD (the host slices the lines
// and injects them), while a plain `@file` stays a POINTER — the model opens it
// with its own Read tool. The grammar lives in `shared/file-mention.ts`
// (`parseFileMention` strips the `#L…` suffix so a chip click still opens the
// file); this module only resolves tokens that actually carry a range.
//
// Why the host slices at all: a range is the user's precision claim ("these
// lines, not the file"). Leaving the suffix in the text would make the model
// re-locate lines it already has, and would let a `#L…` suffix silently break
// the chip's target path.
//
// Safety is the whole cost of this family: the path comes from the user, so
// every read is (a) resolved inside a KNOWN ROOT of the session (cwd plus its
// `additionalDirectories`, plus the main checkout for a worktree session), (b)
// checked against the REAL path (a symlink must not walk out of those roots),
// and (c) streamed line-by-line, stopping at the last requested line — a 50 MB
// log must not be read to answer `#L1-L5`.

import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve as resolvePath, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { escapeUntrusted, fitLines, utf8Bytes, type ContextGroup } from './mention-context.js'
import type { FileMentionRange } from '../shared/file-mention.js'

/** Per-ref and per-message excerpt caps. Same order of magnitude as the plugin
 *  family: a slice is a pointer with context, not a file dump. */
export const FILE_MENTION_REF_MAX_BYTES = 8 * 1024
export const FILE_MENTION_TOTAL_MAX_BYTES = 32 * 1024

/** One resolved token. `index` is its start offset in the scanned text, so the
 *  pipeline can rank it against other families by document order. */
export interface FileRangeRef {
  index: number
  token: string
  path: string
  dir: boolean
  range: FileMentionRange
}

function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/\s+/gu, ' ').trim().slice(0, 160) || 'read failed'
}

/** True when `path` is outside `root`. `relative` starts with `..` iff so; an
 *  absolute result means a different Windows drive. The separator check keeps
 *  a sibling named `..foo` (legal on POSIX) from reading as traversal. */
function escapes(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

type Resolved = { path: string } | { error: string }

/** Resolve a user-written path against the session's PRIMARY root (relative
 *  paths only make sense there) and prove containment on the REAL path inside
 *  ANY known root, so a symlink cannot reach outside the allowed set. Extra
 *  roots are only reachable through their own absolute paths — `roots[0]` is
 *  the cwd, and the rest are add-dirs / the worktree's main checkout. */
async function resolveInside(roots: readonly string[], rawPath: string): Promise<Resolved> {
  const abs = isAbsolute(rawPath) ? resolvePath(rawPath) : resolvePath(roots[0]!, rawPath)
  let realAbs: string
  try {
    realAbs = await realpath(abs)
  } catch {
    return { error: 'file not found' }
  }
  // A root that cannot be realpath'd (deleted add-dir, offline mount) simply
  // stops granting access; it must not fail the whole read.
  const realRoots = await Promise.all(
    roots.map((root) => realpath(root).then((real) => real, () => null)),
  )
  if (!realRoots.some((root) => root !== null && !escapes(root, realAbs))) {
    return { error: 'path escapes the session workspace' }
  }
  return { path: realAbs }
}

type RangeRead = { lines: string[] } | { error: string }

/** Read `[start, end]` (1-based, inclusive). Stops consuming at `end`, so the
 *  cost is bounded by the requested span, not the file size. */
async function readRange(
  absPath: string,
  range: FileMentionRange,
  signal: AbortSignal,
): Promise<RangeRead> {
  let st
  try {
    st = await stat(absPath)
  } catch {
    return { error: 'file not found' }
  }
  if (!st.isFile()) return { error: 'not a regular file' }

  const stream = createReadStream(absPath, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  const out: string[] = []
  let lineNo = 0
  try {
    for await (const line of lines) {
      lineNo += 1
      if (lineNo >= range.start) out.push(line)
      if (lineNo >= range.end) break
      if (signal.aborted) return { error: 'request aborted' }
    }
  } catch (err) {
    return { error: describeError(err) }
  } finally {
    lines.close()
    stream.destroy()
  }
  if (lineNo < range.start) {
    return { error: `file has ${lineNo} line${lineNo === 1 ? '' : 's'}` }
  }
  return { lines: out }
}

function labelOf(ref: FileRangeRef): string {
  return ref.token.slice(1)
}

function detailOf(ref: FileRangeRef): string {
  const { start, end } = ref.range
  return start === end ? `line ${start}` : `lines ${start}-${end}`
}

/**
 * Resolve every ranged mention into one envelope group. Never throws: a ref
 * that cannot be read becomes an `unavailable` note and its token simply stays
 * literal in the message, exactly like the other fail-open families.
 */
export async function buildFileRangeContextGroup(
  refs: readonly FileRangeRef[],
  roots: readonly string[] | undefined,
  opts: { signal: AbortSignal; totalBudgetBytes: number },
): Promise<{ group: ContextGroup; totals: { refCount: number; bytes: number; trimmed: boolean } }> {
  const { signal } = opts
  const budget = Math.max(0, Math.min(FILE_MENTION_TOTAL_MAX_BYTES, opts.totalBudgetBytes))
  const snapshots: ContextGroup['refs'] = []
  let total = 0
  let trimmed = false
  let refCount = 0

  for (const ref of refs) {
    refCount += 1
    const base = {
      label: labelOf(ref),
      detail: detailOf(ref),
      lines: [] as string[],
      note: null as string | null,
      unavailable: null as string | null,
    }
    if (roots === undefined || roots.length === 0) {
      snapshots.push({ ...base, unavailable: 'no workspace directory for this session' })
      continue
    }
    if (signal.aborted) {
      snapshots.push({ ...base, unavailable: 'request aborted' })
      continue
    }
    if (ref.dir) {
      snapshots.push({ ...base, unavailable: 'directory mention has no line range' })
      continue
    }
    const target = await resolveInside(roots, ref.path)
    if ('error' in target) {
      snapshots.push({ ...base, unavailable: target.error })
      continue
    }
    const read = await readRange(target.path, ref.range, signal)
    if ('error' in read) {
      snapshots.push({ ...base, unavailable: read.error })
      continue
    }
    const remaining = budget - total
    if (remaining <= 0) {
      // First mention wins the budget, like every other family.
      snapshots.push({ ...base, unavailable: 'message budget exhausted by earlier references' })
      trimmed = true
      continue
    }
    const escaped = escapeUntrusted(read.lines.join('\n'))
    const kept = fitLines(escaped, Math.min(FILE_MENTION_REF_MAX_BYTES, remaining))
    if (kept.lines.length === 0) {
      snapshots.push({ ...base, unavailable: 'no excerpt fit the size budget' })
      trimmed = true
      continue
    }
    const bytes = utf8Bytes(kept.lines.join('\n'))
    total += bytes
    trimmed ||= kept.truncated
    snapshots.push({
      ...base,
      lines: kept.lines,
      note: kept.truncated ? `excerpt truncated to ${Math.min(FILE_MENTION_REF_MAX_BYTES, remaining)} bytes` : null,
    })
  }

  return {
    group: { heading: 'Referenced files', refs: snapshots },
    totals: { refCount, bytes: total, trimmed },
  }
}
