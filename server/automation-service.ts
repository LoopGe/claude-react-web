// Automation service: user-facing CRUD + validation + the scheduled/manual
// execution coordinator. Routes and the automation MCP tool both go through
// this service so their validation and lifecycle semantics cannot drift.
//
// Concurrency: every mutation/claim/settle runs through AutomationStore's
// cross-process lock and re-reads the file inside it. A claim is persisted
// before the action executes and carries the owning host + a lease; settle
// checks the claim identity and the runCount CAS from automation-lifecycle.

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import {
  AUTOMATION_DENIAL_MAX,
  AUTOMATION_HISTORY_MAX,
  AUTOMATION_HISTORY_OUTPUT_MAX_BYTES,
  AUTOMATION_MAX_PER_CWD,
  AUTOMATION_NAME_MAX,
  AUTOMATION_PROMPT_MAX_BYTES,
  AUTOMATION_SESSION_TITLE_MAX,
  automationPromptByteLength,
  automationPromptTargetEqual,
  automationTriggerEqual,
  boundAutomationOutput,
  isAutomationTrigger,
  parseAutomationRunCursor,
  type AutomationAction,
  type AutomationActionInput,
  type AutomationCreateInput,
  type AutomationListFilter,
  type AutomationNewSessionTarget,
  type AutomationPromptAction,
  type AutomationPromptTarget,
  type AutomationReasonCode,
  type AutomationRecord,
  type AutomationRunRecord,
  type AutomationTrigger,
  type AutomationTurnReport,
  type AutomationUpdateInput,
  type AutomationView,
  type AutomationsSnapshot,
  type SessionSpawnSnapshot,
} from '../shared/automation.js'
import {
  isValidTimeZone,
  localTimeZone,
  parseTimeInput,
  planTrigger,
  MIN_EVERY_MS,
} from '../shared/automation-schedule.js'
import { agentUnusableReason, type AgentDefinitionLookup } from '../shared/agent-definitions.js'
import { migrateLegacyGitToolsKey } from '../shared/first-party.js'
import { isValidEffortId } from '../shared/model-capability.js'
import { isAcceptedPermissionMode, permissionModeList } from '../shared/permission-modes.js'
import { coerceThinkingSetting } from '../shared/session-info.js'
import { normalizeAdditionalDirectories } from './additional-directories.js'
import { sameCwd } from './cwd-equality.js'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import { coerceMemory, coerceTaskBudget } from './session-meta.js'
import type { PresetResolver } from './preset-resolver.js'
import type { PresetStore } from './preset-store.js'
import {
  publishAutomationRemoved,
  publishAutomationsSnapshot,
  publishAutomationRunUpdated,
  publishAutomationUpserted,
} from './automation-hub.js'
import {
  CLAIM_LEASE_MS,
  DISABLED_RETRY_MS,
  FAILED_RETRY_MS,
  claimManual,
  claimScheduled,
  deferDue,
  editRecord,
  expireRecord,
  pauseRecord,
  recordClaimedFailure,
  recordRunSession,
  recordUnclaimedOutcome,
  resumeRecord,
  settleRun,
  type AutomationRun,
} from './automation-lifecycle.js'
import {
  AutomationPreconditionError,
  executePromptRun,
  type AutomationRunnerHost,
} from './automation-runner.js'
import { AutomationStore, changedAutomationHistoryRuns } from './automation-store.js'

const log = createLogger('automation')

/** Grace before an apparently-abandoned dispatched run is marked unknown; long
 *  enough for the 2 s cross-host session-index sync to adopt a new session. */
export const UNKNOWN_EXECUTION_GRACE_MS = 30_000

export const AUTOMATIONS_DISABLED_MESSAGE =
  'Automations are disabled. Set automations.enabled to true in config to enable them.'

export interface AutomationServiceOptions {
  store: AutomationStore
  sm: AutomationRunnerHost
  /** Host instance identity written on claims (defaults to a random uuid). */
  owner?: string
  now?: () => number
  enabled?: () => boolean
  maxConcurrentRuns?: () => number
  leaseMs?: number
  /** Preset catalog + resolver for new-session composition snapshots. */
  presetResolver?: PresetResolver
  presetStore?: Pick<PresetStore, 'getPreset'>
  /** Agent catalog used to validate/revalidate a captured persona. */
  agentStore?: AgentDefinitionLookup
}

