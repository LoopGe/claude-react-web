// Pure git porcelain/diff parsers, path/ref validators and text truncators.
// No child_process or filesystem access: git.ts supplies the git execution
// layer and re-exports the public helpers from here.

import { isAbsolute, normalize, sep } from 'node:path'
import { HttpError } from './errors.js'
import {
  MAX_DIFF_LINES,
  MAX_DIFF_BYTES,
  MAX_DIFF_LINE_CHARS,
} from './constants.js'
import type { GitFileEntry, GitFileStatus } from '../shared/git-types.js'

/** Hard cap (bytes) on the stderr text embedded in a `git exited N: …`
 *  error message. Kept at the pre-existing 500 so wire sizes do not grow. */
export const GIT_ERROR_CAP = 500

/** SGR colour-code matcher for hook output. Built via fromCharCode(27)
 *  and 91 for the literal [ the SGR payload starts with — so this source
 *  file never embeds a raw control byte or an unescaped bracket. */
const ANSI_SGR_RE = new RegExp(String.fromCharCode(27, 91) + '[0-9;]*m', 'g')

/** Bound a failed git command's stderr for the `git exited N: …` error.
 *  Head+tail trim with an elision marker — same family as trimDiffToCap —
 *  because hook output LEADS with noise and puts the diagnosis at the TAIL:
 *  commitlint echoes the entire commit message before its verdict, so the
 *  old head-only slice(0, 500) kept 500 chars of our own message echo and
 *  discarded the verdict entirely (the MCP git_commit tool then explained
 *  nothing). Also strips SGR colour codes: hooks keep colour when piped
 *  (FORCE_COLOR), and raw ESC bytes both eat the cap and garble plain-text
 *  error surfaces. */
export function trimGitErrorOutput(raw: string): string {
  const clean = raw.replace(ANSI_SGR_RE, '')
  const bytes = Buffer.byteLength(clean, 'utf8')
  if (bytes <= GIT_ERROR_CAP) return clean
  const ELISION = '\n... [stderr truncated] ...\n'
  const headBytes = Math.floor(GIT_ERROR_CAP * 0.6)
  const tailBytes = GIT_ERROR_CAP - headBytes - ELISION.length
  const buf = Buffer.from(clean, 'utf8')
  // Snap to UTF-8 codepoint boundaries (same helpers as trimDiffToCap)
  // so the seam never lands mid-sequence and emits U+FFFD.
  const headEnd = snapDownToCodepoint(buf, headBytes)
  const tailStart = snapUpToCodepoint(buf, bytes - tailBytes)
  return buf.subarray(0, headEnd).toString('utf8') + ELISION + buf.subarray(tailStart).toString('utf8')
}


