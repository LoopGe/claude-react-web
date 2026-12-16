// Shared neutral helpers for workspace-instruction candidate classification,
// digests and touch-scope resolution. Used by both the host composer and the
// native core controller so the two never drift on name rules or digests.

import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { agentInstructionScopeKey } from './source.js'

export type InstructionFileScope = 'user' | 'project' | 'local'

/** True only for the confirmed-absence errno codes of a path probe
 *  (ENOENT/ENOTDIR). Every other error — permission, I/O, provider failure —
 *  means metadata is unavailable and must not be treated as absence. */
export function isAbsentPathError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Logical directory keys for the two fixed user-global instruction roots:
 *  `user-global` is the harness state dir (and the fallback for other
 *  user-scope sources such as the Claude memory plugin); `agents-global` is
 *  the shared ~/.agents root. */
export const USER_GLOBAL_DIR_KEY = 'user-global'
export const AGENTS_GLOBAL_DIR_KEY = 'agents-global'

const RESERVED_USER_DIR_KEYS: ReadonlySet<string> = new Set([USER_GLOBAL_DIR_KEY, AGENTS_GLOBAL_DIR_KEY])

/** Directory part used in a persisted instruction scope key. User-scope roots
 *  keep their logical key; a project directory whose relative key collides
 *  with a reserved user key is escaped with a leading `./` (a relative path
 *  never starts with one) so it cannot share a scope key with a user root. */
export function instructionScopeDirKey(dirKey: string, scope: InstructionFileScope): string {
  if (scope === 'user') return dirKey
  return RESERVED_USER_DIR_KEYS.has(dirKey) ? `./${dirKey}` : dirKey
}

/** Candidate/dedupe group shared by scope keys and rollback: all user-scope
 *  files form one group (both user-global roots and plugin user files), while
 *  every project directory keeps its own (escaped) group. */
export function instructionCandidateGroupKey(dirKey: string, scope: InstructionFileScope): string {
  if (scope === 'user') return USER_GLOBAL_DIR_KEY
  return instructionScopeDirKey(dirKey, scope)
}

/** Rollback/candidate group for an already-parsed scope-key directory: every
 *  reserved user-root dir key shares the user-global group; project keys are
 *  already escaped by {@link instructionScopeDirKey}. */
export function instructionGroupOfScopeDir(scopeDirKey: string): string {
  return RESERVED_USER_DIR_KEYS.has(scopeDirKey) ? USER_GLOBAL_DIR_KEY : scopeDirKey
}

/** Persisted scope key for one candidate file: the directory part escapes
 *  project dirs colliding with reserved user keys, user roots keep distinct
 *  logical keys (`user-global` / `agents-global`). */
export function scopedInstructionFileKey(
  dirKey: string,
  scope: InstructionFileScope,
  candidate: string,
): string {
  return agentInstructionScopeKey(instructionScopeDirKey(dirKey, scope), candidate)
}

export function instructionDigest(content: string): string {
  return createHash('sha1').update(content, 'utf8').digest('hex')
}

export function trimmedInstructionDigest(content: string): string {
  return instructionDigest(content.trim())
}

/** Classify one absolute instruction file path into its directory + candidate
 *  identity. `user` files keep their basename; project `CLAUDE.md` inside a
 *  `.claude` directory is the dot-dir candidate. */
export function classifyInstructionFile(
  absolutePath: string,
  scope: InstructionFileScope,
): { candidate: string; dir: string } {
  const name = basename(absolutePath)
  const parent = dirname(absolutePath)
  if (scope === 'user') return { candidate: name, dir: parent }
  if (name === 'CLAUDE.md' && basename(parent) === '.claude') {
    return { candidate: '.claude/CLAUDE.md', dir: dirname(parent) }
  }
  return { candidate: name, dir: parent }
}

/** Absolute directory owning a candidate (the `.claude/CLAUDE.md` candidate
 *  sits one level below its scope directory). */
export function instructionDirOfCandidate(absolutePath: string, candidate: string): string {
  return candidate === '.claude/CLAUDE.md' ? dirname(dirname(absolutePath)) : dirname(absolutePath)
}

/** Resolve a touched file path against the session cwd and return the
 *  descendant directories between cwd and the file's directory (cwd exclusive,
 *  touched directory inclusive). Null when the path is outside cwd. */
export function resolveInstructionTouch(
  cwd: string,
  filePath: string,
): { file: string; dirs: string[] } | null {
  const root = resolve(cwd)
  const file = resolve(root, filePath)
  const relFile = relative(root, file)
  if (relFile === '' || isOutsideRelative(relFile)) return null
  const dir = dirname(file)
  const relDir = relative(root, dir)
  if (relDir === '' || isOutsideRelative(relDir)) return { file, dirs: [] }
  const dirs: string[] = []
  let current = root
  for (const part of relDir.split(sep)) {
    current = join(current, part)
    dirs.push(current)
  }
  return { file, dirs }
}

/** True when a relative path escapes its base directory (`..` or a leading
 *  `../` segment) or is absolute. A sibling whose name merely starts with
 *  `..` (e.g. `..notes/a.ts`) is inside. */
export function isOutsideRelative(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}

/** True when `target` is `root` itself or lies inside it. */
export function isWithinDirectory(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || !isOutsideRelative(rel)
}