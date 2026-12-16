// Workspace-instruction controller: folds the visible instruction state out of
// the model history, reconciles it against the host's instruction reader, and
// emits durable sourced user messages (baseline / replacement / change batch).
// Stateless across instances: the history IS the state, so compaction, resume
// and fork need no separate persisted shadow.

import { resolve } from 'node:path'
import type {
  NativeInstructionFile,
  NativeInstructionReadResult,
  NativeMemoryPort,
  NativeMemoryReadResult,
} from './ports.js'
import { createUserMessage, type RequestMessage, type UserMessage } from './vocabulary/message.js'
import {
  classifyInstructionFile,
  instructionCandidateGroupKey,
  instructionDigest,
  instructionDirOfCandidate,
  instructionGroupOfScopeDir,
  isWithinDirectory,
  resolveInstructionTouch,
  scopedInstructionFileKey,
  trimmedInstructionDigest,
  USER_GLOBAL_DIR_KEY,
} from './vocabulary/instruction-files.js'
import {
  isAgentInstructionsSource,
  parseAgentInstructionScopeKey,
  type AgentInstructionChange,
  type AgentInstructionsMessageSource,
} from './vocabulary/source.js'
import {
  renderInstructionBaseline,
  renderInstructionChanges,
  type InstructionChangeItem,
} from './prompt/instructions.js'
import type { WorkspaceInstructionConfig } from '../../../shared/workspace-instructions.js'
import {
  DEFAULT_WORKSPACE_INSTRUCTION_CONFIG,
  serializeWorkspaceInstructionConfig,
} from '../../../shared/workspace-instructions.js'

export interface InstructionReconcileResult {
  message: UserMessage
  /** Files actually written into this message (baseline/added/updated). */
  loaded: NativeInstructionFile[]
}

interface VisibleInstruction {
  path: string
  digest: string
  absolutePath?: string
  fileScope?: 'user' | 'project' | 'local'
  candidate: string
  dirKey: string
  dir: string
  /** Contributing source id, for mapping a source-level failure back to the
   *  directory group(s) it owns. */
  source?: string
}

function instructionSourceOf(message: RequestMessage): AgentInstructionsMessageSource | null {
  if (message.role !== 'user') return null
  const source = (message as { source?: unknown }).source
  return isAgentInstructionsSource(source) ? source : null
}

function visibleDirOf(absolutePath: string | undefined, candidate: string): string {
  return absolutePath === undefined ? '' : instructionDirOfCandidate(absolutePath, candidate)
}

function foldVisible(history: readonly RequestMessage[]): {
  visible: Map<string, VisibleInstruction>
  baselineIdentity: string | null
  hasBaseline: boolean
} {
  const visible = new Map<string, VisibleInstruction>()
  let baselineIdentity: string | null = null
  let hasBaseline = false
  for (const message of history) {
    const source = instructionSourceOf(message)
    if (source === null) continue
    if (source.baseline === true) {
      hasBaseline = true
      baselineIdentity = source.baselineIdentity ?? null
    }
    for (const change of source.changes) {
      if (change.action === 'remove') {
        visible.delete(change.scope)
        continue
      }
      const { dirKey, candidate } = parseAgentInstructionScopeKey(change.scope)
      visible.set(change.scope, {
        path: change.path,
        digest: change.digest ?? '',
        absolutePath: change.absolutePath,
        fileScope: change.fileScope,
        candidate,
        dirKey,
        dir: change.fileScope === 'user' ? '' : visibleDirOf(change.absolutePath, candidate),
        ...(change.source !== undefined ? { source: change.source } : {}),
      })
    }
  }
  return { visible, baselineIdentity, hasBaseline }
}

/** Adapt a legacy flat memory read (a port with only `read`) into the
 *  instruction-file shape: candidate classification, trimmed dedupe per
 *  directory group, user files first. Identity keys on cwd only so content or
 *  file-set changes surface as change batches, not full replacements. */