/** Parse the `## branch...upstream [ahead N, behind M]` header line. */
export function parseBranchHeader(line: string): {
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
} {
  // Detached: "## HEAD (no branch)"
  if (line.startsWith('## HEAD (no branch)') || line.startsWith('## (no branch)')) {
    return { branch: null, detached: true, upstream: null, ahead: 0, behind: 0 }
  }
  // Strip the leading "## ".
  const body = line.replace(/^##\s*/, '')
  // Split into "<local>...<upstream> [ahead 2, behind 1]" or just "<local>".
  const tracking = body.match(/^(.+?)(?:\.\.\.(\S+))?(?:\s+\[(.+)\])?$/)
  if (!tracking) {
    // Defensive — never seen in practice.
    return { branch: body || null, detached: false, upstream: null, ahead: 0, behind: 0 }
  }
  const branch = (tracking[1] ?? '').trim() || null
  const upstream = tracking[2] ?? null
  const meta = tracking[3] ?? ''
  let ahead = 0
  let behind = 0
  if (meta) {
    const a = meta.match(/ahead\s+(\d+)/)
    const b = meta.match(/behind\s+(\d+)/)
    if (a) ahead = Number(a[1]) || 0
    if (b) behind = Number(b[1]) || 0
  }
  return { branch, detached: false, upstream, ahead, behind }
}

/** Map a single-character porcelain code to our normalised enum. The
 *  `' '` slot in either column means "no change in this column" and is
 *  filtered out before reaching here. */
export function statusChar(c: string): GitFileStatus {
  switch (c) {
    case 'M': return 'M'
    case 'A': return 'A'
    case 'D': return 'D'
    case 'R': return 'R'
    case 'C': return 'C'
    case 'U': return 'U'
    case 'T': return 'T' // typechange (e.g. file → symlink)
    case '?': return '?'
    case '!': return '!'
    default: return 'M' // unknown → treat as modified rather than crash
  }
}

/** Build the public API response from a parsed list of file entries.
 *  Each entry can land in one or two of the three buckets (staged,
 *  unstaged, untracked) depending on which columns are non-blank. */
export function bucketFiles(entries: GitFileEntry[]): {
  staged: GitFileEntry[]
  unstaged: GitFileEntry[]
  untracked: GitFileEntry[]
} {
  const staged: GitFileEntry[] = []
  const unstaged: GitFileEntry[] = []
  const untracked: GitFileEntry[] = []
  for (const e of entries) {
    if (e.status === '?') untracked.push(e)
    else if (e.status === '!') continue // ignored — never returned
    else {
      if (e.staged) staged.push(e)
      if (e.unstaged) unstaged.push(e)
    }
  }
  return { staged, unstaged, untracked }
}


export interface NumstatEntry {
  insertions: number
  deletions: number
}

/** Parse `git diff --numstat` stdout into a path→counts map.
 *  Binary files produce `-\t-\tpath` which we map to {0, 0}. */
export function parseNumstatOutput(stdout: string): Map<string, NumstatEntry> {
  const map = new Map<string, NumstatEntry>()
  for (const line of stdout.split('\n')) {
    if (!line) continue
    const tab1 = line.indexOf('\t')
    if (tab1 === -1) continue
    const tab2 = line.indexOf('\t', tab1 + 1)
    if (tab2 === -1) continue
    const path = line.slice(tab2 + 1)
    map.set(path, {
      insertions: parseInt(line.slice(0, tab1), 10) || 0,
      deletions: parseInt(line.slice(tab1 + 1, tab2), 10) || 0,
    })
  }
  return map
}


/** Attach insertion/deletion counts to entries that match a numstat map. */
export function applyNumstat(
  entries: GitFileEntry[],
  map: Map<string, NumstatEntry>,
): void {
  for (const e of entries) {
    const stats = map.get(e.path)
    if (stats) {
      e.insertions = stats.insertions
      e.deletions = stats.deletions
    }
  }
}


/** Validate a path argument coming from the request. Rejects absolute
 *  paths, anything with `..` segments, and anything that resolves outside
 *  the cwd. The repo-relative form is what git expects after `--`. */
export function validateRepoRelativePath(path: string): string {
  if (!path) throw new HttpError(400, 'path required')
  if (isAbsolute(path)) throw new HttpError(400, 'path must be relative to repo root')
  // Normalize handles ./ and collapses //, but leaves ../ in place so we
  // can reject it explicitly. Use posix-style separator for the check
  // since git always emits forward slashes.
  const normalized = normalize(path).split(sep).join('/')
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw new HttpError(400, 'path may not contain ".." segments')
  }
  if (normalized.startsWith('/')) throw new HttpError(400, 'path must be relative')
  return normalized
}

/** Clip a unified-diff body to the preview budget and report the original
 *  line count. Three independent caps, any of which sets `truncated`:
 *    - MAX_DIFF_LINE_CHARS per line (content past the cap is dropped, the
 *      line keeps its +/-/space marker so numbering survives; the cut is
 *      marked with a trailing `…`).
 *    - MAX_DIFF_LINES total lines.
 *    - MAX_DIFF_BYTES total size.
 *  The head is kept (headers + earliest hunks), the tail is dropped. This is
 *  a PREVIEW contract — `full: true` skips it entirely and returns the
 *  complete body. */
export function truncateDiff(text: string): { text: string; truncated: boolean; totalLines: number } {
  const lines = text.split('\n')
  const totalLines = lines.length
  let truncated = false

  // Single pass over the lines: clip width as we go, stop at whichever of
  // the line / byte budgets binds first. A pre-pass over every line would
  // visit and re-allocate the whole pathological body just to keep ≤500 of
  // it. Bytes of the joined prefix is what the wire costs, so accumulate
  // the per-line size (content + the '\n' joiner).
  const kept: string[] = []
  let bytes = 0
  for (const line of lines) {
    if (kept.length >= MAX_DIFF_LINES || bytes + 1 > MAX_DIFF_BYTES) {
      truncated = true
      break
    }
    // Width clip keeps the first character (the diff marker) so
    // parseUnifiedDiff still classifies add/del/ctx; only the payload past
    // MAX_DIFF_LINE_CHARS is lost.
    let keptLine = line
    if (line.length > MAX_DIFF_LINE_CHARS) {
      truncated = true
      keptLine = line.slice(0, MAX_DIFF_LINE_CHARS - 1) + '…'
    }
    const lineBytes = Buffer.byteLength(keptLine, 'utf8')
    if (bytes + lineBytes > MAX_DIFF_BYTES) {
      truncated = true
      break
    }
    kept.push(keptLine)
    // +1 for the '\n' joiner that follows (upper bound; the final line has
    // none — one byte of slack is irrelevant against a 256 KB budget).
    bytes += lineBytes + 1
  }

  return { text: kept.join('\n'), truncated, totalLines }
}


