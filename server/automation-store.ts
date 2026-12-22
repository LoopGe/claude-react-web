// Durable shared store for automations.
//
// One JSON document at `<stateDir>/automations.json`:
//   { "version": 1, "automations": AutomationRecord[] }
//
// Web and desktop hosts may share the state dir, and the scheduler mutates
// records from both; every mutation therefore runs inside the existing
// cross-process `<file>.lock` (withJsonFileLock), re-reads the file inside the
// lock, applies the callback and writes atomically with writeAtomic. There is
// no debounce: a claim must be durable before a run starts, otherwise a crash
// could double-deliver on restart.

import { promises as fs } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { homedir } from 'node:os'
import { DEFAULT_DIR_NAME } from '../shared/transcript-format.js'
import { coerceAutomationRecord, type AutomationRecord, type AutomationRunRecord } from '../shared/automation.js'
import { writeAtomic } from './json-file-store.js'
import { withJsonFileLock } from './json-file-lock.js'
import { createLogger } from './log.js'

const log = createLogger('automation-store')

const FILE_VERSION = 1

interface AutomationFile {
  version: number
  automations: AutomationRecord[]
}

export interface AutomationStoreOptions {
  stateDir?: string
  /** Lock wait budget for contended cross-process mutations. */
  lockWaitMs?: number
}

export interface AutomationMutationResult<T> {
  result: T
  changed: AutomationRecord[]
  removed: string[]
  /** Changed history entries (by automation id and edited run numbers). */
  historyChanged: Array<{ id: string; runs: number[] }>
}

/** Run numbers whose history entries were added or updated between `prev` and
 *  `next`. Entries are keyed by run + startedAt + attemptCount, so an in-place
 *  retry (new startedAt/attemptCount) or a report merge both count. */
export function changedAutomationHistoryRuns(
  prev: AutomationRecord | undefined,
  next: AutomationRecord,
): number[] {
  const before = prev?.history ?? []
  const after = next.history ?? []
  if (before.length === 0 && after.length === 0) return []
  if (JSON.stringify(before) === JSON.stringify(after)) return []
  const keyOf = (entry: AutomationRunRecord) => `${entry.run}:${entry.startedAt}:${entry.attemptCount}`
  const prevByKey = new Map(before.map((entry) => [keyOf(entry), entry]))
  const runs = new Set<number>()
  for (const entry of after) {
    const old = prevByKey.get(keyOf(entry))
    if (!old || JSON.stringify(old) !== JSON.stringify(entry)) runs.add(entry.run)
  }
  return [...runs]
}

export class AutomationStore {
  private readonly dir: string
  readonly file: string
  private readonly lockWaitMs: number
  private records = new Map<string, AutomationRecord>()

  constructor(opts: AutomationStoreOptions = {}) {
    this.dir = resolvePath(opts.stateDir ?? join(homedir(), DEFAULT_DIR_NAME))
    this.file = join(this.dir, 'automations.json')
    this.lockWaitMs = opts.lockWaitMs ?? 5_000
  }

  getDir(): string {
    return this.dir
  }

  /** Load from disk. Missing or malformed files yield an empty store. */
  async load(): Promise<AutomationRecord[]> {
    const records = await this.readFileRecords()
    this.records = new Map(records.map((r) => [r.id, r]))
    return this.list()
  }

  list(): AutomationRecord[] {
    return [...this.records.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }

  get(id: string): AutomationRecord | undefined {
    return this.records.get(id)
  }

  /**
   * Adopt another host's writes. Read-only: never writes the file. Returns
   * true when the in-memory snapshot changed.
   */
  async syncFromDisk(): Promise<boolean> {
    const records = await this.readFileRecords()
    const next = new Map(records.map((r) => [r.id, r]))
    if (sameSnapshot(this.records, next)) return false
    this.records = next
    return true
  }

  /**
   * Run `fn` over a fresh copy of the on-disk records under the cross-process
   * lock, persist if it changed anything, then adopt the snapshot. A throw
   * inside `fn` writes nothing and leaves the previous in-memory snapshot.
   */
  async mutate<T>(fn: (records: Map<string, AutomationRecord>) => T | Promise<T>): Promise<AutomationMutationResult<T>> {
    return withJsonFileLock(
      this.file,
      async () => {
        const fresh = await this.readFileRecords()
        const before = new Map(fresh.map((r) => [r.id, r]))
        const work = new Map(fresh.map((r) => [r.id, r]))
        const result = await fn(work)
        const changed: AutomationRecord[] = []
        const removed: string[] = []
        const historyChanged: Array<{ id: string; runs: number[] }> = []
        for (const [id, record] of work) {
          const prev = before.get(id)
          if (!prev || !sameRecord(prev, record)) {
            changed.push(record)
            const runs = changedAutomationHistoryRuns(prev, record)
            if (runs.length > 0) historyChanged.push({ id, runs })
          }
        }
        for (const id of before.keys()) {
          if (!work.has(id)) removed.push(id)
        }
        if (changed.length > 0 || removed.length > 0) {
          const file: AutomationFile = { version: FILE_VERSION, automations: [...work.values()] }
          await writeAtomic(this.dir, this.file, file)
        }
        this.records = work
        return { result, changed, removed, historyChanged }
      },
      { waitMs: this.lockWaitMs },
    )
  }

  /** All writes are immediate; flush exists so shutdown can be uniform. */
  async flush(): Promise<void> {
    // No-op: mutate() persists synchronously before resolving.
  }

  private async readFileRecords(): Promise<AutomationRecord[]> {
    let raw: string
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      log.warn(`could not parse ${this.file}; treating it as empty: ${err instanceof Error ? err.message : String(err)}`)
      return []
    }
    const source = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { automations?: unknown }).automations)
        ? ((parsed as { automations: unknown[] }).automations)
        : null
    if (source === null) {
      log.warn(`${this.file} is not an automation store document; treating it as empty`)
      return []
    }
    const records: AutomationRecord[] = []
    for (const value of source) {
      const record = coerceAutomationRecord(value)
      if (record) records.push(record)
      else log.warn('skipping malformed automation record in store')
    }
    return records
  }
}

function sameRecord(a: AutomationRecord, b: AutomationRecord): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function sameSnapshot(a: Map<string, AutomationRecord>, b: Map<string, AutomationRecord>): boolean {
  if (a.size !== b.size) return false
  for (const [id, record] of a) {
    const other = b.get(id)
    if (!other || !sameRecord(record, other)) return false
  }
  return true
}