const COMPOSITION_KEYS = new Set([
  'cwd',
  'model',
  'agent',
  'preset',
  'presetRevision',
  'profileId',
  'permissionMode',
  'effortLevel',
  'thinking',
  'betas',
  'fastMode',
  'taskBudget',
  'additionalDirectories',
  'memory',
  'mcpServerNames',
  'enabledPlugins',
  'firstPartyTools',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readStringArrayField(
  source: Record<string, unknown>,
  field: string,
  label: string,
): string[] | undefined {
  const value = source[field]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new HttpError(400, `${label} must be an array of strings`)
  }
  return [...value]
}

type ClaimResult =
  | { kind: 'skip' }
  | { kind: 'claimed'; record: AutomationRecord; run: AutomationRun }

export class AutomationService {
  private readonly store: AutomationStore
  private readonly sm: AutomationRunnerHost
  private readonly owner: string
  private readonly nowFn: () => number
  private readonly enabledFn: () => boolean
  private readonly maxConcurrentRunsFn: () => number
  private readonly leaseMs: number
  private readonly presetResolver: PresetResolver | undefined
  private readonly presetStore: Pick<PresetStore, 'getPreset'> | undefined
  private readonly agentStore: AgentDefinitionLookup | undefined
  private readonly localRuns = new Set<string>()
  private readonly wakeListeners = new Set<() => void>()

  constructor(opts: AutomationServiceOptions) {
    this.store = opts.store
    this.sm = opts.sm
    this.owner = opts.owner ?? `host-${randomUUID()}`
    this.nowFn = opts.now ?? (() => Date.now())
    this.enabledFn = opts.enabled ?? (() => true)
    this.maxConcurrentRunsFn = opts.maxConcurrentRuns ?? (() => 4)
    this.leaseMs = opts.leaseMs ?? CLAIM_LEASE_MS
    this.presetResolver = opts.presetResolver
    this.presetStore = opts.presetStore
    this.agentStore = opts.agentStore
  }

  now(): number {
    return this.nowFn()
  }

  enabled(): boolean {
    return this.enabledFn()
  }

  onScheduleChanged(fn: () => void): () => void {
    this.wakeListeners.add(fn)
    return () => {
      this.wakeListeners.delete(fn)
    }
  }

  snapshot(): AutomationsSnapshot {
    const now = this.now()
    return { automations: this.listViews(now), now }
  }

  publishSnapshot(): void {
    const snap = this.snapshot()
    publishAutomationsSnapshot(snap.automations, snap.now)
  }

  async refreshFromDisk(): Promise<boolean> {
    const before = new Map(this.store.list().map((r) => [r.id, r]))
    const changed = await this.store.syncFromDisk()
    if (!changed) return false
    const now = this.now()
    this.publishSnapshot()
    for (const record of this.store.list()) {
      for (const run of changedAutomationHistoryRuns(before.get(record.id), record)) {
        publishAutomationRunUpdated(record.id, run, now)
      }
    }
    return true
  }

  async list(filter: AutomationListFilter = {}): Promise<AutomationView[]> {
    const now = this.now()
    let records = this.store.list()
    if (filter.sessionId !== undefined) {
      records = records.filter((r) => r.creatorSessionId === filter.sessionId)
    }
    if (filter.cwd !== undefined) {
      const wanted = filter.cwd
      const kept: AutomationRecord[] = []
      for (const r of records) {
        if (await sameCwd(r.cwd, wanted)) kept.push(r)
      }
      records = kept
    }
    return records.map((r) => this.viewOf(r, now))
  }

  get(id: string): AutomationView {
    const rec = this.store.get(id)
    if (!rec) throw new HttpError(404, `automation ${id} not found`)
    return this.viewOf(rec, this.now())
  }

  /** Bounded run history, newest first. `before` is an opaque cursor from
   *  `automationRunCursor(entry)` (`startedAt:run`); entries at or after that
   *  history entry are excluded, so duplicate run numbers from skipped slots
   *  paginate without gaps. */
  listRuns(
    id: string,
    opts: { limit?: number; before?: string } = {},
  ): AutomationRunRecord[] {
    const rec = this.store.get(id)
    if (!rec) throw new HttpError(404, `automation ${id} not found`)
    let history = [...(rec.history ?? [])]
    if (opts.before !== undefined) {
      const cursor = parseAutomationRunCursor(opts.before)
      if (!cursor) throw new HttpError(400, 'before must be a <startedAt>:<run> cursor')
      let end = history.length
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].startedAt === cursor.startedAt && history[i].run === cursor.run) {
          end = i
          break
        }
      }
      if (end === history.length) {
        // Cursor entry trimmed/unknown: fall back to chronological ordering.
        history = history.filter(
          (entry) =>
            entry.startedAt < cursor.startedAt ||
            (entry.startedAt === cursor.startedAt && entry.run < cursor.run),
        )
      } else {
        history = history.slice(0, end)
      }
    }
    if (opts.limit !== undefined) history = history.slice(-opts.limit)
    return history.reverse().map((entry) => ({
      ...entry,
      denials: entry.denials.map((denial) => ({ ...denial })),
    }))
  }

  /** Latest history entry for one run number (or the exact entry when
   *  `startedAt` is supplied, disambiguating duplicate run numbers), or
   *  undefined. */
  getRun(id: string, run: number, startedAt?: number): AutomationRunRecord | undefined {
    const rec = this.store.get(id)
    if (!rec) throw new HttpError(404, `automation ${id} not found`)
    const history = rec.history ?? []
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].run === run && (startedAt === undefined || history[i].startedAt === startedAt)) {
        return { ...history[i], denials: history[i].denials.map((denial) => ({ ...denial })) }
      }
    }
    return undefined
  }

  async create(input: AutomationCreateInput): Promise<AutomationView> {
    this.assertEnabled()
    const now = this.now()
    const name = this.validateName(input.name)

    const creator = await this.resolveCreator(input.creatorSessionId)
    // A new-session target's snapshot carries its own workspace directory;
    // accept it as the automation cwd when no explicit cwd/creator was given.
    const targetCwd =
      isPlainObject(input.action) &&
      isPlainObject(input.action.target) &&
      input.action.target.kind === 'new-session' &&
      isPlainObject(input.action.target.composition) &&
      typeof input.action.target.composition.cwd === 'string'
        ? input.action.target.composition.cwd
        : undefined
    const cwdRaw = input.cwd ?? creator?.cwd ?? targetCwd
    if (!cwdRaw) throw new HttpError(400, 'cwd is required when there is no creating session')
    if (!isAbsolute(cwdRaw)) throw new HttpError(400, `Directory must be an absolute path: ${cwdRaw}`)
    const cwd = resolvePath(cwdRaw)
    await this.assertDirectory(cwd)

    if (!isAutomationTrigger(input.trigger)) throw new HttpError(400, 'Invalid trigger')
    const tz = this.resolveZone(input.trigger)
    const plan = planTrigger(input.trigger, tz, now)
    if (!plan.ok) throw new HttpError(400, plan.error)

    const action = await this.validateActionInput(input.action, creator?.id, cwd)
    const maxRuns = this.validateMaxRuns(input.maxRuns)
    let expiresAt: number | undefined
    if (input.expires !== undefined) {
      if (typeof input.expires !== 'string') throw new HttpError(400, 'expires must be a string')
      const parsed = parseTimeInput(input.expires, tz, now)
      if (parsed === undefined) throw new HttpError(400, `Invalid time: ${input.expires}`)
      if (plan.plan.firstDue > parsed) {
        throw new HttpError(400, 'The automation expires before it first runs')
      }
      expiresAt = parsed
    }

    const id = `aut_${randomUUID()}`
    const record: AutomationRecord = {
      id,
      name,
      createdAt: now,
      updatedAt: now,
      ...(creator?.id !== undefined ? { creatorSessionId: creator.id } : {}),
      cwd,
      trigger: plan.plan.trigger,
      tz,
      action,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
      status: 'active',
      nextDueAt: plan.plan.firstDue,
      runCount: 0,
    }

    await this.applyMutation(async (records) => {
      let count = 0
      for (const existing of records.values()) {
        if (await sameCwd(existing.cwd, cwd)) count++
      }
      if (count >= AUTOMATION_MAX_PER_CWD) {
        throw new HttpError(400, `Too many automations for ${cwd} (limit ${AUTOMATION_MAX_PER_CWD})`)
      }
      records.set(id, record)
      return record
    })
    this.notifyScheduleChanged()
    return this.get(id)
  }

  async update(id: string, input: AutomationUpdateInput): Promise<AutomationView> {
    this.assertEnabled()
    const existing = this.store.get(id)
    if (!existing) throw new HttpError(404, `automation ${id} not found`)
    const now = this.now()
    const name = input.name !== undefined ? this.validateName(input.name) : undefined
    const maxRunsInput = input.maxRuns
    if (maxRunsInput !== undefined && maxRunsInput !== false) this.validateMaxRuns(maxRunsInput)

    let nextAction: AutomationAction | undefined
    if (input.action !== undefined) {
      // An update that omits the target keeps the automation's current target
      // (not the creating session, which may be a different session).
      nextAction = await this.validateActionInput(
        input.action,
        existing.creatorSessionId,
        existing.cwd,
        existing.action.target,
      )
    }
    if (input.trigger !== undefined && !isAutomationTrigger(input.trigger)) {
      throw new HttpError(400, 'Invalid trigger')
    }

    const updated = await this.applyMutation((records) => {
      const cur = records.get(id)
      if (!cur) throw new HttpError(404, `automation ${id} not found`)
      const effectiveName = name ?? cur.name
      const trigger = input.trigger ?? cur.trigger
      const triggerChanged = !automationTriggerEqual(trigger, cur.trigger)
      const tz = triggerChanged ? this.resolveZone(trigger, cur.tz) : cur.tz
      const action = nextAction ?? cur.action

      let storedTrigger = cur.trigger
      let firstDue: number | undefined
      if (triggerChanged) {
        const plan = planTrigger(trigger, tz, now)
        if (!plan.ok) throw new HttpError(400, plan.error)
        storedTrigger = plan.plan.trigger
        firstDue = plan.plan.firstDue
      }

      const expiresChanged = input.expires !== undefined
      let expiresAt = cur.expiresAt
      if (input.expires === false) expiresAt = undefined
      else if (typeof input.expires === 'string') {
        const parsed = parseTimeInput(input.expires, tz, now)
        if (parsed === undefined) throw new HttpError(400, `Invalid time: ${input.expires}`)
        expiresAt = parsed
      } else if (input.expires !== undefined) {
        throw new HttpError(400, 'expires must be a string or false')
      }

      let maxRuns = cur.maxRuns
      if (maxRunsInput === false) maxRuns = undefined
      else if (maxRunsInput !== undefined) maxRuns = maxRunsInput

      const reactivating = cur.status === 'done' && expiresChanged && storedTrigger.type !== 'at'
      if (reactivating && !triggerChanged) {
        const plan = planTrigger(storedTrigger, tz, now)
        if (!plan.ok) throw new HttpError(400, plan.error)
        storedTrigger = plan.plan.trigger
        firstDue = plan.plan.firstDue
      }

      if (expiresAt !== undefined && expiresChanged) {
        const nextDue = triggerChanged || reactivating ? firstDue : cur.nextDueAt
        if (nextDue !== undefined && nextDue > expiresAt) {
          throw new HttpError(400, 'The automation expires before it first runs')
        }
      }

      const next = editRecord(
        cur,
        {
          name: effectiveName,
          trigger: storedTrigger,
          tz,
          action,
          expiresAt,
          maxRuns,
          triggerChanged,
          firstDue,
          expiresChanged,
        },
        now,
      )
      records.set(id, next)
      return next
    })
    this.notifyScheduleChanged()
    return this.viewOf(updated.result, now)
  }

  async pause(id: string): Promise<AutomationView> {
    this.assertEnabled()
    const now = this.now()
    const result = await this.applyMutation((records) => {
      const cur = records.get(id)
      if (!cur) throw new HttpError(404, `automation ${id} not found`)
      const next = pauseRecord(cur, now)
      if (!next) return cur
      records.set(id, next)
      return next
    })
    this.notifyScheduleChanged()
    return this.viewOf(result.result, now)
  }

  async resume(id: string): Promise<AutomationView> {
    this.assertEnabled()
    const now = this.now()
    const result = await this.applyMutation((records) => {
      const cur = records.get(id)
      if (!cur) throw new HttpError(404, `automation ${id} not found`)
      const next = resumeRecord(cur, now)
      if (!next) return cur
      records.set(id, next)
      return next
    })
    this.notifyScheduleChanged()
    return this.viewOf(result.result, now)
  }

  async remove(id: string): Promise<void> {
    this.assertEnabled()
    await this.applyMutation((records) => {
      if (!records.has(id)) throw new HttpError(404, `automation ${id} not found`)
      records.delete(id)
      return undefined
    })
    this.notifyScheduleChanged()
  }

  /** Run an active timer automation once now, without consuming its slot. */
  async runNow(id: string): Promise<AutomationView> {
    this.assertEnabled()
    const now = this.now()
    if (this.localRuns.has(id)) throw new HttpError(409, 'The automation is already running')
    const claimed = await this.applyMutation((records) => {
      const cur = records.get(id)
      if (!cur) throw new HttpError(404, `automation ${id} not found`)
      if (cur.status !== 'active') throw new HttpError(400, 'Resume the automation before running it')
      if (cur.claim !== undefined && cur.claim.expiresAt > now) {
        throw new HttpError(409, 'The automation is already running')
      }
      const claim = claimManual(cur, this.owner, now, this.leaseMs)
      if (!claim) throw new HttpError(409, 'The automation is already running')
      records.set(id, claim.record)
      return claim
    })
    const { record, run } = claimed.result
    this.localRuns.add(id)
    try {
      const final = await this.executeClaim(record, run, now)
      if (!final) throw new HttpError(404, `automation ${id} not found`)
      return this.viewOf(final, this.now())
    } finally {
      this.localRuns.delete(id)
    }
  }

  /**
   * Run every due automation once. Expiry bookkeeping runs for every active
   * record with an expiry; when automations are disabled due records are
   * deferred for an hour without consuming their slot.
   */
  async tick(now = this.now()): Promise<void> {
    await this.reconcileUnknownExecutions(now)
    if (this.localRuns.size > 0 && this.localRuns.size >= this.maxConcurrentRunsFn()) return
    const candidates: string[] = []
    for (const rec of this.store.list()) {
      if (this.localRuns.has(rec.id)) continue
      if (rec.claim !== undefined && rec.claim.expiresAt > now) continue
      const active = rec.status === 'active'
      if (!active) continue
      const expiryDue = rec.expiresAt !== undefined && now > rec.expiresAt
      const slotDue =
        rec.nextDueAt !== undefined &&
        rec.nextDueAt <= now &&
        (rec.retryAt === undefined || rec.retryAt <= now)
      if (expiryDue || slotDue) candidates.push(rec.id)
    }
    if (candidates.length === 0) return

    const limit = Math.max(1, Math.floor(this.maxConcurrentRunsFn()))
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < candidates.length) {
        const id = candidates[next++]
        await this.runScheduledId(id, now)
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, candidates.length) }, () => worker()))
  }

  // ─── internal ──────────────────────────────────────────────────────────

  private viewOf(record: AutomationRecord, now: number): AutomationView {
    const { claim, history, ...rest } = record
    const running = claim !== undefined && claim.expiresAt > now
    const last = history?.at(-1)
    return {
      ...rest,
      ...(running ? { running: true } : {}),
      ...(last !== undefined
        ? { lastExecutionStatus: last.execution, lastDenialCount: last.denialCount }
        : {}),
    }
  }

  private listViews(now: number): AutomationView[] {
    return this.store.list().map((r) => this.viewOf(r, now))
  }

  private notifyScheduleChanged(): void {
    for (const fn of [...this.wakeListeners]) {
      try {
        fn()
      } catch {
        // Wake listeners only nudge the scheduler timer.
      }
    }
  }

  private assertEnabled(): void {
    if (!this.enabledFn()) throw new HttpError(403, AUTOMATIONS_DISABLED_MESSAGE)
  }

  private validateName(raw: unknown): string {
    if (typeof raw !== 'string') throw new HttpError(400, 'name must be a string')
    const name = raw.trim()
    if (!name) throw new HttpError(400, 'name is required')
    if (name.length > AUTOMATION_NAME_MAX) {
      throw new HttpError(400, `name must be at most ${AUTOMATION_NAME_MAX} characters`)
    }
    return name
  }

  private validateMaxRuns(raw: unknown): number | undefined {
    if (raw === undefined) return undefined
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
      throw new HttpError(400, 'maxRuns must be a positive integer')
    }
    return raw
  }

  private resolveZone(trigger: AutomationTrigger, fallbackTz?: string): string {
    const raw = trigger.tz
    if (raw !== undefined) {
      if (!isValidTimeZone(raw)) throw new HttpError(400, `Unknown time zone: ${raw}`)
      return raw
    }
    if (fallbackTz !== undefined && isValidTimeZone(fallbackTz)) return fallbackTz
    return localTimeZone()
  }

  private async resolveCreator(
    creatorSessionId: string | undefined,
  ): Promise<{ id: string; cwd?: string } | undefined> {
    if (creatorSessionId === undefined) return undefined
    if (typeof creatorSessionId !== 'string' || creatorSessionId.length === 0) {
      throw new HttpError(400, 'creatorSessionId must be a string')
    }
    try {
      const info = this.sm.get(creatorSessionId)
      return { id: creatorSessionId, ...(info.cwd !== undefined ? { cwd: info.cwd } : {}) }
    } catch {
      throw new HttpError(400, `Creating session ${creatorSessionId} not found`)
    }
  }

  private async assertDirectory(dir: string): Promise<void> {
    let stat: Awaited<ReturnType<typeof fs.stat>>
    try {
      stat = await fs.stat(dir)
    } catch {
      throw new HttpError(400, `Directory does not exist: ${dir}`)
    }
    if (!stat.isDirectory()) throw new HttpError(400, `Not a directory: ${dir}`)
  }

  private async validateActionInput(
    input: AutomationActionInput,
    creatorSessionId: string | undefined,
    workspaceCwd: string,
    fallbackTarget?: AutomationPromptTarget,
  ): Promise<AutomationPromptAction> {
    if (!input || typeof input !== 'object' || input.type !== 'prompt') {
      throw new HttpError(400, 'Only prompt actions are supported')
    }
    if (typeof input.prompt !== 'string' || input.prompt.length === 0) {
      throw new HttpError(400, 'prompt is required')
    }
    if (automationPromptByteLength(input.prompt) > AUTOMATION_PROMPT_MAX_BYTES) {
      throw new HttpError(400, 'prompt exceeds 32 KiB')
    }
    const targetInput = input.target
    let target: AutomationPromptTarget
    if (targetInput === undefined) {
      if (fallbackTarget !== undefined) target = fallbackTarget
      else if (!creatorSessionId) throw new HttpError(400, 'A prompt action needs a target session')
      else target = { kind: 'session', sessionId: creatorSessionId }
    } else if (targetInput && typeof targetInput === 'object' && targetInput.kind === 'session') {
      if (typeof targetInput.sessionId !== 'string' || targetInput.sessionId.length === 0) {
        throw new HttpError(400, 'Target session must be a non-empty session id')
      }
      target = { kind: 'session', sessionId: targetInput.sessionId }
    } else if (targetInput && typeof targetInput === 'object' && targetInput.kind === 'new-session') {
      target = await this.validateNewSessionTarget(
        targetInput as unknown as Record<string, unknown>,
        workspaceCwd,
        fallbackTarget,
      )
    } else {
      throw new HttpError(400, 'Invalid prompt target')
    }

    if (target.kind === 'session') {
      const sessionId = target.sessionId
      let info: { cwd?: string }
      try {
        info = this.sm.get(sessionId)
      } catch {
        throw new HttpError(400, `Target session ${sessionId} not found`)
      }
      if (!(await sameCwd(info.cwd, workspaceCwd))) {
        throw new HttpError(400, `Target session ${sessionId} is in another workspace`)
      }
    }
    return { type: 'prompt', prompt: input.prompt, target }
  }

  private async validateNewSessionTarget(
    rawTarget: Record<string, unknown>,
    workspaceCwd: string,
    fallbackTarget?: AutomationPromptTarget,
  ): Promise<AutomationNewSessionTarget> {
    let title: string | undefined
    const rawTitle = rawTarget.title
    if (rawTitle !== undefined && rawTitle !== null) {
      if (typeof rawTitle !== 'string') throw new HttpError(400, 'New-session title must be a string')
      const trimmed = rawTitle.trim()
      if (trimmed.length > AUTOMATION_SESSION_TITLE_MAX) {
        throw new HttpError(400, `New-session title must be at most ${AUTOMATION_SESSION_TITLE_MAX} characters`)
      }
      if (trimmed.length > 0) title = trimmed
    }

    const rawComp = rawTarget.composition
    if (!isPlainObject(rawComp)) throw new HttpError(400, 'composition must be an object')

    // Editing only the title (or naming fields while keeping the stored
    // snapshot byte-identical) must not re-resolve a preset that may have
    // changed or been deleted since the automation was created.
    if (fallbackTarget?.kind === 'new-session' && automationPromptTargetEqual(
      {
        kind: 'new-session',
        ...(fallbackTarget.title !== undefined ? { title: fallbackTarget.title } : {}),
        composition: rawComp as unknown as SessionSpawnSnapshot,
      },
      fallbackTarget,
    )) {
      return {
        kind: 'new-session',
        ...(title !== undefined ? { title } : {}),
        composition: fallbackTarget.composition,
      }
    }

    for (const key of Object.keys(rawComp)) {
      if (!COMPOSITION_KEYS.has(key)) {
        throw new HttpError(400, `Unknown session composition field: ${key}`)
      }
    }
    if (typeof rawComp.cwd !== 'string' || rawComp.cwd.trim().length === 0) {
      throw new HttpError(400, 'composition.cwd must be an absolute path')
    }
    if (!isAbsolute(rawComp.cwd)) {
      throw new HttpError(400, `Directory must be an absolute path: ${rawComp.cwd}`)
    }
    const cwd = resolvePath(rawComp.cwd)
    await this.assertDirectory(cwd)
    if (!(await sameCwd(cwd, workspaceCwd))) {
      throw new HttpError(400, 'The new session workspace must match the automation workspace')
    }

    const comp: SessionSpawnSnapshot = { cwd }
    for (const field of ['model', 'agent', 'preset', 'presetRevision', 'profileId'] as const) {
      const value = rawComp[field]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new HttpError(400, `composition.${field} must be a non-empty string`)
      }
      comp[field] = value.trim()
    }

    if (rawComp.permissionMode !== undefined && rawComp.permissionMode !== null) {
      if (!isAcceptedPermissionMode(rawComp.permissionMode)) {
        throw new HttpError(400, `composition.permissionMode must be one of ${permissionModeList()}`)
      }
      comp.permissionMode = rawComp.permissionMode
    }

    if (rawComp.effortLevel !== undefined && rawComp.effortLevel !== null) {
      if (!isValidEffortId(rawComp.effortLevel)) {
        throw new HttpError(400, 'composition.effortLevel must be a valid reasoning level id')
      }
      comp.effortLevel = rawComp.effortLevel
    }

    if (rawComp.thinking !== undefined && rawComp.thinking !== null) {
      const thinking = coerceThinkingSetting(rawComp.thinking)
      if (!thinking) {
        throw new HttpError(
          400,
          "composition.thinking must be {type:'adaptive'} | {type:'disabled'} | {type:'enabled', budgetTokens?: number}",
        )
      }
      comp.thinking = thinking
    }

    const betas = readStringArrayField(rawComp, 'betas', 'composition.betas')
    if (betas !== undefined) comp.betas = betas

    if (rawComp.fastMode !== undefined && rawComp.fastMode !== null) {
      if (typeof rawComp.fastMode !== 'boolean') {
        throw new HttpError(400, 'composition.fastMode must be a boolean')
      }
      comp.fastMode = rawComp.fastMode
    }

    if (rawComp.taskBudget !== undefined && rawComp.taskBudget !== null) {
      const taskBudget = coerceTaskBudget(rawComp.taskBudget)
      if (!taskBudget) {
        throw new HttpError(400, 'composition.taskBudget.total must be a finite positive number')
      }
      comp.taskBudget = taskBudget
    }

    const additionalDirectories = readStringArrayField(
      rawComp,
      'additionalDirectories',
      'composition.additionalDirectories',
    )
    if (additionalDirectories !== undefined) {
      const normalized = normalizeAdditionalDirectories(cwd, additionalDirectories)
      if (normalized !== undefined) comp.additionalDirectories = normalized
    }

    if (rawComp.memory !== undefined && rawComp.memory !== null) {
      const m = rawComp.memory
      if (!isPlainObject(m)) {
        throw new HttpError(
          400,
          'composition.memory must be { autoMemoryEnabled?: boolean, autoMemoryDirectory?: string, autoDreamEnabled?: boolean }',
        )
      }
      const known = new Set(['autoMemoryEnabled', 'autoMemoryDirectory', 'autoDreamEnabled'])
      for (const key of Object.keys(m)) {
        if (!known.has(key)) {
          throw new HttpError(400, `composition.memory.${key} is not a recognized memory setting`)
        }
      }
      for (const key of ['autoMemoryEnabled', 'autoDreamEnabled']) {
        const value = m[key]
        if (value !== undefined && typeof value !== 'boolean') {
          throw new HttpError(400, `composition.memory.${key} must be a boolean`)
        }
      }
      if (m.autoMemoryDirectory !== undefined) {
        if (typeof m.autoMemoryDirectory !== 'string' || !m.autoMemoryDirectory.trim()) {
          throw new HttpError(400, 'composition.memory.autoMemoryDirectory must be a non-empty string')
        }
        if (/[\0\n\r]/.test(m.autoMemoryDirectory)) {
          throw new HttpError(400, 'composition.memory.autoMemoryDirectory contains invalid characters')
        }
      }
      const memory = coerceMemory(m)
      if (memory !== undefined) comp.memory = memory
    }

    const mcpServerNames = readStringArrayField(rawComp, 'mcpServerNames', 'composition.mcpServerNames')
    if (mcpServerNames !== undefined) comp.mcpServerNames = mcpServerNames
    const enabledPlugins = readStringArrayField(rawComp, 'enabledPlugins', 'composition.enabledPlugins')
    if (enabledPlugins !== undefined) comp.enabledPlugins = enabledPlugins

    if (rawComp.firstPartyTools !== undefined && rawComp.firstPartyTools !== null) {
      const fpt = rawComp.firstPartyTools
      if (!isPlainObject(fpt)) {
        throw new HttpError(400, 'composition.firstPartyTools must be an object of booleans')
      }
      const rawMap: Record<string, boolean | null> = {}
      for (const [name, value] of Object.entries(fpt)) {
        if (typeof value !== 'boolean' && value !== null) {
          throw new HttpError(400, `composition.firstPartyTools.${name} must be a boolean`)
        }
        rawMap[name] = value
      }
      const migrated = migrateLegacyGitToolsKey(rawMap) ?? {}
      const firstParty: Record<string, boolean> = {}
      for (const [name, value] of Object.entries(migrated)) {
        if (typeof value === 'boolean') firstParty[name] = value
      }
      if (Object.keys(firstParty).length > 0) comp.firstPartyTools = firstParty
    }

    if (comp.preset !== undefined) {
      if (!this.presetResolver) {
        throw new HttpError(400, `preset "${comp.preset}" is not available on this host`)
      }
      const resolution = this.presetResolver.resolve(comp.preset)
      if (!resolution.ok) {
        if (resolution.reason === 'not-found') {
          throw new HttpError(400, `preset "${comp.preset}" not found`)
        }
        const detail = resolution.diagnostics.find((d) => d.severity === 'error')?.message ?? 'invalid preset'
        throw new HttpError(400, `preset "${comp.preset}" is invalid: ${detail}`)
      }
      const preset = resolution.preset
      if (comp.agent === undefined) comp.agent = preset.name
      const revision = this.presetStore?.getPreset(comp.preset)?.hash
      if (revision !== undefined) comp.presetRevision = revision
      if (comp.mcpServerNames === undefined && preset.session.enabledMcpServers !== undefined) {
        comp.mcpServerNames = [...preset.session.enabledMcpServers]
      }
      if (comp.thinking === undefined && preset.session.thinking !== undefined) {
        const rawThinking =
          preset.session.thinking === 'adaptive' ? { type: 'adaptive' as const } : preset.session.thinking
        const thinking = coerceThinkingSetting(rawThinking)
        if (!thinking) throw new HttpError(400, `preset "${comp.preset}" produced an invalid thinking setting`)
        comp.thinking = thinking
      }
      if (preset.session.firstPartyTools !== undefined) {
        comp.firstPartyTools = {
          ...preset.session.firstPartyTools,
          ...(comp.firstPartyTools ?? {}),
        }
      }
      comp.preset = preset.name
    }

    if (comp.agent !== undefined) {
      const reason = agentUnusableReason(this.agentStore, comp.agent)
      if (reason) throw new HttpError(400, reason)
    }

    return {
      kind: 'new-session',
      ...(title !== undefined ? { title } : {}),
      composition: comp,
    }
  }

  /** Run `fn` under the shared store lock and fan out every changed record to
   *  the WS hub. */
  private async applyMutation<T>(
    fn: (records: Map<string, AutomationRecord>) => T | Promise<T>,
  ): Promise<{ result: T; changed: AutomationRecord[]; removed: string[] }> {
    const outcome = await this.store.mutate(fn)
    const now = this.now()
    for (const record of outcome.changed) publishAutomationUpserted(this.viewOf(record, now), now)
    for (const change of outcome.historyChanged) {
      for (const run of change.runs) publishAutomationRunUpdated(change.id, run, now)
    }
    for (const id of outcome.removed) publishAutomationRemoved(id, now)
    return outcome
  }

  private async runScheduledId(id: string, now: number): Promise<void> {
    if (this.localRuns.has(id)) return
    this.localRuns.add(id)
    try {
      const claimed = await this.applyMutation((records): ClaimResult => {
        const rec = records.get(id)
        if (!rec || rec.status !== 'active') return { kind: 'skip' }
        if (rec.claim !== undefined && rec.claim.expiresAt > now) return { kind: 'skip' }

        const expired = expireRecord(rec, now)
        if (expired) {
          records.set(id, expired)
          return { kind: 'skip' }
        }

        const dueEligible =
          rec.nextDueAt !== undefined &&
          rec.nextDueAt <= now &&
          (rec.retryAt === undefined || rec.retryAt <= now)
        if (!dueEligible) return { kind: 'skip' }

        if (!this.enabledFn()) {
          const deferred = deferDue(rec, now, now + DISABLED_RETRY_MS, 'disabled', AUTOMATIONS_DISABLED_MESSAGE)
          records.set(id, deferred)
          return { kind: 'skip' }
        }

        // Pre-claim precondition checks whose probes are synchronous.
        if (rec.action.target.kind === 'session') {
          const sessionId = rec.action.target.sessionId
          let info: { terminated?: boolean; canRetryResume?: boolean }
          try {
            info = this.sm.get(sessionId)
          } catch {
            const reason = `Target session ${sessionId} no longer exists`
            const paused = this.pauseWithReason(
              recordUnclaimedOutcome(rec, now, 'failed', 'target-missing', reason),
              now,
              reason,
            )
            records.set(id, paused)
            return { kind: 'skip' }
          }
          if (info.terminated === true && info.canRetryResume !== true) {
            const reason = `Target session ${sessionId} is terminated`
            const paused = this.pauseWithReason(
              recordUnclaimedOutcome(rec, now, 'failed', 'target-terminated', reason),
              now,
              reason,
            )
            records.set(id, paused)
            return { kind: 'skip' }
          }
          if (!this.sm.isSessionLive(sessionId) && this.sm.isSessionHeldElsewhere(sessionId)) {
            // Owned by another host sharing this state dir: leave the slot due
            // for that host's tick instead of burning a retry backoff.
            return { kind: 'skip' }
          }
        } else {
          // A captured persona that was disabled/deleted since creation would
          // make the provider reject every spawn; pause instead of retrying.
          const agent = rec.action.target.composition.agent
          if (agent !== undefined && this.agentStore !== undefined) {
            const reason = agentUnusableReason(this.agentStore, agent)
            if (reason) {
              const paused = this.pauseWithReason(
                recordUnclaimedOutcome(rec, now, 'failed', 'agent-unavailable', reason),
                now,
                reason,
              )
              records.set(id, paused)
              return { kind: 'skip' }
            }
          }
        }

        const claim = claimScheduled(rec, this.owner, now, this.leaseMs)
        if (!claim) return { kind: 'skip' }
        records.set(id, claim.record)
        return { kind: 'claimed', record: claim.record, run: claim.run }
      })
      if (claimed.result.kind !== 'claimed') return
      await this.executeClaim(claimed.result.record, claimed.result.run, now)
    } catch (err) {
      if (err instanceof HttpError) {
        log.warn(`automation ${id} skipped: ${err.message}`)
      } else {
        log.warn(`automation ${id} tick failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      this.localRuns.delete(id)
    }
  }

  private async executeClaim(
    record: AutomationRecord,
    run: AutomationRun,
    startedAt: number,
  ): Promise<AutomationRecord | undefined> {
    const claim = record.claim
    if (!claim) return undefined
    try {
      if (record.action.target.kind === 'new-session') {
        const agent = record.action.target.composition.agent
        if (agent !== undefined && this.agentStore !== undefined) {
          const reason = agentUnusableReason(this.agentStore, agent)
          if (reason) {
            return await this.pauseForClaim(record.id, claim, run, reason, this.now(), 'agent-unavailable')
          }
        }
      }
      const result = await executePromptRun(this.sm, record, run, startedAt, {
        checkpointSession: (sessionId) => this.checkpointClaimedSession(record.id, claim, run, sessionId),
      })
      return await this.settleClaimed(record.id, claim, run, {
        now: this.now(),
        outcome: result.outcome,
        ran: result.ran,
        output: result.output,
        ...(result.messageUuid !== undefined ? { messageUuid: result.messageUuid } : {}),
        ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}),
      })
    } catch (err) {
      const now = this.now()
      if (err instanceof AutomationPreconditionError) {
        return await this.pauseForClaim(record.id, claim, run, err.message, now, err.code)
      }
      const message = err instanceof Error ? err.message : String(err)
      log.warn(`automation ${record.id} run failed: ${message}`)
      return await this.deferForClaim(record.id, claim, run, message, now)
    }
  }

  private async checkpointClaimedSession(
    id: string,
    claim: NonNullable<AutomationRecord['claim']>,
    run: AutomationRun,
    sessionId: string,
  ): Promise<boolean> {
    const result = await this.applyMutation((records) => {
      const cur = records.get(id)
      if (!cur || !this.claimMatches(cur, claim, run)) return false
      if (cur.lastSessionId === sessionId && cur.lastSessionRun === run.run) return true
      records.set(id, recordRunSession(cur, run, sessionId, this.now()))
      return true
    })
    return result.result
  }

  /** Async turn settlement from SessionManager (arrives after dispatch).
   *  Matches by run + sessionId and treats terminal execution as final so a
   *  duplicate/stale report cannot downgrade a finished run or wipe denials. */
  async recordTurnReport(report: AutomationTurnReport): Promise<void> {
    const now = this.now()
    await this.applyMutation((records) => {
      const rec = records.get(report.automationId)
      if (!rec) return
      const history = [...(rec.history ?? [])]
      if (history.length === 0) return
      let idx = -1
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].run === report.run && history[i].sessionId === report.sessionId) {
          idx = i
          break
        }
      }
      if (idx < 0) return
      const current = history[idx]
      if (
        current.execution === 'completed' ||
        current.execution === 'failed' ||
        current.execution === 'interrupted' ||
        current.execution === 'unknown'
      ) {
        return
      }
      const denials = report.denials.slice(0, AUTOMATION_DENIAL_MAX)
      const nextEntry: AutomationRunRecord = {
        ...current,
        execution: report.status,
        finishedAt: report.finishedAt,
        denials,
        denialCount: Math.max(report.denialCount, denials.length),
      }
      if (report.summary !== undefined && report.summary.length > 0) {
        nextEntry.turnSummary = boundAutomationOutput(report.summary, AUTOMATION_HISTORY_OUTPUT_MAX_BYTES)
      }
      if (report.status === 'failed') {
        nextEntry.errorCode = 'turn-failed'
        nextEntry.errorMessage = boundAutomationOutput(
          report.error ?? 'Automation turn failed',
          AUTOMATION_HISTORY_OUTPUT_MAX_BYTES,
        )
      } else if (report.status === 'interrupted') {
        nextEntry.errorCode = 'interrupted'
        if (report.error !== undefined) {
          nextEntry.errorMessage = boundAutomationOutput(report.error, AUTOMATION_HISTORY_OUTPUT_MAX_BYTES)
        } else {
          delete nextEntry.errorMessage
        }
      } else {
        delete nextEntry.errorCode
        delete nextEntry.errorMessage
      }
      history[idx] = nextEntry
      records.set(rec.id, {
        ...rec,
        history: history.slice(-AUTOMATION_HISTORY_MAX),
        updatedAt: now,
      })
    })
  }

  /** Mark dispatched/running executions whose session is no longer live (and
   *  not hosted elsewhere) as `unknown` — e.g. the host crashed after dispatch
   *  before a turn report could be emitted — and abandoned open claims as
   *  `unknown`. A grace period covers the cross-host session-index sync lag
   *  (isSessionHeldElsewhere cannot probe a session whose index row this host
   *  has not adopted yet). */
  private async reconcileUnknownExecutions(now: number): Promise<void> {
    const graceMs = UNKNOWN_EXECUTION_GRACE_MS
    const needsCheck = (rec: AutomationRecord): boolean =>
      (rec.history ?? []).some((entry) => {
        if (
          entry.sessionId !== undefined &&
          (entry.execution === 'dispatched' || entry.execution === 'running')
        ) {
          return now - (entry.finishedAt ?? entry.startedAt) >= graceMs
        }
        return (
          entry.execution === 'not-started' &&
          entry.outcome === undefined &&
          now - entry.startedAt >= graceMs
        )
      })
    if (!this.store.list().some(needsCheck)) return
    await this.applyMutation((records) => {
      for (const rec of records.values()) {
        const history = rec.history
        if (!history) continue
        const claimLive = rec.claim !== undefined && rec.claim.expiresAt > now
        let changed = false
        const nextHistory = history.map((entry) => {
          if (
            entry.sessionId !== undefined &&
            (entry.execution === 'dispatched' || entry.execution === 'running')
          ) {
            if (now - (entry.finishedAt ?? entry.startedAt) < graceMs) return entry
            if (this.sm.isSessionLive(entry.sessionId) || this.sm.isSessionHeldElsewhere(entry.sessionId)) {
              return entry
            }
            changed = true
            return {
              ...entry,
              execution: 'unknown' as const,
              finishedAt: now,
              errorCode: 'unknown',
              errorMessage: 'Session host exited before reporting automation turn completion',
            }
          }
          if (
            entry.execution === 'not-started' &&
            entry.outcome === undefined &&
            !claimLive &&
            now - entry.startedAt >= graceMs
          ) {
            changed = true
            return {
              ...entry,
              execution: 'unknown' as const,
              finishedAt: now,
              errorCode: 'unknown',
              errorMessage: 'Automation run claim expired before dispatch settled',
            }
          }
          return entry
        })
        if (changed) {
          records.set(rec.id, { ...rec, history: nextHistory, updatedAt: now })
        }
      }
    })
  }

  private claimMatches(
    rec: AutomationRecord,
    claim: NonNullable<AutomationRecord['claim']>,
    run: AutomationRun,
  ): boolean {
    return (
      rec.claim !== undefined &&
      rec.claim.owner === claim.owner &&
      rec.claim.startedAt === claim.startedAt &&
      rec.claim.run === run.run &&
      rec.claim.run === claim.run
    )
  }

  private async settleClaimed(
    id: string,
    claim: NonNullable<AutomationRecord['claim']>,
    run: AutomationRun,
    outcome: {
      now: number
      outcome: 'fired' | 'late' | 'skipped'
      ran: boolean
      output: string
      messageUuid?: string
      sessionId?: string
    },
  ): Promise<AutomationRecord | undefined> {
    const result = await this.applyMutation((records) => {
      const cur = records.get(id)
      if (!cur || !this.claimMatches(cur, claim, run)) return cur
      const next = settleRun(cur, run, {
        now: outcome.now,
        outcome: outcome.outcome,
        ran: outcome.ran,
        output: outcome.output,
        ...(outcome.messageUuid !== undefined ? { messageUuid: outcome.messageUuid } : {}),
        ...(outcome.sessionId !== undefined ? { sessionId: outcome.sessionId } : {}),
      })
      records.set(id, next)
      return next
    })
    return result.result
  }

  private async deferForClaim(
    id: string,
    claim: NonNullable<AutomationRecord['claim']>,
    run: AutomationRun,
    message: string,
    now: number,
  ): Promise<AutomationRecord | undefined> {
    const result = await this.applyMutation((records) => {
      const cur = records.get(id)
      if (!cur || !this.claimMatches(cur, claim, run)) return cur
      const next = settleRun(cur, run, {
        now,
        outcome: 'failed',
        ran: false,
        output: message,
        reasonCode: 'transient-error',
        deferUntil: now + FAILED_RETRY_MS,
      })
      records.set(id, next)
      return next
    })
    return result.result
  }

  private pauseWithReason(rec: AutomationRecord, now: number, reason: string): AutomationRecord {
    const base = rec.status === 'active' ? (pauseRecord(rec, now) ?? rec) : rec
    const next: AutomationRecord = {
      ...base,
      lastOutcome: 'failed',
      lastOutput: boundAutomationOutput(reason),
      updatedAt: now,
    }
    delete next.claim
    return next
  }

  private async pauseForClaim(
    id: string,
    claim: NonNullable<AutomationRecord['claim']>,
    run: AutomationRun,
    reason: string,
    now: number,
    reasonCode: AutomationReasonCode = 'transient-error',
  ): Promise<AutomationRecord | undefined> {
    const result = await this.applyMutation((records) => {
      const cur = records.get(id)
      if (!cur || !this.claimMatches(cur, claim, run)) return cur
      const failed = recordClaimedFailure(cur, run, { now, reasonCode, output: reason })
      const next = this.pauseWithReason(failed, now, reason)
      records.set(id, next)
      return next
    })
    return result.result
  }
}

export { MIN_EVERY_MS }
