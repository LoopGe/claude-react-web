// Session metadata persistence.
//
// The SDK itself writes full conversation history to ~/.claude/projects/;
// we only need to remember which sessions existed, their metadata, and
// whether they're resumable. On startup we load this list so dormant
// sessions can appear in the UI as "hibernated" — the user clicks to
// resume and we spin up a fresh Query with `options.resume = <id>`.
//
// Storage is a single JSON file in stateDir (default ~/.claude-react-web/).
// Writes are atomic (tmp + rename) and debounced so a burst of updates
// doesn't thrash the disk. We never block the API path on the write —
// callers fire-and-forget via upsert/remove; shutdown() flushes.

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { EffortLevel, PermissionMode } from '../shared/sdk-shapes/index.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import { JsonFileStore, DEFAULT_DIR_NAME } from './json-file-store.js'
import type { JsonFileStoreOptions } from './json-file-store.js'
import { acquireFileWriteLease } from './providers/native/session-log/lease.js'
import { createLogger } from './log.js'
import { normalizeAdditionalDirectories } from './additional-directories.js'
import { validateSessionHooksConfig, type SessionHooksConfig } from '../shared/hooks.js'
import { coerceThinkingSetting, type SessionMemorySettings, type ThinkingSetting, type WorktreeInfo } from '../shared/session-info.js'
import { migrateLegacyGitToolsKey } from '../shared/first-party.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import { isTranscriptDetailMode } from '../shared/transcript-detail.js'

const log = createLogger('persistence')

/** Metadata we need to resurrect a session. Deliberately a subset of
 *  Options — no auth tokens, no full SDK config. Everything here must
 *  be safe to ship to the frontend inside SessionInfo. */
export interface SessionMeta {
  id: string
  provider?: string
  createdAt: number
  lastActivityAt: number
  cwd?: string
  model?: string
  /** Start-as custom agent name (described in the agent-definitions store).
   *  Persisted so resume/restart/fork keep spinning the session in the same
   *  persona; dropped (with a warning) if the def is later deleted/disabled. */
  agent?: string
  /** Provider profile id this session is pinned to. Persisted so
   *  resume/fork/clear keep the pin. */
  profileId?: string
  permissionMode?: SdkAgentPermissionMode
  title?: string
  /** Anthropic beta flags forwarded verbatim to the SDK on every
   *  re-spawn (restart / resume / fork). Persists the 1M-context flag
   *  for Sonnet 4 across server restarts. */
  betas?: string[]
  /** User intent: whether fast mode was requested. Re-applied to the SDK
   *  on re-spawn (resume / restart). Only the intent is persisted — the
   *  SDK's runtime fast_mode_state is re-reported after respawn. */
  fastMode?: boolean
  /** Per-session auto-memory settings (enable / directory / auto-dream).
   *  Re-applied to the SDK via applyFlagSettings on every re-spawn. The
   *  whole object is undefined when no memory key has been pinned. */
  memory?: SessionMemorySettings

