// host-side workspace-instruction composer: turns the flat files contributed
// by the built-in AGENTS.md reader and plugin memory sources into the ordered,
// content-deduped candidate list the native core reconciles against.

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type {
  NativeInstructionFile,
  NativeInstructionReadOptions,
  NativeInstructionReadResult,
  NativeMemoryFile,
  NativeUnavailableInstruction,
} from '../providers/native/ports.js'
import {
  classifyInstructionFile,
  instructionCandidateGroupKey,
  instructionDigest,
  isAbsentPathError,
  isWithinDirectory,
  scopedInstructionFileKey,
  trimmedInstructionDigest,
} from '../providers/native/vocabulary/instruction-files.js'
import { userInstructionDirKey, type UserInstructionRoot } from './user-roots.js'
import type { WorkspaceInstructionConfig } from '../../shared/workspace-instructions.js'
import {
  DEFAULT_WORKSPACE_INSTRUCTION_CONFIG,
  isInstructionCandidateAllowed,
  orderedInstructionCandidates,
  serializeWorkspaceInstructionConfig,
} from '../../shared/workspace-instructions.js'

function posixRelative(from: string, to: string): string {
  return relative(from, to).split(sep).join('/')
}

/** Nearest configured project-root marker (dir or worktree pointer file)
 *  marks the display base; a markerless cwd is its own base. Only confirmed
 *  absence (ENOENT/ENOTDIR) continues the walk; any other marker stat error
 *  (permission, I/O) is rethrown unchanged instead of selecting an ancestor. */
export async function findProjectBase(
  cwd: string,
  markers: readonly string[],
  statPath: (path: string) => Promise<unknown> = stat,
): Promise<string> {
  let current = resolve(cwd)
  for (;;) {
    for (const marker of markers) {
      try {
        await statPath(join(current, marker))
        return current
      } catch (err) {
        if (!isAbsentPathError(err)) throw err
      }
    }
    const up = dirname(current)
    if (up === current) return resolve(cwd)
    current = up
  }
}

function userDisplayPath(path: string): string {
  const home = homedir()
  if (path === home) return '~'
  return path.startsWith(home + sep)
    ? `~${path.slice(home.length).split(sep).join('/')}`
    : path
}

export interface ComposeInstructionInput {
  cwd: string
  files: readonly NativeMemoryFile[]
  isGitRepo: boolean
  /** Existing-but-unreadable candidates; mapped to unavailableScopes so the
   *  controller rolls their directory groups back instead of removing them. */
  unavailable?: readonly NativeUnavailableInstruction[]
  options?: NativeInstructionReadOptions
  /** Resolved workspace-instruction config; defaults to the built-in defaults. */
  config?: WorkspaceInstructionConfig
  /** Fixed user-global roots; absent = plugin user files only (all
   *  `user-global`). */
  userRoots?: readonly UserInstructionRoot[]
  /** Override for the display-path base (tests); default = nearest configured
   *  project-root marker ancestor (worktree root counts as its own base) or cwd. */
  baseDir?: string
}

