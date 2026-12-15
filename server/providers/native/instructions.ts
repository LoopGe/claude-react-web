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
  instructionDigest,
  instructionDirOfCandidate,
  isWithinDirectory,
  resolveInstructionTouch,
  trimmedInstructionDigest,
} from './vocabulary/instruction-files.js'
import {
  agentInstructionScopeKey,
  isAgentInstructionsSource,
  parseAgentInstructionScopeKey,
  type AgentInstructionChange,
  type AgentInstructionsMessageSource,
} from './vocabulary/source.js'
import {
  INSTRUCTION_CHAIN_MAX_BYTES,
  renderInstructionBaseline,
  renderInstructionChanges,
  type InstructionChangeItem,
} from './prompt/instructions.js'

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
      })
    }
  }
  return { visible, baselineIdentity, hasBaseline }
}

/** Adapt a legacy flat memory read (a port with only `read`) into the
 *  instruction-file shape: candidate classification, trimmed dedupe per
 *  directory group, user files first. Identity keys on cwd only so content or
 *  file-set changes surface as change batches, not full replacements. */
function instructionReadFromLegacy(result: NativeMemoryReadResult, cwd: string): NativeInstructionReadResult {
  const files: NativeInstructionFile[] = []
  const seenPaths = new Set<string>()
  const seenTrimmed = new Map<string, Set<string>>()
  for (const file of result.files) {
    const path = resolve(file.path)
    if (seenPaths.has(path)) continue
    seenPaths.add(path)
    const { candidate, dir } = classifyInstructionFile(path, file.scope)
    const dirKey = file.scope === 'user' ? 'user-global' : dir
    const trimmedDigest = trimmedInstructionDigest(file.content)
    const kept = seenTrimmed.get(dirKey) ?? new Set<string>()
    if (kept.has(trimmedDigest)) continue
    kept.add(trimmedDigest)
    seenTrimmed.set(dirKey, kept)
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
    })
  }
  const ordered = [...files.filter((f) => f.scope === 'user'), ...files.filter((f) => f.scope !== 'user')]
  const identity = JSON.stringify({ legacy: true, cwd: resolve(cwd) })
  return { files: ordered, isGitRepo: result.isGitRepo, identity }
}

export interface NativeInstructionControllerOptions {
  port: NativeMemoryPort
  cwd: () => string
  maxBytes?: number
}

export class NativeInstructionController {
  private readonly port: NativeMemoryPort
  private readonly cwd: () => string
  private readonly maxBytes: number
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
    this.maxBytes = opts.maxBytes ?? INSTRUCTION_CHAIN_MAX_BYTES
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
    const { visible } = foldVisible(history)
    await this.ensureRead(this.activeDirs(visible), true)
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

  private async ensureRead(activeDirs: readonly string[], force = false): Promise<NativeInstructionReadResult> {
    const cwd = resolve(this.cwd())
    const key = JSON.stringify({ cwd, activeDirs })
    if (!force && !this.dirty && this.cachedRead !== null && this.cachedKey === key) return this.cachedRead
    let result: NativeInstructionReadResult
    if (this.port.readInstructions !== undefined) {
      result = await this.port.readInstructions(cwd, { activeDirs })
    } else {
      result = instructionReadFromLegacy(await this.port.read(cwd), cwd)
    }
    this.cachedRead = result
    this.cachedKey = key
    this.dirty = false
    this.gitRepo = result.isGitRepo
    return result
  }

  async reconcile(history: readonly RequestMessage[]): Promise<InstructionReconcileResult | null> {
    const { visible, baselineIdentity, hasBaseline } = foldVisible(history)
    const read = await this.ensureRead(this.activeDirs(visible))
    const desired = new Map<string, NativeInstructionFile>()
    for (const file of read.files) {
      desired.set(agentInstructionScopeKey(file.dirKey, file.candidate), file)
    }

    if (!hasBaseline || baselineIdentity !== read.identity) {
      return this.reconcileBaseline(visible, hasBaseline, read, desired)
    }
    return this.reconcileChanges(visible, read, desired)
  }

  private reconcileBaseline(
    visible: Map<string, VisibleInstruction>,
    replace: boolean,
    read: NativeInstructionReadResult,
    desired: Map<string, NativeInstructionFile>,
  ): InstructionReconcileResult | null {
    const rendered = renderInstructionBaseline(read.files, { maxBytes: this.maxBytes, replace })
    if (!replace && rendered.text === '') return null
    // Suppression only lasts while the desired digest is unchanged.
    for (const scope of [...this.suppressed.keys()]) {
      const file = desired.get(scope)
      if (file === undefined || this.suppressed.get(scope) !== file.digest) this.suppressed.delete(scope)
    }
    const changes: AgentInstructionChange[] = []
    const representedScopes = new Set<string>()
    for (const file of rendered.represented) {
      const scope = agentInstructionScopeKey(file.dirKey, file.candidate)
      representedScopes.add(scope)
      this.suppressed.delete(scope)
      changes.push({
        action: 'set',
        scope,
        path: file.displayPath,
        digest: file.digest,
        absolutePath: file.path,
        fileScope: file.scope,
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
  ): InstructionReconcileResult | null {
    const items: InstructionChangeItem[] = []
    const desiredScopes = new Set(desired.keys())
    // Suppression only lasts while the desired digest is unchanged.
    for (const scope of [...this.suppressed.keys()]) {
      const file = desired.get(scope)
      if (file === undefined || this.suppressed.get(scope) !== file.digest) this.suppressed.delete(scope)
    }
    for (const file of read.files) {
      const scope = agentInstructionScopeKey(file.dirKey, file.candidate)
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
          },
          file,
        })
      }
    }
    for (const [scope, entry] of visible) {
      if (!desiredScopes.has(scope)) items.push({ change: { action: 'remove', scope, path: entry.path } })
    }
    if (items.length === 0) return null
    const rendered = renderInstructionChanges(items, { maxBytes: this.maxBytes })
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