  /** User intent: reasoning effort level. Re-applied to the SDK on
   *  re-spawn (resume / restart / fork). */
  effortLevel?: EffortLevel
  /** User intent: extended-thinking configuration (SDK ThinkingConfig
   *  shape). Re-applied to the SDK on re-spawn (resume / restart / fork). */
  thinking?: ThinkingSetting
  /** User intent: API-side task budget in tokens (SDK Options.taskBudget).
   *  Pure spawn-time key — no Settings entry and no control method — so it
   *  re-applies to the SDK only on re-spawn (resume / restart / fork); a
   *  running session is never contacted. */
  taskBudget?: { total: number }
  /** Spawn intent: the auto-compact window chosen on the New session form
   *  (absolute tokens; undefined = auto). Folded into
   *  `Options.settings.autoCompactWindow` on EVERY spawn (create / resume /
   *  fork / clear / restart). Both providers consume it at spawn as a policy
   *  window clamped under the model window (native derives its threshold from
   *  `min(modelWindow, pin)`). Spawn-time-only plumbing, like taskBudget: the
   *  pin re-applies on re-spawn and never touches a running subprocess.
   *  claude's runtime `applyFlagSettings` channel is inert for this key
   *  (docs/research/2026-11-25-claude-cli-auto-compact.md §4.2.1), corroborating
   *  the spawn-only contract. */
  autoCompactWindow?: number
  /** Structured hook configuration applied via Query.applyFlagSettings(). */
  hooks?: SessionHooksConfig
  /** User intent: directories the session may access beyond its cwd (SDK
   *  `Options.additionalDirectories` / CLI `--add-dir`). Persisted as the
   *  normalized absolute list so resume / restart / fork keep the same reach.
   *  Pure spawn-time key — no Settings entry and no control method — so it
   *  re-applies only on re-spawn. claude forwards it to the CLI; native widens
   *  its file-tool containment roots with it. */
  additionalDirectories?: string[]
  /** Monotonic counter of user turns seen; used as a rough "is there
   *  anything to resume?" hint for the UI. */
  messageCount: number
  /** Present once the underlying Query has finished or errored. Terminated
   *  sessions stay in the index (so the user can read the transcript), but
   *  resume() refuses to re-spawn them. */
  terminated: boolean
  terminatedReason?: string
  error?: string
  /** Epoch ms of the last completed turn. Used by the frontend to flag
   *  unread badges when a turn completes while the user is looking at
   *  another session. */
  lastTurnAt?: number
  /** Snapshot of HEAD captured when the session was first spawned.
   *  Survives across process restarts so the session-anchored diff routes
   *  stay anchored even if the server is bounced mid-conversation. */
  gitStartSha?: string
  /** Work-tree top level captured at spawn. See Session.repoRoot. */
  repoRoot?: string
  /** Worktree isolation metadata. Undefined = the session runs in the user's
   *  own checkout. Persisted; survives resume/restart. */
  worktree?: WorktreeInfo
  /** When present, this session is a Side Chat forked from the
   *  indicated parent session. Undefined for normal sessions. */
  parentId?: string
  /** For a Side Chat (parentId set): the uuid of the parent's last
   *  renderable message at fork time. The fork copies the parent's
   *  transcript verbatim into this session's on-disk file, then appends
   *  this session's own messages; this uuid is the boundary between them.
   *  History reads (getHistoryPage / resume seed / search) pass it as
   *  `afterUuid` so the inherited parent prefix is never surfaced in the
   *  Side Chat UI (it's reference-only context for the model). Undefined
   *  for non-Side-Chat sessions. */
  forkBoundaryUuid?: string
  /** Names of MCP servers the session was spawned with. Survives
   *  restarts so the client can compute "available" without relying
   *  on the flaky mcp-status SDK control request. */
  mcpServerNames?: string[]
  /** Compound keys (`<plugin>@<marketplace>`) of the plugin subset this
   *  session was spawned with. `undefined` = all enabled (default); `[]` =
   *  none. Persisted so resume/fork re-inject the same subset. */
  enabledPlugins?: string[]
  /** Per-session override for the pinned "current question" header.
   *  Undefined = inherit the global config default. Persisted so the
   *  override survives reload. */
  showPinnedUserMessage?: boolean
  /** Per-session override for idle auto-recap. Undefined = inherit the
   *  global config default. Persisted so the override survives reload. */
  autoRecap?: boolean
  /** Per-session transcript detail override. Undefined = inherit the global
   *  config default. Persisted so the override survives reload. */
  transcriptDetail?: TranscriptDetailMode
  /** User intent: per-session CLI debug logging. undefined = inherit the
   *  global config default. Persisted so resume/fork/restart keep the intent.
   *  Spawn-time only — takes effect on the next spawn. */
  cliDebug?: boolean
  /** Per-session override for the first-party `git-tools` git MCP server.
   *  Undefined = inherit the global config default. Persisted so the
   *  override survives reload. */
  appToolsGit?: boolean
  /** Per-session overrides for first-party tool servers (keyed by server
   *  name). `true`/`false` pin that server; `null` clears the override to
   *  inherit the global default. Persisted so the override survives reload. */
  firstPartyTools?: Record<string, boolean | null>
  /** True when the user explicitly slept this session (dormant) via the
   *  "Sleep" action. Distinguishes deliberate dormancy from a passive
   *  restart/crash dormant state so the client can skip auto-resume paths.
   *  Cleared on resume. Persisted so the intent survives a restart. */
  slept?: boolean
}