function instructionReadFromLegacy(
  result: NativeMemoryReadResult,
  cwd: string,
  maxBytes: number,
): NativeInstructionReadResult {
  const files: NativeInstructionFile[] = []
  const seenPaths = new Set<string>()
  const seenTrimmed = new Map<string, Set<string>>()
  for (const file of result.files) {
    const path = resolve(file.path)
    if (seenPaths.has(path)) continue
    seenPaths.add(path)
    const { candidate, dir } = classifyInstructionFile(path, file.scope)
    const dirKey = file.scope === 'user' ? USER_GLOBAL_DIR_KEY : dir
    const group = instructionCandidateGroupKey(dirKey, file.scope)
    const trimmedDigest = trimmedInstructionDigest(file.content)
    const kept = seenTrimmed.get(group) ?? new Set<string>()
    if (kept.has(trimmedDigest)) continue
    kept.add(trimmedDigest)
    seenTrimmed.set(group, kept)
    files.push({
      path,
      displayPath: file.path,
      scope: file.scope,
      dirKey,
      candidate,
      content: file.content,
      digest: instructionDigest(file.content),
      trimmedDigest,
      dir,
      ...(file.source !== undefined ? { source: file.source } : {}),
    })
  }
  const ordered = [...files.filter((f) => f.scope === 'user'), ...files.filter((f) => f.scope !== 'user')]
  const identity = JSON.stringify({ legacy: true, cwd: resolve(cwd), maxBytes })
  const unavailableScopes: string[] = []
  const seenUnavailable = new Set<string>()
  for (const entry of result.unavailable ?? []) {
    const path = resolve(entry.path)
    const { candidate, dir } = classifyInstructionFile(path, entry.scope)
    const dirKey = entry.scope === 'user' ? USER_GLOBAL_DIR_KEY : dir
    const scope = scopedInstructionFileKey(dirKey, entry.scope, candidate)
    if (seenUnavailable.has(scope)) continue
    seenUnavailable.add(scope)
    unavailableScopes.push(scope)
  }
  return {
    files: ordered,
    isGitRepo: result.isGitRepo,
    identity,
    ...(unavailableScopes.length > 0 ? { unavailableScopes } : {}),
  }
}

/** Persisted scope key for one instruction file: project directories that
 *  collide with reserved user dir keys are escaped here, user roots keep their
 *  distinct logical keys (`user-global` / `agents-global`). */
function scopeKeyOf(file: Pick<NativeInstructionFile, 'dirKey' | 'scope' | 'candidate'>): string {
  return scopedInstructionFileKey(file.dirKey, file.scope, file.candidate)
}

export interface NativeInstructionControllerOptions {
  port: NativeMemoryPort
  cwd: () => string
  /** Live workspace-instruction config getter (budget, candidate identity
   *  via the host read). Absent = built-in defaults. */
  getConfig?: () => WorkspaceInstructionConfig
}

/** Directory groups held back this read: every group with an unreadable
 *  candidate, plus every visible group owned by a source that failed as a
 *  whole. */
function blockedDirsOf(
  visible: Map<string, VisibleInstruction>,
  read: NativeInstructionReadResult,
): Set<string> {
  const blocked = new Set<string>()
  for (const scope of read.unavailableScopes ?? []) {
    blocked.add(instructionGroupOfScopeDir(parseAgentInstructionScopeKey(scope).dirKey))
  }
  const failedSources = new Set(read.unavailableSources ?? [])
  if (failedSources.size > 0) {
    for (const entry of visible.values()) {
      if (entry.source !== undefined && failedSources.has(entry.source)) {
        blocked.add(instructionCandidateGroupKey(entry.dirKey, entry.fileScope ?? 'project'))
      }
    }
  }
  return blocked
}

export class NativeInstructionController {
  private readonly port: NativeMemoryPort
  private readonly cwd: () => string
  private readonly getConfig: () => WorkspaceInstructionConfig
  private cachedRead: NativeInstructionReadResult | null = null
  private cachedKey: string | null = null
  private dirty = true
  /** Descendant directories touched by successful file tools this session;
   *  kept for the session so later edits/removals in them stay visible. */
  private readonly touchedDirs = new Set<string>()
  /** Desired files omitted by the per-chain budget, keyed by scope → digest:
   *  suppressed until their content changes so a too-large file does not
   *  re-emit every round. */
  private readonly suppressed = new Map<string, string>()
  private gitRepo = false

  constructor(opts: NativeInstructionControllerOptions) {
    this.port = opts.port
    this.cwd = opts.cwd
    this.getConfig = opts.getConfig ?? (() => DEFAULT_WORKSPACE_INSTRUCTION_CONFIG)
  }

  /** The live config, or null when workspace instructions are disabled
   *  (`maxBytes <= 0`). */
  private currentConfig(): WorkspaceInstructionConfig | null {
    const config = this.getConfig()
    return config.maxBytes <= 0 ? null : config
  }

  /** Last read's repository fact, for the `# Environment` block. */
  isGitRepo(): boolean {
    return this.gitRepo
  }

