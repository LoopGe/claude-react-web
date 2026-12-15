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
  instructionDigest,
  isWithinDirectory,
  trimmedInstructionDigest,
} from '../providers/native/vocabulary/instruction-files.js'
import { agentInstructionScopeKey } from '../providers/native/vocabulary/source.js'

/** Per-directory candidate order (broad base files, dot-dir variant, local overlays). */
export const INSTRUCTION_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.claude/CLAUDE.md',
  'AGENTS.local.md',
  'CLAUDE.local.md',
] as const

const CANDIDATE_RANK = new Map<string, number>(INSTRUCTION_CANDIDATES.map((name, index) => [name, index]))

function posixRelative(from: string, to: string): string {
  return relative(from, to).split(sep).join('/')
}

/** Nearest `.git` marker (dir or worktree pointer file) marks the display
 *  base; a non-git cwd is its own base. */
async function findBase(cwd: string): Promise<string> {
  let current = resolve(cwd)
  for (;;) {
    const marker = await stat(join(current, '.git')).catch(() => null)
    if (marker !== null) return current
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
  /** Override for the display-path base (tests); default = nearest `.git`
   *  ancestor (worktree root counts as its own base) or cwd. */
  baseDir?: string
}

export async function composeInstructions(input: ComposeInstructionInput): Promise<NativeInstructionReadResult> {
  const cwd = resolve(input.cwd)
  const base = input.baseDir !== undefined ? resolve(input.baseDir) : await findBase(cwd)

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
    const kept = seenTrimmed.get(file.dirKey) ?? new Set<string>()
    if (kept.has(file.trimmedDigest)) return
    kept.add(file.trimmedDigest)
    seenTrimmed.set(file.dirKey, kept)
    ordered.push(file)
  }

  for (const entry of userFiles) {
    accept(toFile(entry, 'user-global', userDisplayPath(entry.resolvedPath)))
  }
  for (const dir of dirOrder) {
    const relDir = posixRelative(base, dir)
    const dirKey = relDir === '' ? '.' : relDir
    const entries = projectFiles
      .filter((entry) => entry.dir === dir)
      .sort((a, b) => (CANDIDATE_RANK.get(a.candidate) ?? 99) - (CANDIDATE_RANK.get(b.candidate) ?? 99)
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
    const relDir = entry.scope === 'user' ? '' : posixRelative(base, dir)
    const dirKey = entry.scope === 'user' ? 'user-global' : (relDir === '' ? '.' : relDir)
    const scope = agentInstructionScopeKey(dirKey, candidate)
    if (seenUnavailable.has(scope)) continue
    seenUnavailable.add(scope)
    unavailableScopes.push(scope)
  }

  const identity = JSON.stringify({ cwd, base, candidates: INSTRUCTION_CANDIDATES })
  return {
    files: ordered,
    isGitRepo: input.isGitRepo,
    identity,
    ...(unavailableScopes.length > 0 ? { unavailableScopes } : {}),
  }
}