const FILE_NAME = 'sessions.json'

export function defaultStateDir(): string {
  return join(homedir(), DEFAULT_DIR_NAME)
}

export type PersistenceOptions = JsonFileStoreOptions

/**
 * SessionStore — owns the on-disk index and schedules debounced writes.
 *
 * Usage:
 *   const store = new SessionStore({ stateDir })
 *   await store.load()
 *   store.upsert(meta)
 *   store.remove(id)
 *   await store.flush()  // typically on SIGINT
 */
/** Contention on the shared sessions-index lock. The store waits briefly and
 *  retries; the base flush re-marks dirty when the wait budget is exhausted. */
class SessionStoreLockedError extends Error {
  constructor(message = 'sessions index is locked by another process') {
    super(message)
    this.name = 'SessionStoreLockedError'
  }
}

function sessionActivity(meta: SessionMeta): number {
  // createdAt is shared by both copies and would make a tie look "newer";
  // activity fields are the actual write order.
  return Math.max(meta.lastActivityAt ?? 0, meta.lastTurnAt ?? 0)
}

export class SessionStore extends JsonFileStore<SessionMeta> {
  /** Snapshot this store last loaded/wrote, used to distinguish a remote
   *  deletion from an entry this host never knew about. */
  private base = new Map<string, SessionMeta>()
  private localUpserts = new Set<string>()
  private localRemoves = new Set<string>()
  private clearAllRequested = false
  private pendingBase: Map<string, SessionMeta> | null = null
  private pendingUpserts = new Set<string>()
  private pendingRemoves = new Set<string>()

  constructor(opts: PersistenceOptions = {}) {
    super(opts, FILE_NAME, DEFAULT_DIR_NAME, 'persistence')
  }

  protected getKey(meta: SessionMeta): string {
    return meta.id
  }

  override upsert(meta: SessionMeta): void {
    super.upsert(meta)
    this.clearAllRequested = false
    this.localUpserts.add(meta.id)
    this.localRemoves.delete(meta.id)
  }

  override patch(key: string, partial: Partial<SessionMeta>): SessionMeta | undefined {
    const merged = super.patch(key, partial)
    if (merged !== undefined) {
      this.clearAllRequested = false
      this.localUpserts.add(key)
      this.localRemoves.delete(key)
    }
    return merged
  }

  override remove(key: string): void {
    const existed = this.has(key)
    super.remove(key)
    if (existed) {
      this.localRemoves.add(key)
      this.localUpserts.delete(key)
    }
  }

  override async clearAll(): Promise<void> {
    this.clearAllRequested = true
    this.localUpserts.clear()
    for (const id of this.index.keys()) this.localRemoves.add(id)
    await super.clearAll()
  }

