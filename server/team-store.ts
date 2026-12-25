// Host-level durable TeamStore: one JSON document per team root at
// `<stateDir>/teams/<rootId>.json`.
//
// DSH keeps its team board inside the lead's session log, but our teammates
// are independent sessions that may keep working while the lead is dormant.
// Coordination state therefore lives beside the session index, keyed by the
// lead session id, with per-team serialized mutations and durable atomic
// writes. A corrupt file fails visible: reads surface `failure` through the
// snapshot and mutations refuse rather than overwriting the evidence.
//
// Both hosts (web and desktop) can share a state dir, so every write path
// (ensure / mutate / delete) takes a cross-process `<file>.lock` lease and
// re-reads the file from disk INSIDE the lock before changing it. Only reads
// may take the cheap mtime+size revision fast path; a miss acquires the lock
// and reloads. Writes must never trust the cache or the revision: a same-size
// write landing in the same mtime tick would otherwise be overwritten.

import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_DIR_NAME, writeAtomicDurable } from './json-file-store.js'
import { jsonFileRevision, withJsonFileLock } from './json-file-lock.js'
import { runKeyed } from './keyed-queue.js'
import { isSafeSessionId } from '../shared/transcript-format.js'
import {
  isTeamMemberPermissionMode,
  isTeamPermissionRequestKind,
  isTeamPermissionRequestState,
  isTeamReportOutcome,
  isTeamShutdownRequestState,
  isTeamTaskStatus,
  isTeamWriteScopesMode,
  TEAM_MAX_MESSAGES,
  TEAM_PERMISSION_PATH_MAX,
  TEAM_PERMISSION_REASON_MAX,
  TEAM_PERMISSION_REQUESTS_MAX,
  TEAM_SHUTDOWN_REASON_MAX,
  TEAM_SHUTDOWN_REQUESTS_MAX,
  type TeamMessage,
  type TeamMessageKind,
  type TeamPermissionRequest,
  type TeamReportEvidence,
  type TeamReportTest,
  type TeamShutdownRequest,
  type TeamTask,
  type TeamTaskReport,
  type TeamTaskVerification,
  type TeamWriteScopesMode,
} from '../shared/team.js'

const SCHEMA = 1

export class TeamStoreCorruptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TeamStoreCorruptError'
  }
}

/** Cross-process lock contention on a team file. TeamService maps this to
 *  TEAM_STORE_BUSY (409); it is a retryable coordination failure, distinct
 *  from a corrupt file. */
export class TeamStoreLockedError extends Error {
  constructor(message = 'team store is locked by another process') {
    super(message)
    this.name = 'TeamStoreLockedError'
  }
}

export interface TeamRecord {
  schema: typeof SCHEMA
  rootId: string
  createdAt: number
  updatedAt: number
  /** Monotonic per-team snapshot revision, bumped on every stored mutation. */
  rev: number
  nextTaskNumber: number
  nextMessageSeq: number
  /** Optional for backward compatibility with schema-1 files written before
   *  enforcement existed: absent means `advisory`. Kept in schema 1 so older
   *  files load without migration; mixing old hosts that ignore this field with
   *  new hosts is unsupported (documented in the Agent Note). */
  writeScopesMode?: TeamWriteScopesMode
  /** Opt-in board advancement settings (Phase C-1): absent means false. */
  autoClaim?: boolean
  staleReminders?: boolean
  /** Bounded graceful-shutdown requests (Phase B-4). Optional additive
   *  schema-1 field: absent on old files; dropped when empty. */
  shutdownRequests?: TeamShutdownRequest[]
  /** Bounded permission-collaboration requests (Phase C-2). Optional additive
   *  schema-1 field: absent on old files; dropped when empty. */
  permissionRequests?: TeamPermissionRequest[]
  tasks: TeamTask[]
  messages: TeamMessage[]
}

export interface TeamStoreOptions {
  stateDir?: string
  /** Cross-process lock wait budget. Defaults to 5s; tests can shorten it. */
  lockWaitMs?: number
}

interface CacheEntry {
  record: TeamRecord
  revision: string
}