/** Parse `git diff --numstat -z` into a path→{a,d} map of the RAW add/delete
 *  fields (binary files keep their literal `-`). Keyed by the destination
 *  path. The -z encoding differs for a single file vs a rename/copy
 *  (verified against real git output):
 *
 *    modified  a.txt →  `<adds>\t<dels>\ta.txt\0`          (one NUL token)
 *    renamed   a→b   →  `<adds>\t<dels>\t\0a\0b\0`        (empty path slot,
 *                          then each path as its own NUL token)
 *
 *  For the inline encoding the path is everything after the SECOND tab, so
 *  paths that themselves contain tabs survive intact. An empty inline slot
 *  signals the rename/copy encoding: the old path and the destination then
 *  follow as whole NUL tokens, and the destination (last) is the key.
 *  Callers that cannot surface renames pass `--no-renames` and only ever
 *  hit the inline encoding. Shared with the snapshot shadow-git module. */
export function parseNumstatZ(stdout: string): Map<string, { a: string; d: string }> {
  const toks = stdout.split('\0')
  const out = new Map<string, { a: string; d: string }>()
  let i = 0
  while (i < toks.length && toks[i] !== '') {
    const header = toks[i++]
    const t1 = header.indexOf('\t')
    if (t1 < 0) continue
    const t2 = header.indexOf('\t', t1 + 1)
    if (t2 < 0) continue
    const a = header.slice(0, t1)
    const d = header.slice(t1 + 1, t2)
    let path = header.slice(t2 + 1)
    if (path === '') {
      // Rename/copy encoding: consume the old path, key by the destination.
      const oldPath = toks[i++]
      if (!oldPath) continue
      path = toks[i++] ?? ''
    }
    if (path) out.set(path, { a, d })
  }
  return out
}


/** Guard a ref (branch name or SHA) passed as a positional execFile arg.
 *  Since args never hit a shell, injection isn't the concern — we only
 *  reject refs that git would misread as options (leading `-`) or that
 *  contain whitespace/control (which would split args or hang us). Real
 *  checked-out branch names (`@`, unicode, dots, slashes) are all legal. */
export function validateRef(ref: string): void {
  if (!ref || ref.startsWith('-') || /\s/.test(ref)) {
    throw new HttpError(400, `invalid ref: ${ref.slice(0, 64)}`)
  }
}


/** Guard a commit hash from a request. Hex only, 7–40 chars — keeps
 *  revisions like `HEAD`, `main~1` and option-lookalikes (`--foo`) away
 *  from git entirely. */
export function validateCommitHash(hash: string): void {
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
    throw new HttpError(400, 'invalid commit hash')
  }
}


/** Hard cap on diff bytes we feed to the AI commit-message model. The
 *  diff is base64-free plain text; the limit is set well below typical
 *  Anthropic input token windows so even a lavishly-priced model gets a
 *  bounded request. Beyond this we head+tail-trim with an elided marker. */
const MAX_AI_DIFF_BYTES = 16 * 1024


/** Cap a diff string at MAX_AI_DIFF_BYTES with a head+tail trim. Reserve
 *  ~60% of the cap for the head (more useful — function signatures,
 *  types, top-of-file changes); the rest for the tail. The middle gets
 *  an elision marker so the model knows there's content it can't see. */
export function trimDiffToCap(text: string): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= MAX_AI_DIFF_BYTES) {
    return { text, truncated: false }
  }
  const ELISION = '\n\n... [diff truncated to keep request size bounded] ...\n\n'
  const headBytes = Math.floor(MAX_AI_DIFF_BYTES * 0.6)
  const tailBytes = MAX_AI_DIFF_BYTES - headBytes - ELISION.length
  const buf = Buffer.from(text, 'utf8')
  // Slice on UTF-8 codepoint boundaries — a raw byte slice in the
  // middle of a multi-byte sequence (CJK, emoji, accented chars) would
  // emit U+FFFD replacement chars at the seam, garbling the context
  // we send to the LLM. snapToCodepoint walks back/forward to a leading
  // byte (a byte whose top bits are NOT 10).
  const headEnd = snapDownToCodepoint(buf, headBytes)
  const tailStart = snapUpToCodepoint(buf, bytes - tailBytes)
  const head = buf.subarray(0, headEnd).toString('utf8')
  const tail = buf.subarray(tailStart).toString('utf8')
  return { text: head + ELISION + tail, truncated: true }
}

/** Snap a byte offset down to the nearest UTF-8 codepoint boundary
 *  (i.e. a byte that is NOT a continuation byte 10xxxxxx). Used as the
 *  exclusive end of a head slice. */
export function snapDownToCodepoint(buf: Buffer, offset: number): number {
  let i = Math.min(offset, buf.length)
  // A continuation byte has its top two bits = 10 (0x80..=0xBF). Walk
  // backward until we land on a leading byte (or the start).
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i--
  return i
}

/** Snap a byte offset up to the nearest UTF-8 codepoint boundary. Used
 *  as the inclusive start of a tail slice. */
export function snapUpToCodepoint(buf: Buffer, offset: number): number {
  let i = Math.max(0, Math.min(offset, buf.length))
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++
  return i
}