  /** Serialize the sessions index across host processes. The debounced flush
   *  writes a full snapshot, so two hosts must read-merge-write under one
   *  cross-process lock or one host's newly created session disappears. */
  protected override async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = join(this.dir, `${FILE_NAME}.lock`)
    for (let attempt = 0; attempt < 100; attempt += 1) {
      let lease
      try {
        lease = acquireFileWriteLease(lockPath, () => new SessionStoreLockedError())
      } catch (err) {
        if (!(err instanceof SessionStoreLockedError)) throw err
        await new Promise((resolve) => setTimeout(resolve, 10))
        continue
      }
      try {
        return await fn()
      } finally {
        lease.release()
      }
    }
    throw new SessionStoreLockedError('sessions index lock is still held')
  }

  /** Merge the current on-disk index into this store before writing. Remote
   *  entries this host has never seen are adopted; local upserts/removes win;
   *  an entry present in `base` but gone from disk is a remote deletion. */
  protected override async prepareSnapshot(): Promise<void> {
    const remote = await this.readRemote()
    const merged = new Map<string, SessionMeta>()
    if (!this.clearAllRequested) {
      for (const meta of remote) merged.set(meta.id, meta)
    }
    for (const [id, local] of this.index) {
      if (this.localRemoves.has(id)) {
        merged.delete(id)
        continue
      }
      if (this.localUpserts.has(id)) {
        merged.set(id, local)
        continue
      }
      const remoteEntry = merged.get(id)
      if (remoteEntry === undefined) {
        // A previously known entry that the other host deleted; do not
        // resurrect it. A never-known local entry (no base) stays.
        if (!this.base.has(id)) merged.set(id, local)
        continue
      }
      // Ties go to the on-disk copy: an untouched local entry is the older
      // snapshot, while a locally touched one was handled above.
      merged.set(id, sessionActivity(remoteEntry) >= sessionActivity(local) ? remoteEntry : local)
    }
    // Remote entries absent from the local index are still subject to a local
    // removal (the base loop only visits ids that are present locally).
    for (const id of this.localRemoves) merged.delete(id)
    this.pendingBase = new Map(merged)
    this.pendingUpserts = new Set(this.localUpserts)
    this.pendingRemoves = new Set(this.localRemoves)
    this.index.clear()
    for (const [id, meta] of merged) this.index.set(id, meta)
  }

  protected override afterWrite(items: SessionMeta[]): void {
    const written = new Map(items.map((meta) => [meta.id, meta]))
    if (this.pendingBase !== null) this.base = this.pendingBase
    for (const id of this.pendingUpserts) {
      // A mutation during the write replaced the object; keep its local flag
      // so the next merge cannot drop it.
      if (this.index.get(id) === written.get(id)) this.localUpserts.delete(id)
    }
    // Pending removes are committed by this write; a re-add during the write
    // is owned by localUpserts instead.
    for (const id of this.pendingRemoves) this.localRemoves.delete(id)
    this.pendingBase = null
    this.pendingUpserts.clear()
    this.pendingRemoves.clear()
    this.clearAllRequested = false
  }

  private async readRemote(): Promise<SessionMeta[]> {
    let raw: string
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    try {
      return this.parseItems(raw)
    } catch (err) {
      // The file was not readable as a SessionMeta array. Writing the local
      // state is still the least destructive recovery; log the reason.
      log.warn(`could not parse ${this.file} during merge; treating it as empty: ${
        err instanceof Error ? err.message : String(err)
      }`)
      return []
    }
  }

  /** Parse the on-disk JSON array into SessionMeta entries. */
  protected parseItems(raw: string): SessionMeta[] {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) {
      log.warn(`${this.file} is not an array; ignoring`)
      return []
    }
    const entries: SessionMeta[] = []
    for (const item of parsed) {
      const meta = coerceMeta(item)
      if (meta) entries.push(meta)
    }
    return entries
  }

  /** SessionMeta serialises as a JSON array. */
  protected serializeForWrite(items: SessionMeta[]): unknown {
    return items
  }

  /** Read the index from disk. A missing or corrupt file is treated as
   *  empty — we never want a bad file to prevent startup. */
  async load(): Promise<SessionMeta[]> {
    try {
      const raw = await fs.readFile(this.file, 'utf8')
      const entries = this.parseItems(raw)
      this.initEntries(entries)
      this.base = new Map(entries.map((meta) => [meta.id, meta]))
      this.localUpserts.clear()
      this.localRemoves.clear()
      this.clearAllRequested = false
      return entries
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code === 'ENOENT') return []
      log.warn(`failed to read ${this.file}: ${e.message}`)
      return []
    }
  }
}