function freshRecord(rootId: string, now = Date.now()): TeamRecord {
  return {
    schema: SCHEMA,
    rootId,
    createdAt: now,
    updatedAt: now,
    rev: 0,
    nextTaskNumber: 1,
    nextMessageSeq: 1,
    tasks: [],
    messages: [],
  }
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string')
}

function isMessageKind(v: unknown): v is TeamMessageKind {
  return v === 'message' || v === 'notice'
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

const REPORT_EVIDENCE_KEYS: ReadonlySet<string> = new Set(['files', 'tests', 'commit', 'branch'])
const REPORT_TEST_KEYS: ReadonlySet<string> = new Set(['command', 'ok'])
const REPORT_KEYS: ReadonlySet<string> = new Set(['outcome', 'summary', 'evidence', 'blocker', 'question', 'by', 'at'])
const VERIFICATION_KEYS: ReadonlySet<string> = new Set(['decision', 'feedback', 'by', 'at'])

/** Strict coercion for the optional structured report evidence: unknown keys
 *  inside report/evidence objects are rejected (fail-visible) rather than
 *  silently dropped, so a newer report field is never lost on rewrite. */
function coerceReportEvidence(raw: unknown): TeamReportEvidence | null {
  if (!isPlainObject(raw)) return null
  for (const key of Object.keys(raw)) {
    if (!REPORT_EVIDENCE_KEYS.has(key)) return null
  }
  const out: TeamReportEvidence = {}
  if (raw.files !== undefined) {
    if (!isStringArray(raw.files)) return null
    out.files = [...raw.files]
  }
  if (raw.tests !== undefined) {
    if (!Array.isArray(raw.tests)) return null
    const tests: TeamReportTest[] = []
    for (const item of raw.tests) {
      if (!isPlainObject(item)) return null
      for (const key of Object.keys(item)) {
        if (!REPORT_TEST_KEYS.has(key)) return null
      }
      if (typeof item.command !== 'string' || typeof item.ok !== 'boolean') return null
      tests.push({ command: item.command, ok: item.ok })
    }
    out.tests = tests
  }
  if (raw.commit !== undefined) {
    if (typeof raw.commit !== 'string') return null
    out.commit = raw.commit
  }
  if (raw.branch !== undefined) {
    if (typeof raw.branch !== 'string') return null
    out.branch = raw.branch
  }
  return out
}

function coerceTaskReport(raw: unknown): TeamTaskReport | null {
  if (!isPlainObject(raw)) return null
  for (const key of Object.keys(raw)) {
    if (!REPORT_KEYS.has(key)) return null
  }
  if (!isTeamReportOutcome(raw.outcome)) return null
  if (typeof raw.summary !== 'string') return null
  if (raw.blocker !== undefined && typeof raw.blocker !== 'string') return null
  if (raw.question !== undefined && typeof raw.question !== 'string') return null
  if (typeof raw.by !== 'string' || !isFiniteNumber(raw.at)) return null
  let evidence: TeamReportEvidence | undefined
  if (raw.evidence !== undefined) {
    const coerced = coerceReportEvidence(raw.evidence)
    if (!coerced) return null
    evidence = coerced
  }
  return {
    outcome: raw.outcome,
    summary: raw.summary,
    ...(evidence !== undefined ? { evidence } : {}),
    ...(raw.blocker !== undefined ? { blocker: raw.blocker } : {}),
    ...(raw.question !== undefined ? { question: raw.question } : {}),
    by: raw.by,
    at: raw.at,
  }
}

function coerceTaskVerification(raw: unknown): TeamTaskVerification | null {
  if (!isPlainObject(raw)) return null
  for (const key of Object.keys(raw)) {
    if (!VERIFICATION_KEYS.has(key)) return null
  }
  if (raw.decision !== 'accepted' && raw.decision !== 'changes_requested') return null
  if (raw.feedback !== undefined && typeof raw.feedback !== 'string') return null
  if (typeof raw.by !== 'string' || !isFiniteNumber(raw.at)) return null
  return {
    decision: raw.decision,
    ...(raw.feedback !== undefined ? { feedback: raw.feedback } : {}),
    by: raw.by,
    at: raw.at,
  }
}

const SHUTDOWN_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'id', 'memberId', 'memberName', 'state', 'reason', 'responseReason', 'requestedAt', 'respondedAt',
])