  /** Working directory changed: drop cached reads/discovery so the next
   *  reconcile emits a complete replacement baseline. */
  invalidate(): void {
    this.cachedRead = null
    this.cachedKey = null
    this.dirty = true
    this.touchedDirs.clear()
    this.suppressed.clear()
    this.gitRepo = false
  }

  /** A successful first-party Read/Write/Edit reached `filePath`; re-read on
   *  the next round (picks up edits/removals in known scopes) and probe the
   *  directories between cwd and the file for nested instructions. */
  noteTouched(filePath: string): void {
    const touch = resolveInstructionTouch(this.cwd(), filePath)
    if (touch === null) return
    this.dirty = true
    for (const dir of touch.dirs) this.touchedDirs.add(dir)
  }

  /** Turn-start refresh: re-reads the chain so edits land on the next turn
   *  (and populates the git fact for the per-turn system overlay). */
  async prepare(history: readonly RequestMessage[]): Promise<void> {
    const config = this.currentConfig()
    if (config === null) return
    const { visible } = foldVisible(history)
    await this.ensureRead(this.activeDirs(visible), config, true)
  }

  private activeDirs(visible: Map<string, VisibleInstruction>): string[] {
    const root = resolve(this.cwd())
    const dirs = new Set<string>()
    for (const entry of visible.values()) {
      if (entry.fileScope === 'user' || entry.dir === '') continue
      // Only descendant scopes under the current cwd are nested probes; the
      // baseline chain (cwd itself and its ancestors) is re-read by the host.
      if (entry.dir !== root && isWithinDirectory(root, entry.dir)) dirs.add(entry.dir)
    }
    for (const dir of this.touchedDirs) {
      if (isWithinDirectory(root, dir)) dirs.add(dir)
    }
    return [...dirs].sort()
  }

  private async ensureRead(
    activeDirs: readonly string[],
    config: WorkspaceInstructionConfig,
    force = false,
  ): Promise<NativeInstructionReadResult> {
    const cwd = resolve(this.cwd())
    const key = JSON.stringify({ cwd, activeDirs, config: serializeWorkspaceInstructionConfig(config) })
    if (!force && !this.dirty && this.cachedRead !== null && this.cachedKey === key) return this.cachedRead
    let result: NativeInstructionReadResult
    if (this.port.readInstructions !== undefined) {
      result = await this.port.readInstructions(cwd, { activeDirs })
    } else {
      result = instructionReadFromLegacy(await this.port.read(cwd), cwd, config.maxBytes)
    }
    this.cachedRead = result
    this.cachedKey = key
    this.dirty = false
    this.gitRepo = result.isGitRepo
    return result
  }

  async reconcile(history: readonly RequestMessage[]): Promise<InstructionReconcileResult | null> {
    return (await this.reconcileWithStatus(history)).result
  }

  /** Reconcile and report whether any directory group was held back this
   *  pass. The status is part of the return value (no cross-call mutable
   *  state) so concurrent nested reconciles cannot overwrite each other. */
  async reconcileWithStatus(history: readonly RequestMessage[]): Promise<{
    result: InstructionReconcileResult | null
    blocked: boolean
  }> {
    const config = this.currentConfig()
    if (config === null) return { result: null, blocked: false }
    const { visible, baselineIdentity, hasBaseline } = foldVisible(history)
    const read = await this.ensureRead(this.activeDirs(visible), config)
    const desired = new Map<string, NativeInstructionFile>()
    for (const file of read.files) {
      desired.set(scopeKeyOf(file), file)
    }
    const blockedDirs = blockedDirsOf(visible, read)
    const blocked = blockedDirs.size > 0 || (read.unavailableSources?.length ?? 0) > 0
    const result = !hasBaseline || baselineIdentity !== read.identity
      ? this.reconcileBaseline(visible, hasBaseline, read, desired, blockedDirs, config.maxBytes)
      : this.reconcileChanges(visible, read, desired, blockedDirs, config.maxBytes)
    return { result, blocked }
  }

