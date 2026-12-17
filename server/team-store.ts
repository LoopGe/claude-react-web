// Host-level durable TeamStore: one JSON document per team root at
// `<stateDir>/teams/<rootId>.json`.
//
// DSH keeps its team board inside the lead's session log, but our teammates
// are independent sessions that may keep working while the lead is dormant.
// Coordination state therefore lives beside the session index, keyed by the
// lead session id, with per-team serialized mutations and durable atomic
// writes. A corrupt file fails visible: reads surface `failure` through the
// snapshot and mutations refuse rather than overwriting the evidence.

import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_DIR_NAME, writeAtomicDurable } from './json-file-store.js'
import { runKeyed } from './keyed-queue.js'
import { isSafeSessionId } from '../shared/transcript-format.js'
import {
  isTeamTaskStatus,
  TEAM_MAX_MESSAGES,
  type TeamMessage,
  type TeamMessageKind,
  type TeamTask,
} from '../shared/team.js'

const SCHEMA = 1

export class TeamStoreCorruptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TeamStoreCorruptError'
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
  tasks: TeamTask[]
  messages: TeamMessage[]
}

export interface TeamStoreOptions {
  stateDir?: string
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
  return {
    id: r.id,
    subject: r.subject,
    description: r.description,
    status: r.status,
    ...(r.owner !== undefined ? { owner: r.owner } : {}),
    createdBy: r.createdBy,
    blockedBy: [...r.blockedBy],
    writeScopes: [...r.writeScopes],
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
  return {
    schema: SCHEMA,
    rootId,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    rev: r.rev,
    nextTaskNumber: r.nextTaskNumber,
    nextMessageSeq: r.nextMessageSeq,
    tasks,
    messages: messages.slice(-TEAM_MAX_MESSAGES),
  }
}

export class TeamStore {
  private readonly dir: string
  private readonly cache = new Map<string, TeamRecord>()
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(opts: TeamStoreOptions = {}) {
    const stateDir = resolve(opts.stateDir ?? join(homedir(), DEFAULT_DIR_NAME))
    this.dir = join(stateDir, 'teams')
  }

  private fileOf(rootId: string): string {
    if (!isSafeSessionId(rootId)) throw new Error(`Invalid team root id: ${rootId}`)
    return join(this.dir, `${rootId}.json`)
  }

  /** Serialize every operation for one team root. */
  private enqueue<T>(rootId: string, fn: () => Promise<T>): Promise<T> {
    return runKeyed(this.queues, rootId, fn)
  }

  private async loadLocked(rootId: string): Promise<TeamRecord | null> {
    const cached = this.cache.get(rootId)
    if (cached) return cached
    const file = this.fileOf(rootId)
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
    this.cache.set(rootId, record)
    return record
  }

  private async persistLocked(rootId: string, record: TeamRecord): Promise<void> {
    const file = this.fileOf(rootId)
    await writeAtomicDurable(this.dir, file, record)
    this.cache.set(rootId, record)
  }

  /** Read the current team record, or null when the file does not exist.
   *  Throws TeamStoreCorruptError on unreadable/malformed files. The returned
   *  record is a defensive copy. */
  read(rootId: string): Promise<TeamRecord | null> {
    return this.enqueue(rootId, async () => {
      const record = await this.loadLocked(rootId)
      return record ? structuredClone(record) : null
    })
  }

  /** Ensure a team record exists on disk (creating an empty one if needed). */
  ensure(rootId: string): Promise<TeamRecord> {
    return this.enqueue(rootId, async () => {
      const existing = await this.loadLocked(rootId)
      if (existing) return structuredClone(existing)
      const created = freshRecord(rootId)
      await this.persistLocked(rootId, created)
      return structuredClone(created)
    })
  }

  /** Serialized read-modify-write. The mutator receives a mutable draft and
   *  runs synchronously; the store bumps `rev`/`updatedAt`, persists the
   *  draft atomically, and only then updates the in-memory cache. A write
   *  failure leaves the previous cached state intact. */
  mutate<T>(
    rootId: string,
    mutator: (draft: TeamRecord) => T,
  ): Promise<{ result: T; record: TeamRecord }> {
    return this.enqueue(rootId, async () => {
      const current = (await this.loadLocked(rootId)) ?? freshRecord(rootId)
      const draft = structuredClone(current)
      const result = mutator(draft)
      draft.rev = current.rev + 1
      draft.updatedAt = Date.now()
      await this.persistLocked(rootId, draft)
      return { result, record: structuredClone(draft) }
    })
  }

  /** Delete the team file and drop any cached copy. Missing files are ok. */
  delete(rootId: string): Promise<void> {
    return this.enqueue(rootId, async () => {
      const file = this.fileOf(rootId)
      this.cache.delete(rootId)
      await fs.rm(file, { force: true })
    })
  }
}