/** Strict coercion for one persisted graceful-shutdown request: exact keys,
 *  non-empty strings, bounded optional reasons, known state, finite times. */
function coerceShutdownRequest(raw: unknown): TeamShutdownRequest | null {
  if (!isPlainObject(raw)) return null
  for (const key of Object.keys(raw)) {
    if (!SHUTDOWN_REQUEST_KEYS.has(key)) return null
  }
  if (typeof raw.id !== 'string' || !raw.id) return null
  if (typeof raw.memberId !== 'string' || !raw.memberId) return null
  if (typeof raw.memberName !== 'string' || !raw.memberName) return null
  if (!isTeamShutdownRequestState(raw.state)) return null
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || raw.reason.length > TEAM_SHUTDOWN_REASON_MAX) return null
  }
  if (raw.responseReason !== undefined) {
    if (typeof raw.responseReason !== 'string' || raw.responseReason.length > TEAM_SHUTDOWN_REASON_MAX) return null
  }
  if (!isFiniteNumber(raw.requestedAt)) return null
  if (raw.respondedAt !== undefined && !isFiniteNumber(raw.respondedAt)) return null
  return {
    id: raw.id,
    memberId: raw.memberId,
    memberName: raw.memberName,
    state: raw.state,
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    ...(raw.responseReason !== undefined ? { responseReason: raw.responseReason } : {}),
    requestedAt: raw.requestedAt,
    ...(raw.respondedAt !== undefined ? { respondedAt: raw.respondedAt } : {}),
  }
}

const PERMISSION_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'id', 'memberId', 'memberName', 'kind', 'state', 'permissionMode', 'allowedPath',
  'reason', 'responseReason', 'requestedAt', 'respondedAt',
])

/** Strict coercion for one persisted permission-collaboration request: exact
 *  keys, kind/payload mutual exclusion, canonical mode, bounded path/reasons,
 *  finite times. */
function coercePermissionRequest(raw: unknown): TeamPermissionRequest | null {
  if (!isPlainObject(raw)) return null
  for (const key of Object.keys(raw)) {
    if (!PERMISSION_REQUEST_KEYS.has(key)) return null
  }
  if (typeof raw.id !== 'string' || !raw.id) return null
  if (typeof raw.memberId !== 'string' || !raw.memberId) return null
  if (typeof raw.memberName !== 'string' || !raw.memberName) return null
  if (!isTeamPermissionRequestKind(raw.kind)) return null
  if (!isTeamPermissionRequestState(raw.state)) return null
  let permissionMode: TeamPermissionRequest['permissionMode']
  let allowedPath: string | undefined
  if (raw.kind === 'permission_mode') {
    if (!isTeamMemberPermissionMode(raw.permissionMode)) return null
    if (raw.allowedPath !== undefined) return null
    permissionMode = raw.permissionMode
  } else {
    if (typeof raw.allowedPath !== 'string' || !raw.allowedPath || raw.allowedPath.length > TEAM_PERMISSION_PATH_MAX) {
      return null
    }
    if (raw.permissionMode !== undefined) return null
    allowedPath = raw.allowedPath
  }
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || raw.reason.length > TEAM_PERMISSION_REASON_MAX) return null
  }
  if (raw.responseReason !== undefined) {
    if (typeof raw.responseReason !== 'string' || raw.responseReason.length > TEAM_PERMISSION_REASON_MAX) return null
  }
  if (!isFiniteNumber(raw.requestedAt)) return null
  if (raw.respondedAt !== undefined && !isFiniteNumber(raw.respondedAt)) return null
  return {
    id: raw.id,
    kind: raw.kind,
    memberId: raw.memberId,
    memberName: raw.memberName,
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(allowedPath !== undefined ? { allowedPath } : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    state: raw.state,
    ...(raw.responseReason !== undefined ? { responseReason: raw.responseReason } : {}),
    requestedAt: raw.requestedAt,
    ...(raw.respondedAt !== undefined ? { respondedAt: raw.respondedAt } : {}),
  }
}

