// server/providers/native/tools/glob.ts
import { realpath, stat } from 'node:fs/promises'
import { basename, relative, sep } from 'node:path'
import { ToolInputError, statError, type ToolDef } from './types.js'
import { resolveReadRoot } from '../path-fence.js'
import { globToRegExp, SKIP_DIRS, walk } from './grep.js'
import { capToolText } from './bash.js'
import { isAbortError, nativeSearch, withCancelToken } from '../../../native-search.js'

const MAX_FILES = 100
/** One past the cap: enough to observe that the result set is larger without
 *  walking the rest of the tree. */
const MAX_COLLECTED = MAX_FILES + 1

/** Paths are matched with `/` separators on every platform; Windows walker
 *  output uses `\`, so normalize before matching and output. */
function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/')
}

interface GlobOutput {
  durationMs: number
  numFiles: number
  filenames: string[]
  truncated: boolean
  /** OBSERVED match count when truncated. The walk stops at MAX_COLLECTED, so
   *  this is a lower bound (≤101), not an exact full-tree count. */
  totalMatches?: number
}

function buildGlobOutput(matches: string[], started: number): { text: string } {
  matches.sort()
  const filenames = matches.slice(0, MAX_FILES)
  const truncated = matches.length > MAX_FILES
  const output: GlobOutput = {
    durationMs: Date.now() - started,
    numFiles: filenames.length,
    filenames,
    truncated,
  }
  if (truncated) output.totalMatches = matches.length
  return { text: capToolText(JSON.stringify(output)) }
}

export const globTool: ToolDef<{ pattern: string; path?: string }> = {
  name: 'Glob',
  description: 'Find files whose path matches a glob pattern.',
  guidance:
    'Glob matches file paths against a pattern where `*` matches within one segment, `?` one character, and `**` any depth ' +
    '(e.g. `**/*.ts`); it skips node_modules, .git and dist and returns at most 100 filenames.',
  promptOrder: 140,
  readOnlyHint: true,
  isConcurrencySafe: () => true,
  schema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob pattern matched against the path relative to the search root, e.g. **/*.ts.',
      },
      path: { type: 'string', description: 'Directory (or a single file) to search. Defaults to the session working directory.' },
    },
    required: ['pattern'],
  },
  async run(input, ctx) {
    if (typeof input.pattern !== 'string' || input.pattern === '') {
      throw new ToolInputError('pattern is required')
    }
    const root = await resolveReadRoot(ctx.cwd, input.path ?? '.', ctx.extraRoots?.read, `path not found: ${input.path ?? '.'}`)
    const displayCwd = await realpath(ctx.cwd).catch(() => ctx.cwd)
    let rootStat
    try {
      rootStat = await stat(root)
    } catch (err) {
      throw statError(err, `path not found: ${input.path ?? '.'}`)
    }
    const matcher = globToRegExp(input.pattern)
    const rootIsFile = rootStat.isFile()
    const started = Date.now()

    if (nativeSearch) {
      const native = nativeSearch
      try {
        const result = await withCancelToken(native, ctx.signal, (token) =>
          native.glob(
            {
              root,
              pattern: input.pattern,
              rootIsFile,
              maxCollected: MAX_COLLECTED,
              skipDirs: [...SKIP_DIRS],
            },
            token,
          ),
        )
        const matches = result.matched.map((p) => toPosix(relative(displayCwd, p)))
        return buildGlobOutput(matches, started)
      } catch (err) {
        if (isAbortError(err) || ctx.signal?.aborted) throw err
        // Native rejection → fall through to the TS implementation.
      }
    }

    const matches: string[] = []
    // A file root is matched by its own basename (its walk-relative path).
    if (rootIsFile) {
      if (matcher.test(toPosix(basename(root)))) matches.push(toPosix(relative(displayCwd, root)))
    } else {
      for await (const file of walk(root, ctx.signal)) {
        const walkRelative = toPosix(relative(root, file))
        if (!matcher.test(walkRelative)) continue
        matches.push(toPosix(relative(displayCwd, file)))
        // Stop as soon as truncation is certain: sorting these collected
        // paths gives the same first-100 contract without scanning the rest
        // of a potentially huge tree.
        if (matches.length >= MAX_COLLECTED) break
      }
    }
    return buildGlobOutput(matches, started)
  },
}