  private reconcileBaseline(
    visible: Map<string, VisibleInstruction>,
    replace: boolean,
    read: NativeInstructionReadResult,
    desired: Map<string, NativeInstructionFile>,
    blockedDirs: ReadonlySet<string>,
    maxBytes: number,
  ): InstructionReconcileResult | null {
    // A "complete baseline" must never claim to replace earlier instructions
    // while one of its directory groups is unreadable: the old visible entries
    // cannot be re-rendered (their content is not in history state), so defer
    // the replacement until every group is readable again.
    if (replace && blockedDirs.size > 0) return null
    const rendered = renderInstructionBaseline(read.files, { maxBytes, replace })
    if (!replace && rendered.text === '') return null
    // Suppression only lasts while the desired digest is unchanged.
    for (const scope of [...this.suppressed.keys()]) {
      const file = desired.get(scope)
      if (file === undefined || this.suppressed.get(scope) !== file.digest) this.suppressed.delete(scope)
    }
    const changes: AgentInstructionChange[] = []
    const representedScopes = new Set<string>()
    for (const file of rendered.represented) {
      const scope = scopeKeyOf(file)
      representedScopes.add(scope)
      this.suppressed.delete(scope)
      changes.push({
        action: 'set',
        scope,
        path: file.displayPath,
        digest: file.digest,
        absolutePath: file.path,
        fileScope: file.scope,
        ...(file.source !== undefined ? { source: file.source } : {}),
      })
    }
    for (const [scope, file] of desired) {
      if (!representedScopes.has(scope)) this.suppressed.set(scope, file.digest)
    }
    if (replace) {
      for (const [scope, entry] of visible) {
        if (!representedScopes.has(scope)) changes.push({ action: 'remove', scope, path: entry.path })
      }
    }
    const source: AgentInstructionsMessageSource = {
      kind: 'agent-instructions',
      form: 'instructions',
      baseline: true,
      baselineIdentity: read.identity,
      changes,
    }
    const message = createUserMessage({ content: [{ type: 'text', text: rendered.text }], source })
    return { message, loaded: rendered.represented }
  }

  private reconcileChanges(
    visible: Map<string, VisibleInstruction>,
    read: NativeInstructionReadResult,
    desired: Map<string, NativeInstructionFile>,
    blockedDirs: ReadonlySet<string>,
    maxBytes: number,
  ): InstructionReconcileResult | null {
    const items: InstructionChangeItem[] = []
    const desiredScopes = new Set(desired.keys())
    // Suppression only lasts while the desired digest is unchanged.
    for (const scope of [...this.suppressed.keys()]) {
      const file = desired.get(scope)
      if (file === undefined || this.suppressed.get(scope) !== file.digest) this.suppressed.delete(scope)
    }
    for (const file of read.files) {
      // Group rollback: a directory with an unreadable candidate holds all of
      // its changes until every candidate in the group is readable again.
      if (blockedDirs.has(instructionCandidateGroupKey(file.dirKey, file.scope))) continue
      const scope = scopeKeyOf(file)
      if (this.suppressed.get(scope) === file.digest) continue
      const entry = visible.get(scope)
      if (entry === undefined) {
        items.push({
          change: {
            action: 'set',
            scope,
            path: file.displayPath,
            digest: file.digest,
            absolutePath: file.path,
            fileScope: file.scope,
            ...(file.source !== undefined ? { source: file.source } : {}),
          },
          file,
        })
      } else if (entry.digest !== file.digest) {
        items.push({
          change: {
            action: 'replace',
            scope,
            path: file.displayPath,
            digest: file.digest,
            absolutePath: file.path,
            fileScope: file.scope,
            ...(file.source !== undefined ? { source: file.source } : {}),
          },
          file,
        })
      }
    }
    for (const [scope, entry] of visible) {
      if (blockedDirs.has(instructionCandidateGroupKey(entry.dirKey, entry.fileScope ?? 'project'))) continue
      if (!desiredScopes.has(scope)) items.push({ change: { action: 'remove', scope, path: entry.path } })
    }
    if (items.length === 0) return null
    const rendered = renderInstructionChanges(items, { maxBytes })
    for (const omitted of rendered.omitted) {
      const file = desired.get(omitted.scope)
      if (file !== undefined) this.suppressed.set(omitted.scope, file.digest)
    }
    if (rendered.text === '' || rendered.changes.length === 0) return null
    const represented = new Set(rendered.changes.map((change) => change.scope))
    const loaded = items
      .filter((item) => item.file !== undefined
        && represented.has(item.change.scope)
        && (item.change.action === 'set' || item.change.action === 'replace'))
      .map((item) => item.file as NativeInstructionFile)
    const source: AgentInstructionsMessageSource = {
      kind: 'agent-instructions',
      form: 'instructions',
      changes: rendered.changes,
    }
    const message = createUserMessage({ content: [{ type: 'text', text: rendered.text }], source })
    return { message, loaded }
  }
}