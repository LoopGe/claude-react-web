// server/additional-directories.ts
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

/** Expand a leading `~` (alone or `~/…`) to the user's home directory.
 *  Anything else is returned unchanged. Deliberately narrow: `~other` is a
 *  different user's home, which this app never resolves. */
function expandHome(entry: string): string {
  if (entry === '~') return homedir()
  if (entry.startsWith('~/') || entry.startsWith('~\\')) return resolve(homedir(), entry.slice(2))
  return entry
}

/** Normalize the per-session `additionalDirectories` intent (SDK
 *  `Options.additionalDirectories` / CLI `--add-dir`) into absolute, deduped
 *  paths.
 *
 *  Rules, matching the SDK's claim semantics:
 *  - the value must be an array of non-empty strings; anything else (or an
 *    array that reduces to nothing) is "no extra directories" → undefined, so
 *    every consumer can treat undefined as the closed, cwd-only sandbox.
 *  - a leading `~` expands to the home directory (the CLI does the same).
 *  - relative entries resolve against the session cwd (the SDK resolves them
 *    against cwd as well); without a cwd the process cwd is the base.
 *
 *  Existence is NOT checked: a directory the user intends to create during the
 *  session must still be addressable. Containment stays lexical at this layer;
 *  consumers that need a realpath escape check run it themselves. */
export function normalizeAdditionalDirectories(cwd: string | undefined, value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const base = cwd && cwd !== '' ? resolve(cwd) : process.cwd()
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed === '') continue
    const expanded = expandHome(trimmed)
    const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded)
    if (!out.includes(abs)) out.push(abs)
  }
  return out.length > 0 ? out : undefined
}
