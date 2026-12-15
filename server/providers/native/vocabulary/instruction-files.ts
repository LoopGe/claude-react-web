// Shared neutral helpers for workspace-instruction candidate classification,
// digests and touch-scope resolution. Used by both the host composer and the
// native core controller so the two never drift on name rules or digests.

import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type InstructionFileScope = 'user' | 'project' | 'local'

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