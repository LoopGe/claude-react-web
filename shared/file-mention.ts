// The @file/@folder mention grammar shared by the composer token model and the
// sent-message renderer. Pure and browser-safe: no runtime deps, no existence
// validation, no path-shape constraint. DSH parity — ANY `@non-space` token is a
// mention (prose like `@bob` included); clicking one that names no real file
// surfaces the preview's read-failed frame, exactly as DSH does.
//
// Canonical separator is POSIX `/`. Input `\` normalizes to `/` BEFORE quoting,
// so a Windows directory `my dir\` serializes to `@"my dir/"`, never the `\"`
// quote-collision form. A trailing `/` marks a directory; whitespace forces
// quotes. Drive-letter absolute paths are preserved (`D:\codes\x.ts` →
// `D:/codes/x.ts`). See docs/superpowers/specs/2026-11-23-file-reference-design.md.

/** C0 controls + DEL — rejected at format time (a mention is single-line text). */
// eslint-disable-next-line no-control-regex -- control chars are intentionally rejected per spec
const CONTROL_CHARS = /[\x00-\x1f\x7f]/

/**
 * True when `path` is expressible as a mention token: no control character,
 * no embedded quote. Both are legal in POSIX filenames but unformattable —
 * {@link formatFileMention} throws on them. The file-search fence filters
 * candidates through this predicate so a pick can never reach that throw.
 */
export function isMentionExpressible(path: string): boolean {
  return !CONTROL_CHARS.test(path) && !path.includes('"')
}

/**
 * Canonicalize a mention path: `\` → `/`, collapse redundant separator runs.
 * Deliberately NOT `..` resolution — path containment is the server's job.
 * A single trailing `/` survives (it is the directory marker); drive-letter
 * prefixes pass through untouched.
 */
export function normalizeMentionPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+/g, '/')
}

/**
 * Serialize one file/folder reference as a composer mention token.
 * Normalizes separators BEFORE quoting, ensures a single trailing `/` for
 * directories, and quotes iff the result contains whitespace.
 * @throws Error when the path contains a control character or an embedded
 * quote — neither is expressible in the mention grammar (spec contract).
 */
export function formatFileMention(path: string, isDir: boolean): string {
  let p = normalizeMentionPath(path)
  if (CONTROL_CHARS.test(p)) {
    throw new Error(`file mention path contains a control character: ${JSON.stringify(path)}`)
  }
  if (p.includes('"')) {
    throw new Error(`file mention path contains an embedded quote: ${JSON.stringify(path)}`)
  }
  if (isDir && !p.endsWith('/')) p += '/'
  return `@${/\s/.test(p) ? `"${p}"` : p}`
}

/** Inclusive 1-based line range on a file mention (`@src/a.ts#L10-L20`). */
export interface FileMentionRange {
  start: number
  end: number
}

/** Ceiling on one ranged mention's span (`#L1-L200`). Bounded so a token
 *  cannot ask the host to slice a whole file into the prompt; the server
 *  budget trims further. */
export const FILE_MENTION_RANGE_MAX_LINES = 200

/** Parsed mention token. `range` is present only for the ranged form. */
export interface ParsedFileMention {
  path: string
  dir: boolean
  range?: FileMentionRange
}

/** `#Lx` / `#Lx-Ly` suffix, validated separately from the path grammar. */
const RANGE_SUFFIX_SOURCE = '#L(\\d+)(?:-L(\\d+))?'

function toRange(startRaw: string, endRaw: string | undefined): FileMentionRange | null {
  const start = Number(startRaw)
  const end = endRaw === undefined ? start : Number(endRaw)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  if (start < 1 || end < start) return null
  if (end - start + 1 > FILE_MENTION_RANGE_MAX_LINES) return null
  return { start, end }
}

/**
 * Inverse of {@link formatFileMention} for one matched token: accepts `@path`,
 * `@"quoted path"`, the trailing-`/` directory marker, and an optional
 * `#Lx` / `#Lx-Ly` line range on either form. Returns null for anything that
 * is not a mention. The path is normalized, the directory marker and the
 * range suffix stripped, so `parseFileMention(formatFileMention(p, d))`
 * recovers the canonical `p` and `d` — and a ranged token still names the file
 * a click must open (`range` carries the slice).
 *
 * An INVALID range (`#L0`, `#L20-L10`, a span over the cap) is not a range:
 * the unquoted form falls back to the literal path (it may name a real file
 * containing `#L…`), the quoted form — whose grammar is closed by the closing
 * quote — returns null so the text stays editable.
 */
export function parseFileMention(token: string): ParsedFileMention | null {
  const quoted = new RegExp(`^@"([^"\\n]+)"(?:${RANGE_SUFFIX_SOURCE})?$`).exec(token)
  if (quoted !== null) {
    let range: FileMentionRange | undefined
    if (quoted[2] !== undefined) {
      const candidate = toRange(quoted[2], quoted[3])
      if (candidate === null) return null
      range = candidate
    }
    const normalized = normalizeMentionPath(quoted[1]!)
    const dir = normalized.endsWith('/')
    return {
      path: dir ? normalized.slice(0, -1) : normalized,
      dir,
      ...(range === undefined ? {} : { range }),
    }
  }

  const inner = /^@([^\s]+)$/.exec(token)?.[1]
  if (inner === undefined) return null
  const suffix = new RegExp(`^(.+)${RANGE_SUFFIX_SOURCE}$`, 'u').exec(inner)
  let range: FileMentionRange | undefined
  let rawPath = inner
  if (suffix !== null) {
    const candidate = toRange(suffix[2]!, suffix[3])
    if (candidate !== null) {
      range = candidate
      rawPath = suffix[1]!
    }
  }
  const normalized = normalizeMentionPath(rawPath)
  const dir = normalized.endsWith('/')
  return {
    path: dir ? normalized.slice(0, -1) : normalized,
    dir,
    ...(range === undefined ? {} : { range }),
  }
}

// The DSH text matcher: a mention starts at a whitespace boundary (or string
// start — `(?<!\S)`), then either a quoted span (spaces allowed, no quote or
// newline inside) or a run of non-space characters. Both variants share one
// source so they cannot drift. A structured token (`@[Label](scheme:payload)`,
// e.g. a session reference) is deliberately NOT a file path: `@(?!\[)` keeps
// the file grammar from swallowing it before the structured scanners run.
const MENTION_SOURCE = '(?<!\\S)(@"[^"\\n]+"|@(?!\\[)[^\\s]+)'

/** Single-match variant (no flags) for boundary checks. */
export const MENTION_PATTERN = new RegExp(MENTION_SOURCE)

/** Global variant for scanning text. Prefer `matchAll`/`match` over a shared
 * `.exec` loop — a global regex carries `lastIndex` state between calls. */
export const MENTION_PATTERN_G = new RegExp(MENTION_SOURCE, 'g')