/** Narrow untrusted JSON into the persisted `taskBudget` shape, or undefined.
 *  The ONE validator for the contract — used by coerceMeta (disk load),
 *  snapshotMeta (create intent), and both /sessions routes — so the rule
 *  cannot drift between write and read paths. Whole-token contract (rounded,
 *  matching the UI's parse): fractional token totals are not meaningful. */
export function coerceTaskBudget(v: unknown): { total: number } | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const total = (v as { total?: unknown }).total
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return undefined
  return { total: Math.round(total) }
}

/** The legacy-plan migration: `permissionMode: 'plan'` was a retired
 *  permission mode. Planning is no longer a session state at all (the model
 *  submits individual plans for review), so a persisted 'plan' only needs
 *  folding to the execution default. Idempotent; used by coerceMeta (disk
 *  load) and the create/resume paths that accept a legacy mode value. */
export function normalizeLegacyPlanPermissionMode(meta: {
  permissionMode?: PermissionMode
}): { permissionMode?: SdkAgentPermissionMode } {
  if (meta.permissionMode === 'plan') return { permissionMode: 'default' }
  return { permissionMode: meta.permissionMode }
}

/** Narrow and normalise untrusted JSON into a SessionMeta, or null if it's
 *  unusable. Forward-compatible: unknown extra fields are ignored. */
function coerceMeta(raw: unknown): SessionMeta | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : null
  if (!id) return null
  const createdAt = typeof r.createdAt === 'number' ? r.createdAt : Date.now()
  const lastActivityAt = typeof r.lastActivityAt === 'number' ? r.lastActivityAt : createdAt
  // Phase 4 remap: legacy provider-less metas and stored 'claude' metas
  // resolve to native — the claude provider is gone. adopt-on-resume keys
  // on the DISK FACT (a CLI transcript with no native successor), so a
  // remapped meta still converts its intact CLI JSONL on first resume.
  const provider = typeof r.provider === 'string' && r.provider !== 'claude' ? r.provider : 'native'
  const planState = normalizeLegacyPlanPermissionMode({
    permissionMode: typeof r.permissionMode === 'string' ? (r.permissionMode as PermissionMode) : undefined,
  })
  return {
    id,
    provider,
    createdAt,
    lastActivityAt,
    cwd: typeof r.cwd === 'string' ? r.cwd : undefined,
    model: typeof r.model === 'string' ? r.model : undefined,
    agent: typeof r.agent === 'string' ? r.agent : undefined,
    profileId: typeof r.profileId === 'string' ? r.profileId : undefined,
    permissionMode: planState.permissionMode,
    title: typeof r.title === 'string' ? r.title : undefined,
    betas: Array.isArray(r.betas) && r.betas.every((b) => typeof b === 'string')
      ? (r.betas as string[])
      : undefined,
    // Persisted as the normalized absolute list; re-normalized on load for the
    // same reason every other untrusted field is — the file is editable and a
    // relative entry must still resolve the same way it did at create time.
    additionalDirectories: normalizeAdditionalDirectories(
      typeof r.cwd === 'string' ? r.cwd : undefined,
      r.additionalDirectories,
    ),
    fastMode: typeof r.fastMode === 'boolean' ? r.fastMode : undefined,
    memory: coerceMemory(r.memory),
    effortLevel:
      r.effortLevel === 'low' || r.effortLevel === 'medium' || r.effortLevel === 'high' ||
      r.effortLevel === 'xhigh' || r.effortLevel === 'max'
        ? r.effortLevel
        : undefined,
    thinking: coerceThinkingSetting(r.thinking),
    taskBudget: coerceTaskBudget(r.taskBudget),
    autoCompactWindow:
      typeof r.autoCompactWindow === 'number' && Number.isFinite(r.autoCompactWindow) && r.autoCompactWindow > 0
        ? Math.round(r.autoCompactWindow)
        : undefined,
    hooks: coerceHooks(r.hooks),
    messageCount: typeof r.messageCount === 'number' ? r.messageCount : 0,
    terminated: typeof r.terminated === 'boolean' ? r.terminated : false,
    terminatedReason: typeof r.terminatedReason === 'string' ? r.terminatedReason : undefined,
    error: typeof r.error === 'string' ? r.error : undefined,
    lastTurnAt: typeof r.lastTurnAt === 'number' ? r.lastTurnAt : undefined,
    gitStartSha: typeof r.gitStartSha === 'string' ? r.gitStartSha : undefined,
    repoRoot: typeof r.repoRoot === 'string' ? r.repoRoot : undefined,
    worktree: coerceWorktree(r.worktree),
    parentId: typeof r.parentId === 'string' ? r.parentId : undefined,
    forkBoundaryUuid: typeof r.forkBoundaryUuid === 'string' ? r.forkBoundaryUuid : undefined,
    mcpServerNames: Array.isArray(r.mcpServerNames) && r.mcpServerNames.every((n: unknown) => typeof n === 'string')
      ? (r.mcpServerNames as string[])
      : undefined,
    enabledPlugins: Array.isArray(r.enabledPlugins) && r.enabledPlugins.every((n: unknown) => typeof n === 'string')
      ? (r.enabledPlugins as string[])
      : undefined,
    showPinnedUserMessage: typeof r.showPinnedUserMessage === 'boolean' ? r.showPinnedUserMessage : undefined,
    autoRecap: typeof r.autoRecap === 'boolean' ? r.autoRecap : undefined,
    transcriptDetail: isTranscriptDetailMode(r.transcriptDetail) ? r.transcriptDetail : undefined,
    cliDebug: typeof r.cliDebug === 'boolean' ? r.cliDebug : undefined,
    appToolsGit: typeof r.appToolsGit === 'boolean' ? r.appToolsGit : undefined,
    firstPartyTools: (() => {
      const v = r.firstPartyTools
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
      const out: Record<string, boolean | null> = {}
      for (const [name, val] of Object.entries(v)) {
        if (typeof val === 'boolean' || val === null) out[name] = val
      }
      const migrated = migrateLegacyGitToolsKey(out) ?? out
      return Object.keys(migrated).length > 0 ? migrated : undefined
    })(),
    slept: typeof r.slept === 'boolean' ? r.slept : undefined,
  }
}

