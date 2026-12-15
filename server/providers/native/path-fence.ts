// Real-path containment for native file tools (F1).
//
// The lexical `resolveAgainstCwd` check alone is not enough: a symlink or NTFS
// junction inside the workspace can point anywhere, and `writeFile` follows it.
// These helpers canonicalize the deepest existing ancestor (or the target
// itself), compare it against the canonicalized allowed roots, and keep the
// not-yet-existing tail appended. They are CONTAINMENT for model-supplied
// paths, not a kernel boundary against untrusted code: the check-to-write
// window is a known TOCTOU limit shared with DSH's fs-sandbox.

import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { ToolInputError } from './tools/types.js'

/** Windows `\\?\` namespace spelling (8.3/long-path form from realpath). */
export function stripWindowsNamespace(value: string): string {
  return process.platform === 'win32' && value.startsWith('\\\\?\\') ? value.slice(4) : value
}

/** Prefix containment with Windows case folding. Both spellings must already
 *  be absolute/canonical for the real-path checks; the lexical caller passes
 *  `resolve()` output. */
export function isPathInside(root: string, path: string): boolean {
  const normalize = (value: string): string => {
    const stripped = stripWindowsNamespace(value)
    return process.platform === 'win32' ? stripped.toLowerCase() : stripped
  }
  const normalizedRoot = normalize(root)
  const normalizedPath = normalize(path)
  const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : normalizedRoot + sep
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(prefix)
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function unavailable(path: string, err?: unknown): ToolInputError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return new ToolInputError(code ? `path is unavailable (${code}): ${path}` : `path is unavailable: ${path}`)
}

/** Realpath of an existing path; null when it does not exist. A broken
 *  symlink is "exists but unresolvable" and the caller must fail closed. */
async function realpathExisting(path: string): Promise<string | null> {
  try {
    return stripWindowsNamespace(await realpath(path))
  } catch (err) {
    if (isMissing(err)) return null
    throw unavailable(path, err)
  }
}

async function canonicalRoots(roots: readonly string[], requested: string): Promise<string[]> {
  const canonical: string[] = []
  for (const root of roots) {
    const real = await realpathExisting(root)
    // A missing extra root grants nothing; the session cwd always exists.
    if (real !== null) canonical.push(real)
  }
  if (canonical.length === 0) throw unavailable(requested)
  return canonical
}

/** Resolve an existing or not-yet-existing target to its canonical path.
 *  Walks up to the deepest existing ancestor, realpaths it, and appends the
 *  missing tail. A broken symlink anywhere on the existing chain fails closed:
 *  its destination is unprovable, so a later write must not follow it. */
async function resolveDeepestExisting(absolute: string, requested: string): Promise<string> {
  let current = absolute
  const tail: string[] = []
  for (;;) {
    const real = await realpathExisting(current)
    if (real !== null) {
      return tail.length === 0 ? real : join(real, ...[...tail].reverse())
    }
    // realpath failed: distinguish a missing component (walk up) from a
    // broken symlink / unreadable component (fail closed).
    try {
      const info = await lstat(current)
      if (info.isSymbolicLink()) {
        throw new ToolInputError(`path escapes the session working directory: ${requested}`)
      }
      throw unavailable(current)
    } catch (err) {
      if (err instanceof ToolInputError) throw err
      if (!isMissing(err)) throw unavailable(current, err)
    }
    const parent = dirname(current)
    if (parent === current) throw unavailable(requested)
    tail.push(basename(current))
    current = parent
  }
}

function lexicalAbsolute(cwd: string, requested: string): string {
  if (typeof requested !== 'string' || requested === '') throw new ToolInputError('path is required')
  return isAbsolute(requested) ? resolve(requested) : resolve(cwd, requested)
}

function assertLexicallyInside(roots: readonly string[], absolute: string, requested: string): void {
  if (!roots.some((root) => isPathInside(root, absolute))) {
    throw new ToolInputError(`path escapes the session working directory: ${requested}`)
  }
}

/**
 * The write target for Write / NotebookEdit: the lexical root check, then the
 * real-path containment check against the same roots. The returned path is the
 * canonical target to write (existing symlinks resolved, missing tail joined);
 * an escape throws ToolInputError BEFORE any directory/file is created.
 */
export async function resolveWritableTarget(
  cwd: string,
  requested: string,
  writableRoots: readonly string[] = [],
  options?: { allowOutsideRoots?: boolean },
): Promise<string> {
  const absolute = lexicalAbsolute(cwd, requested)
  if (options?.allowOutsideRoots) {
    // One-shot escalation bypass: skip root membership/lexical assertions but
    // still canonicalize the target and fail on unresolvable broken symlinks.
    return resolveDeepestExisting(absolute, requested)
  }
  const lexicalRoots = [resolve(cwd), ...writableRoots.map((root) => resolve(root))]
  assertLexicallyInside(lexicalRoots, absolute, requested)
  const roots = await canonicalRoots(lexicalRoots, requested)
  const target = await resolveDeepestExisting(absolute, requested)
  if (!roots.some((root) => isPathInside(root, target))) {
    throw new ToolInputError(`path escapes the session working directory: ${requested}`)
  }
  return target
}

/**
 * The real path for an existing read root (Glob / Grep / LS). A missing target
 * reports the caller's message; an escape is rejected on the real path.
 */
export async function resolveReadRoot(
  cwd: string,
  requested: string,
  readableRoots: readonly string[] = [],
  missingMessage?: string,
): Promise<string> {
  const absolute = lexicalAbsolute(cwd, requested)
  const lexicalRoots = [resolve(cwd), ...readableRoots.map((root) => resolve(root))]
  assertLexicallyInside(lexicalRoots, absolute, requested)
  const real = await realpathExisting(absolute)
  if (real === null) throw new ToolInputError(missingMessage ?? `path not found: ${requested}`)
  const roots = await canonicalRoots(lexicalRoots, requested)
  if (!roots.some((root) => isPathInside(root, real))) {
    throw new ToolInputError(`path escapes the session working directory: ${requested}`)
  }
  return real
}