function coerceTask(raw: unknown): TeamTask | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !/^task-\d+$/.test(r.id)) return null
  if (typeof r.subject !== 'string') return null
  if (typeof r.description !== 'string') return null
  if (!isTeamTaskStatus(r.status)) return null
  if (r.owner !== undefined && typeof r.owner !== 'string') return null
  if (typeof r.createdBy !== 'string') return null
  if (!isStringArray(r.blockedBy) || !isStringArray(r.writeScopes)) return null
  if (!isFiniteNumber(r.createdAt) || !isFiniteNumber(r.updatedAt)) return null
  if (!isNonNegInt(r.revision)) return null
  if (r.deletedAt !== undefined && !isFiniteNumber(r.deletedAt)) return null
  // Optional additive schema-1 fields: absent on old files (load with defaults),
  // present-but-malformed fails visible as a corrupt store.
  if (r.acceptanceCriteria !== undefined && !isStringArray(r.acceptanceCriteria)) return null
  let report: TeamTaskReport | undefined
  if (r.report !== undefined) {
    const coerced = coerceTaskReport(r.report)
    if (!coerced) return null
    report = coerced
  }
  let verification: TeamTaskVerification | undefined
  if (r.verification !== undefined) {
    const coerced = coerceTaskVerification(r.verification)
    if (!coerced) return null
    verification = coerced
  }
  return {
    id: r.id,
    subject: r.subject,
    description: r.description,
    status: r.status,
    ...(r.owner !== undefined ? { owner: r.owner } : {}),
    createdBy: r.createdBy,
    blockedBy: [...r.blockedBy],
    writeScopes: [...r.writeScopes],
    ...(r.acceptanceCriteria !== undefined ? { acceptanceCriteria: [...r.acceptanceCriteria] } : {}),
    ...(report !== undefined ? { report } : {}),
    ...(verification !== undefined ? { verification } : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    revision: r.revision,
    ...(r.deletedAt !== undefined ? { deletedAt: r.deletedAt } : {}),
  }
}

function coerceMessage(raw: unknown): TeamMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!isNonNegInt(r.seq)) return null
  if (!isMessageKind(r.kind)) return null
  if (typeof r.from !== 'string' || typeof r.to !== 'string' || typeof r.text !== 'string') return null
  if (!isFiniteNumber(r.createdAt)) return null
  if (r.delivered !== undefined && typeof r.delivered !== 'boolean') return null
  if (r.error !== undefined && typeof r.error !== 'string') return null
  return {
    seq: r.seq,
    kind: r.kind,
    from: r.from,
    to: r.to,
    text: r.text,
    createdAt: r.createdAt,
    ...(r.delivered !== undefined ? { delivered: r.delivered } : {}),
    ...(r.error !== undefined ? { error: r.error } : {}),
  }
}