function coerceHooks(raw: unknown): SessionHooksConfig | undefined {
  if (raw == null) return undefined
  const result = validateSessionHooksConfig(raw)
  return result.ok ? result.value : undefined
}


/** Narrow untrusted JSON into SessionMemorySettings. Returns undefined
 *  when nothing usable remains — "all keys cleared" and "field absent"
 *  are the same state, so the wholesale upsert in writeStore can never
 *  resurrect a stale value. Exported for session-manager's snapshotMeta,
 *  which normalises the create-body `memory` through the same gate. */
export function coerceMemory(raw: unknown): SessionMemorySettings | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const out: SessionMemorySettings = {}
  if (typeof r.autoMemoryEnabled === 'boolean') out.autoMemoryEnabled = r.autoMemoryEnabled
  if (typeof r.autoDreamEnabled === 'boolean') out.autoDreamEnabled = r.autoDreamEnabled
  if (typeof r.autoMemoryDirectory === 'string' && r.autoMemoryDirectory.trim()) {
    out.autoMemoryDirectory = r.autoMemoryDirectory.trim()
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Narrow untrusted JSON into a WorktreeInfo. Absent/malformed → undefined.
 *  `path` (the recorded worktree dir, added after the field shipped) is
 *  preserved when it's a non-empty string and dropped otherwise — a legacy
 *  meta without it falls back to the session-id-derived path. */
function coerceWorktree(raw: unknown): WorktreeInfo | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const w = raw as Record<string, unknown>
  if (typeof w.mainRepoPath !== 'string' || typeof w.branch !== 'string' || typeof w.baseSha !== 'string') return undefined
  const out: WorktreeInfo = { mainRepoPath: w.mainRepoPath, branch: w.branch, baseSha: w.baseSha }
  if (typeof w.path === 'string' && w.path) out.path = w.path
  return out
}
