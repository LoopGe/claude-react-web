// server/providers/native/tools/grep.ts
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { ToolInputError, type ToolDef } from './types.js'
import { resolveReadRoot } from '../path-fence.js'
import { isAbortError, nativeSearch, withCancelToken } from '../../../native-search.js'

const MAX_FILES = 400
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_MATCHES = 200
export const SKIP_DIRS = new Set(['node_modules', '.git', 'dist'])

/** Translate a glob into an anchored RegExp. `*` matches within one path
 *  segment, `?` matches one character, and `**` matches any depth (a
 *  following `/` may therefore match zero segments). A pattern containing no
 *  `/` is effectively a basename match when the caller passes a basename. */
export function globToRegExp(glob: string): RegExp {
  // Collapse repeated any-depth segments (`**/**/x`): each `**/` compiles to
  // an optional group, and a run of them multiplies an anchored match's
  // backtracking paths.
  glob = glob.replace(/(?:\*\*\/)+/g, '**/')
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        while (glob[i + 1] === '*') i++
        if (glob[i + 1] === '/') {
          i++
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  return new RegExp(`^${out}$`)
}

/** Recursive file walk from `root`, skipping SKIP_DIRS. Yields absolute paths.
 *  Shared by Grep and Glob; Glob normalizes them to walk-relative paths so a
 *  pattern is matched against the tree rather than the filesystem path. The
 *  turn signal is checked before every directory read and entry, so an
 *  interrupt stops the walk instead of letting a large tree finish. */
export async function* walk(root: string, signal?: AbortSignal): AsyncGenerator<string> {
  signal?.throwIfAborted()
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    signal?.throwIfAborted()
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      yield* walk(join(root, entry.name), signal)
    } else if (entry.isFile()) {
      yield join(root, entry.name)
    }
  }
}

function formatGrepOutput(lines: string[], totalMatches: number): { text: string } {
  if (totalMatches === 0) return { text: 'no matches' }
  let text = lines.join('\n')
  if (totalMatches > MAX_MATCHES) text += `\n...[${totalMatches - MAX_MATCHES} more matches truncated]`
  return { text }
}

async function runGrepTs(
  regex: RegExp,
  root: string,
  rootIsFile: boolean,
  displayCwd: string,
  include: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ text: string }> {
  const includeRe = include ? globToRegExp(include) : null
  const lines: string[] = []
  let files = 0
  let totalMatches = 0
  const candidates: AsyncIterable<string> = rootIsFile
    ? (async function* () {
        yield root
      })()
    : walk(root, signal)
  for await (const file of candidates) {
    if (files >= MAX_FILES) break
    if (includeRe && !includeRe.test(basename(file))) continue
    const buf = await readFile(file).catch(() => null)
    if (!buf || buf.length > MAX_FILE_BYTES || buf.subarray(0, 1024).includes(0)) continue
    files++
    const rel = relative(displayCwd, file)
    const text = buf.toString('utf-8')
    const fileLines = text.split('\n')
    for (let i = 0; i < fileLines.length; i++) {
      if (!regex.test(fileLines[i])) continue
      totalMatches++
      if (lines.length < MAX_MATCHES) lines.push(`${rel}:${i + 1}: ${fileLines[i]}`)
    }
  }
  return formatGrepOutput(lines, totalMatches)
}

export const grepTool: ToolDef<{ pattern: string; path?: string; include?: string }> = {
  name: 'Grep',
  description: 'Search file contents with a regular expression.',
  guidance: 'Grep is a plain regex search over text files; it does not read .gitignore.',
  promptOrder: 130,
  readOnlyHint: true,
  isConcurrencySafe: () => true,
  schema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'JavaScript regular expression source.' },
      path: { type: 'string', description: 'Directory or file to search. Defaults to the session working directory.' },
      include: { type: 'string', description: 'Filename glob filter, e.g. *.ts.' },
    },
    required: ['pattern'],
  },
  async run(input, ctx) {
    let regex: RegExp
    try {
      regex = new RegExp(input.pattern)
    } catch (err) {
      throw new ToolInputError(`invalid pattern: ${(err as Error).message}`)
    }
    const root = await resolveReadRoot(ctx.cwd, input.path ?? '.', ctx.extraRoots?.read, `path not found: ${input.path ?? '.'}`)
    const displayCwd = await realpath(ctx.cwd).catch(() => ctx.cwd)
    const rootStat = await stat(root)
    const rootIsFile = rootStat.isFile()

    if (nativeSearch) {
      const native = nativeSearch
      try {
        const result = await withCancelToken(native, ctx.signal, (token) =>
          native.grep(
            {
              root,
              pattern: input.pattern,
              include: input.include ?? null,
              rootIsFile,
              maxFiles: MAX_FILES,
              maxFileBytes: MAX_FILE_BYTES,
              maxMatches: MAX_MATCHES,
              skipDirs: [...SKIP_DIRS],
            },
            token,
          ),
        )
        const lines = result.matches.map((m) => `${relative(displayCwd, m.file)}:${m.line}: ${m.text}`)
        return formatGrepOutput(lines, result.totalMatches)
      } catch (err) {
        if (isAbortError(err) || ctx.signal?.aborted) throw err
        // Native regex/runtime rejection → fall through to the TS implementation.
      }
    }

    return runGrepTs(regex, root, rootIsFile, displayCwd, input.include, ctx.signal)
  },
}