function coerceRecord(raw: unknown, rootId: string): TeamRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.schema !== SCHEMA) return null
  if (r.rootId !== rootId) return null
  if (!isFiniteNumber(r.createdAt) || !isFiniteNumber(r.updatedAt)) return null
  if (!isNonNegInt(r.rev)) return null
  if (!isNonNegInt(r.nextTaskNumber) || r.nextTaskNumber < 1) return null
  if (!isNonNegInt(r.nextMessageSeq) || r.nextMessageSeq < 1) return null
  if (r.writeScopesMode !== undefined && !isTeamWriteScopesMode(r.writeScopesMode)) return null
  if (r.autoClaim !== undefined && typeof r.autoClaim !== 'boolean') return null
  if (r.staleReminders !== undefined && typeof r.staleReminders !== 'boolean') return null
  if (!Array.isArray(r.tasks) || !Array.isArray(r.messages)) return null
  const tasks: TeamTask[] = []
  for (const item of r.tasks) {
    const task = coerceTask(item)
    if (!task) return null
    tasks.push(task)
  }
  const messages: TeamMessage[] = []
  for (const item of r.messages) {
    const message = coerceMessage(item)
    if (!message) return null
    messages.push(message)
  }
  // Optional additive shutdown requests: absent on old files (loads as
  // absent); present-but-malformed fails visible as a corrupt store.
  let shutdownRequests: TeamShutdownRequest[] | undefined
  if (r.shutdownRequests !== undefined) {
    if (!Array.isArray(r.shutdownRequests) || r.shutdownRequests.length > TEAM_SHUTDOWN_REQUESTS_MAX) return null
    const coerced: TeamShutdownRequest[] = []
    for (const item of r.shutdownRequests) {
      const request = coerceShutdownRequest(item)
      if (!request) return null
      coerced.push(request)
    }
    if (coerced.length > 0) shutdownRequests = coerced
  }
  // Optional additive permission-collaboration requests: same rules as
  // shutdown requests (absent loads, malformed/corrupt cap refused, empty drops).
  let permissionRequests: TeamPermissionRequest[] | undefined
  if (r.permissionRequests !== undefined) {
    if (!Array.isArray(r.permissionRequests) || r.permissionRequests.length > TEAM_PERMISSION_REQUESTS_MAX) return null
    const coerced: TeamPermissionRequest[] = []
    for (const item of r.permissionRequests) {
      const request = coercePermissionRequest(item)
      if (!request) return null
      coerced.push(request)
    }
    if (coerced.length > 0) permissionRequests = coerced
  }
  return {
    schema: SCHEMA,
    rootId,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    rev: r.rev,
    nextTaskNumber: r.nextTaskNumber,
    nextMessageSeq: r.nextMessageSeq,
    ...(r.writeScopesMode !== undefined ? { writeScopesMode: r.writeScopesMode as TeamWriteScopesMode } : {}),
    ...(r.autoClaim !== undefined ? { autoClaim: r.autoClaim as boolean } : {}),
    ...(r.staleReminders !== undefined ? { staleReminders: r.staleReminders as boolean } : {}),
    ...(shutdownRequests !== undefined ? { shutdownRequests } : {}),
    ...(permissionRequests !== undefined ? { permissionRequests } : {}),
    tasks,
    messages: messages.slice(-TEAM_MAX_MESSAGES),
  }
}

export class TeamStore {
  private readonly dir: string
  private readonly lockWaitMs: number | undefined
  private readonly cache = new Map<string, CacheEntry>()
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(opts: TeamStoreOptions = {}) {
    const stateDir = resolve(opts.stateDir ?? join(homedir(), DEFAULT_DIR_NAME))
    this.dir = join(stateDir, 'teams')
    this.lockWaitMs = opts.lockWaitMs
  }

  private fileOf(rootId: string): string {
    if (!isSafeSessionId(rootId)) throw new Error(`Invalid team root id: ${rootId}`)
    return join(this.dir, `${rootId}.json`)
  }

  /** Serialize every operation for one team root in this instance: the
   *  per-store queue orders cache/fast-path operations, while withLock's
   *  per-lock queue orders lock sections across instances and processes. */
  private enqueue<T>(rootId: string, fn: () => Promise<T>): Promise<T> {
    return runKeyed(this.queues, rootId, fn)
  }