export async function composeInstructions(input: ComposeInstructionInput): Promise<NativeInstructionReadResult> {
  const cwd = resolve(input.cwd)
  const config = input.config ?? DEFAULT_WORKSPACE_INSTRUCTION_CONFIG
  const userRoots = input.userRoots ?? []
  const candidateOrder = orderedInstructionCandidates(config)
  const candidateRank = new Map<string, number>(candidateOrder.map((name, index) => [name, index]))
  const configured = new Set(candidateOrder)
  const unlistedRank = candidateOrder.length
  const isAllowedEntry = (scope: NativeMemoryFile['scope'], candidate: string): boolean =>
    scope === 'user' || isInstructionCandidateAllowed(candidate, configured)
  const base = input.baseDir !== undefined ? resolve(input.baseDir) : await findProjectBase(cwd, config.projectRootMarkers)

  // Dedupe by absolute path first, keeping source order.
  const seenPaths = new Set<string>()
  const classified: Array<{
    file: NativeMemoryFile
    resolvedPath: string
    dir: string
    candidate: string
    scope: NativeMemoryFile['scope']
  }> = []
  for (const file of input.files) {
    const resolvedPath = resolve(file.path)
    if (seenPaths.has(resolvedPath)) continue
    seenPaths.add(resolvedPath)
    const { candidate, dir } = classifyInstructionFile(resolvedPath, file.scope)
    // Candidate lists govern per-directory project candidates; a source's
    // user-global convention stays fixed (DSH user-global parity).
    if (!isAllowedEntry(file.scope, candidate)) continue
    classified.push({ file, resolvedPath, dir, candidate, scope: file.scope })
  }

  // User-global files first (input order); project directories ordered
  // broad→specific: ancestors of cwd shallow→deep, then descendant scopes
  // shallow→deep, then unrelated chains (worktree origin) in source order.
  // Sorting by path relationship — not by first appearance — keeps precedence
  // right when different sources contribute different directories.
  const userFiles = classified.filter((entry) => entry.scope === 'user')
  const projectFiles = classified.filter((entry) => entry.scope !== 'user')
  const cwdResolved = resolve(cwd)
  const allDirs: string[] = []
  const addDir = (dir: string): void => {
    if (!allDirs.includes(dir)) allDirs.push(dir)
  }
  for (const entry of projectFiles) addDir(entry.dir)
  for (const dir of input.options?.activeDirs ?? []) addDir(resolve(dir))
  const depthOf = (dir: string): number => resolve(dir).split(sep).length
  const ancestors = allDirs
    .filter((dir) => isWithinDirectory(dir, cwdResolved))
    .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b))
  const descendants = allDirs
    .filter((dir) => dir !== cwdResolved && isWithinDirectory(cwdResolved, dir))
    .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b))
  const others = allDirs.filter((dir) => !ancestors.includes(dir) && !descendants.includes(dir))
  const dirOrder = [...ancestors, ...descendants, ...others]

  const toFile = (
    entry: (typeof classified)[number],
    dirKey: string,
    displayPath: string,
  ): NativeInstructionFile => ({
    path: entry.resolvedPath,
    displayPath,
    scope: entry.scope,
    dirKey,
    candidate: entry.candidate,
    content: entry.file.content,
    digest: instructionDigest(entry.file.content),
    trimmedDigest: trimmedInstructionDigest(entry.file.content),
    dir: entry.dir,
    ...(entry.file.source !== undefined ? { source: entry.file.source } : {}),
  })

  const ordered: NativeInstructionFile[] = []
  // Per candidate group (directory; user-global roots share one group), the
  // first candidate in rank order owns its trimmed content — a CLAUDE.md that
  // duplicates (or symlinks) its AGENTS.md renders once.
  const seenTrimmed = new Map<string, Set<string>>()
  const accept = (file: NativeInstructionFile): void => {
    const group = instructionCandidateGroupKey(file.dirKey, file.scope)
    const kept = seenTrimmed.get(group) ?? new Set<string>()
    if (kept.has(file.trimmedDigest)) return
    kept.add(file.trimmedDigest)
    seenTrimmed.set(group, kept)
    ordered.push(file)
  }

  for (const entry of userFiles) {
    const dirKey = userInstructionDirKey(entry.resolvedPath, userRoots)
    accept(toFile(entry, dirKey, userDisplayPath(entry.resolvedPath)))
  }
  for (const dir of dirOrder) {
    const relDir = posixRelative(base, dir)
    const dirKey = relDir === '' ? '.' : relDir
    const entries = projectFiles
      .filter((entry) => entry.dir === dir)
      .sort((a, b) => (candidateRank.get(a.candidate) ?? unlistedRank) - (candidateRank.get(b.candidate) ?? unlistedRank)
        || a.resolvedPath.localeCompare(b.resolvedPath))
    for (const entry of entries) {
      accept(toFile(entry, dirKey, posixRelative(base, entry.resolvedPath)))
    }
  }

  const unavailableScopes: string[] = []
  const seenUnavailable = new Set<string>()
  for (const entry of input.unavailable ?? []) {
    const resolvedPath = resolve(entry.path)
    const { candidate, dir } = classifyInstructionFile(resolvedPath, entry.scope)
    if (!isAllowedEntry(entry.scope, candidate)) continue
    const relDir = entry.scope === 'user' ? '' : posixRelative(base, dir)
    const dirKey = entry.scope === 'user'
      ? userInstructionDirKey(resolvedPath, userRoots)
      : (relDir === '' ? '.' : relDir)
    const scope = scopedInstructionFileKey(dirKey, entry.scope, candidate)
    if (seenUnavailable.has(scope)) continue
    seenUnavailable.add(scope)
    unavailableScopes.push(scope)
  }

  const identity = JSON.stringify({ cwd, base, config: serializeWorkspaceInstructionConfig(config) })
  return {
    files: ordered,
    isGitRepo: input.isGitRepo,
    identity,
    ...(unavailableScopes.length > 0 ? { unavailableScopes } : {}),
  }
}