  /** Cross-process critical section for one team file. `operation` must only
   *  use the *FromDisk / persist helpers — never call another TeamStore method
   *  (the local lock queue is not re-entrant). */
  private withLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
    return withJsonFileLock(file, operation, {
      waitMs: this.lockWaitMs,
      onLocked: (detail) => new TeamStoreLockedError(`team store is locked by another process (${detail})`),
    })
  }

  private async revisionOf(file: string): Promise<string | undefined> {
    try {
      return await jsonFileRevision(file)
    } catch (err) {
      throw new TeamStoreCorruptError(`cannot read team store: ${(err as Error).message}`)
    }
  }

  /** Always read the file from disk. Caller holds the team lock (and the
   *  in-process queue). Does not touch the cache. */
  private async readRecordFromDisk(rootId: string, file: string): Promise<TeamRecord | null> {
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return null
      throw new TeamStoreCorruptError(`cannot read team store: ${(err as Error).message}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw new TeamStoreCorruptError(`team store is not valid JSON: ${(err as Error).message}`)
    }
    const record = coerceRecord(parsed, rootId)
    if (!record) throw new TeamStoreCorruptError('team store has an invalid schema')
    return record
  }

  private async cacheFromDiskLocked(rootId: string, file: string, record: TeamRecord): Promise<void> {
    const revision = await this.revisionOf(file)
    if (revision === undefined) {
      this.cache.delete(rootId)
      return
    }
    this.cache.set(rootId, { record, revision })
  }

  private async persistLocked(rootId: string, file: string, record: TeamRecord): Promise<void> {
    await writeAtomicDurable(this.dir, file, record)
    await this.cacheFromDiskLocked(rootId, file, record)
  }

  private dropCacheOnCorrupt<T>(rootId: string, fn: () => Promise<T>): Promise<T> {
    return fn().catch((err) => {
      if (err instanceof TeamStoreCorruptError) this.cache.delete(rootId)
      throw err
    })
  }

  /** Read the current team record, or null when the file does not exist.
   *  Throws TeamStoreCorruptError on unreadable/malformed files. Uses a cheap
   *  file-revision fast path against the cache; on a miss it reloads from
   *  disk inside the cross-process lock. The returned record is a defensive
   *  copy. */
  read(rootId: string): Promise<TeamRecord | null> {
    return this.enqueue(rootId, () => {
      const file = this.fileOf(rootId)
      return this.dropCacheOnCorrupt(rootId, async () => {
        const revision = await this.revisionOf(file)
        if (revision === undefined) {
          this.cache.delete(rootId)
          return null
        }
        const cached = this.cache.get(rootId)
        if (cached && cached.revision === revision) return structuredClone(cached.record)
        return this.withLock(file, async () => {
          const record = await this.readRecordFromDisk(rootId, file)
          if (!record) {
            this.cache.delete(rootId)
            return null
          }
          await this.cacheFromDiskLocked(rootId, file, record)
          // The file may have vanished between read and stat; treat it as gone.
          return this.cache.has(rootId) ? structuredClone(record) : null
        })
      })
    })
  }

  /** Ensure a team record exists on disk (creating an empty one if needed).
   *  Always re-reads from disk inside the lock so a concurrent host's file is
   *  never replaced with an empty record. */
  ensure(rootId: string): Promise<TeamRecord> {
    return this.enqueue(rootId, () => {
      const file = this.fileOf(rootId)
      return this.dropCacheOnCorrupt(rootId, async () => this.withLock(file, async () => {
        const existing = await this.readRecordFromDisk(rootId, file)
        if (existing) {
          await this.cacheFromDiskLocked(rootId, file, existing)
          return structuredClone(existing)
        }
        const created = freshRecord(rootId)
        await this.persistLocked(rootId, file, created)
        return structuredClone(created)
      }))
    })
  }

  /** Serialized read-modify-write. The mutator receives a mutable draft and
   *  runs synchronously; the store always re-reads the on-disk record inside
   *  the cross-process lock, bumps `rev`/`updatedAt`, persists the draft
   *  atomically, and only then updates the in-memory cache. A write failure
   *  leaves the previous cached state intact. */
  mutate<T>(
    rootId: string,
    mutator: (draft: TeamRecord) => T,
  ): Promise<{ result: T; record: TeamRecord }> {
    return this.enqueue(rootId, () => {
      const file = this.fileOf(rootId)
      return this.dropCacheOnCorrupt(rootId, async () => this.withLock(file, async () => {
        const current = (await this.readRecordFromDisk(rootId, file)) ?? freshRecord(rootId)
        const draft = structuredClone(current)
        const result = mutator(draft)
        draft.rev = current.rev + 1
        draft.updatedAt = Date.now()
        await this.persistLocked(rootId, file, draft)
        return { result, record: structuredClone(draft) }
      }))
    })
  }

  /** Move one team's file from `oldRootId` to `newRootId` (lead /clear
   *  migration). Runs under the old file's cross-process lock AND the target
   *  file's lock (old -> target order; every other operation locks one file),
   *  re-reading the old record from disk and validating it:
   *
   *  - missing old file => nothing to transfer (no-op);
   *  - an existing/corrupt target file is refused (never clobbered);
   *  - the new file is written with `rootId: newRootId`, the same `rev` (the
   *    logical team state did not change; old subscribers are ended by the
   *    caller and the new root seeds at the same revision) and a fresh
   *    `updatedAt`;
   *  - the old file is removed only after the new file is durable, and any
   *    failure after the new write rolls it back so two files never remain;
   *  - in-memory cache entries move only after success (old dropped, new set). */
  transferRoot(oldRootId: string, newRootId: string): Promise<void> {
    if (oldRootId === newRootId) return Promise.resolve()
    const oldFile = this.fileOf(oldRootId)
    const newFile = this.fileOf(newRootId)
    return this.enqueue(oldRootId, () => this.dropCacheOnCorrupt(oldRootId, async () => {
      await this.withLock(oldFile, async () => {
        const record = await this.readRecordFromDisk(oldRootId, oldFile)
        if (!record) {
          this.cache.delete(oldRootId)
          return
        }
        await this.withLock(newFile, async () => {
          let existingTarget: TeamRecord | null
          try {
            existingTarget = await this.readRecordFromDisk(newRootId, newFile)
          } catch (err) {
            throw new TeamStoreCorruptError(
              `target team store ${newRootId} already exists: ${(err as Error).message}`,
            )
          }
          if (existingTarget) {
            throw new TeamStoreCorruptError(`target team store ${newRootId} already exists`)
          }
          const next: TeamRecord = { ...record, rootId: newRootId, updatedAt: Date.now() }
          let wroteNew = false
          try {
            await writeAtomicDurable(this.dir, newFile, next)
            wroteNew = true
            await this.cacheFromDiskLocked(newRootId, newFile, next)
            await fs.rm(oldFile, { force: true })
            this.cache.delete(oldRootId)
          } catch (err) {
            this.cache.delete(newRootId)
            if (wroteNew) {
              try {
                await fs.rm(newFile, { force: true })
              } catch {
                // Best-effort rollback of the half-transferred file; the
                // original failure is what the caller must see.
              }
            }
            throw err
          }
        })
      })
    }))
  }

  /** Delete the team file and drop any cached copy. Missing files are ok. */
  delete(rootId: string): Promise<void> {
    return this.enqueue(rootId, async () => {
      const file = this.fileOf(rootId)
      await this.withLock(file, async () => {
        await fs.rm(file, { force: true })
        // Clear the cache only after the delete succeeds so a failed delete
        // leaves the previous cached state intact.
        this.cache.delete(rootId)
      })
    })
  }

  /** Cross-host poller probe. Compares the on-disk revision with the cached
   *  one; when they differ (or the file disappeared while cached) it drops the
   *  stale cache entry so the caller's next `read`/snapshot reloads from disk.
   *  `changed` is false when both sides agree — or when a missing file was
   *  never cached — so repeated ticks do no work. */
  refreshIfStale(rootId: string): Promise<{ changed: boolean; exists: boolean }> {
    return this.enqueue(rootId, () => this.dropCacheOnCorrupt(rootId, async () => {
      const file = this.fileOf(rootId)
      const revision = await this.revisionOf(file)
      const cached = this.cache.get(rootId)
      if (revision === undefined) {
        if (cached) {
          this.cache.delete(rootId)
          return { changed: true, exists: false }
        }
        return { changed: false, exists: false }
      }
      if (cached && cached.revision === revision) return { changed: false, exists: true }
      // Invalidate BEFORE the caller builds its snapshot: buildSnapshot's
      // read then goes through the lock and cannot reuse the stale cache.
      this.cache.delete(rootId)
      return { changed: true, exists: true }
    }))
  }
}
