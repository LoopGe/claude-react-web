// Persistent automation (scheduled agent task) wire model shared by the
// server, the in-process automation tool server and the React client.
//
// A record is a named task: a timer trigger (at / every / cron), a prompt
// action and an absolute workspace cwd. The prompt targets either an existing
// session or a new ordinary session composed from a saved spawn snapshot.
//
// Browser-safe: no Node or SDK imports (types are erased).

import type { SdkAgentPermissionMode } from './permission-modes.js'
import type { TeamMessageOrigin } from './team.js'
import type { PluginSessionSettingsMap } from './app-plugins/session-settings.js'
import {
  firstPartyOverridesForCreate,
  type ThinkingSetting,
} from './session-info.js'

export const AUTOMATION_NAME_MAX = 80
export const AUTOMATION_SESSION_TITLE_MAX = 200
export const AUTOMATION_PROMPT_MAX_BYTES = 32 * 1024
export const AUTOMATION_OUTPUT_MAX_BYTES = 32 * 1024
export const AUTOMATION_HISTORY_MAX = 20
export const AUTOMATION_HISTORY_OUTPUT_MAX_BYTES = 4 * 1024
export const AUTOMATION_HISTORY_PREVIEW_MAX_CHARS = 200
export const AUTOMATION_DENIAL_MAX = 20
export const AUTOMATION_MAX_PER_CWD = 100

export type AutomationId = string

/** When an automation runs. `tz` is optional on input; the resolved IANA zone
 *  is stored on the record (`AutomationRecord.tz`). */
export type AutomationTrigger =
  | { type: 'at'; at: string; tz?: string }
  | { type: 'every'; every: string; tz?: string }
  | { type: 'cron'; cron: string; tz?: string }

export type AutomationOutcome = 'fired' | 'late' | 'skipped' | 'disabled' | 'failed' | 'expired'
export type AutomationStatus = 'active' | 'paused' | 'done'

export type AutomationReasonCode =
  | 'target-missing'
  | 'target-terminated'
  | 'workspace-missing'
  | 'session-create-failed'
  | 'agent-unavailable'
  | 'send-failed'
  | 'transient-error'
  | 'coalesced'
  | 'expired'
  | 'disabled'

/** Delivery is tracked separately from whether the model turn later completed:
 *  a prompt send resolves once the prompt is queued, so `fired` alone cannot
 *  answer whether the task succeeded. */
export type AutomationExecutionStatus =
  | 'not-started'
  | 'dispatched'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'unknown'

export type AutomationRunTrigger = 'scheduled' | 'manual'

export type AutomationDenialKind =
  | 'permission'
  | 'question'
  | 'plan-review'
  | 'sandbox-escalation'
  | 'elicitation'
  | 'dialog'
  | 'plugin-approval'

/** One interactive request auto-denied/cancelled during an unattended
 *  automation turn. Details are capped (count stays exact via denialCount). */
export interface AutomationDenialRecord {
  kind: AutomationDenialKind
  toolName?: string
  serverName?: string
  detail?: string
  at: number
}

/** One bounded run-history entry. Retries of a failed/deferred run reuse the
 *  same `run` number and bump `attemptCount`; a skipped slot keeps its own
 *  entry so the next actual run is never overwritten. */
export interface AutomationRunRecord {
  run: number
  trigger: AutomationRunTrigger
  startedAt: number
  finishedAt?: number
  attemptCount: number
  /** Delivery/dispatch outcome once settled. Undefined while in progress. */
  outcome?: AutomationOutcome
  /** Turn/execution status (see AutomationExecutionStatus). */
  execution: AutomationExecutionStatus
  reasonCode?: AutomationReasonCode
  reason?: string
  output?: string
  sessionId?: string
  messageUuid?: string
  messagePreview?: string
  errorCode?: string
  errorMessage?: string
  turnSummary?: string
  denials: AutomationDenialRecord[]
  /** Exact number of denials even when `denials` was truncated to the cap. */
  denialCount: number
}

export type AutomationTurnStatus = 'completed' | 'failed' | 'interrupted'

/** Report emitted by the session host when an automation-origin turn ends.
 *  The automation service merges it into the matching run-history entry. */
export interface AutomationTurnReport {
  automationId: AutomationId
  run: number
  sessionId: string
  status: AutomationTurnStatus
  finishedAt: number
  error?: string
  summary?: string
  denials: AutomationDenialRecord[]
  denialCount: number
}

/** Resolved spawn composition snapshot for a future run (`new-session`
 *  target). Stored explicitly so later preset edits do not change existing
 *  automations. The preset fields are provenance; the resolved composition
 *  fields beside them are the contract applied on each run. */
export interface SessionSpawnSnapshot {
  cwd: string
  model?: string
  agent?: string
  preset?: string
  presetRevision?: string
  profileId?: string
  permissionMode?: SdkAgentPermissionMode
  effortLevel?: string
  thinking?: ThinkingSetting
  betas?: string[]
  fastMode?: boolean
  taskBudget?: { total: number }
  additionalDirectories?: string[]
  pluginSettings?: PluginSessionSettingsMap
  mcpServerNames?: string[]
  enabledPlugins?: string[]
  firstPartyTools?: Record<string, boolean | null>
}

export interface AutomationSessionTarget {
  kind: 'session'
  sessionId: string
}
export interface AutomationNewSessionTarget {
  kind: 'new-session'
  title?: string
  composition: SessionSpawnSnapshot
}
export type AutomationPromptTarget = AutomationSessionTarget | AutomationNewSessionTarget

export interface AutomationPromptAction {
  type: 'prompt'
  prompt: string
  target: AutomationPromptTarget
}
export type AutomationAction = AutomationPromptAction

/** An in-flight run claim, persisted so a crashed host's run is adopted by
 *  the next tick once the lease expires (same `run` number, same idempotency
 *  key). */
export interface AutomationClaim {
  owner: string
  run: number
  startedAt: number
  expiresAt: number
}

export interface AutomationRecord {
  id: AutomationId
  name: string
  createdAt: number
  updatedAt: number
  /** The Session that created it, if any. Deleting that session does not
   *  delete the automation. */
  creatorSessionId?: string
  /** Absolute workspace directory (listing / tool scoping + M2 spawn cwd). */
  cwd: string
  trigger: AutomationTrigger
  /** Resolved IANA timezone (trigger.tz ?? local zone at create/update). */
  tz: string
  action: AutomationAction
  expiresAt?: number
  maxRuns?: number
  status: AutomationStatus
  nextDueAt?: number
  retryAt?: number
  runCount: number
  lastRunAt?: number
  lastOutcome?: AutomationOutcome
  lastOutput?: string
  /** The prompt uuid of the last admission for the existing-session target,
   *  used to coalesce a new slot while the previous prompt is still pending. */
  lastMessageUuid?: string
  /** Latest session created (or adopted) by a `new-session` target, plus
   *  the run it belongs to. The pair is checkpointed before the prompt is
   *  dispatched so a retry or crash recovery of the same run reuses the
   *  session instead of spawning a duplicate. */
  lastSessionId?: string
  lastSessionRun?: number
  /** Bounded recent run history (oldest → newest). Internal on the wire
   *  view; dedicated run-history endpoints expose it per automation. */
  history?: AutomationRunRecord[]
  claim?: AutomationClaim
}

/** Wire view: the persisted record (minus claim and bounded history) plus
 *  the answering process's live `running` projection and the latest run's
 *  execution summary. Full run history is served by GET /:id/runs. */
export interface AutomationView extends Omit<AutomationRecord, 'claim' | 'history'> {
  running?: boolean
  lastExecutionStatus?: AutomationExecutionStatus
  lastDenialCount?: number
}

export interface AutomationsSnapshot {
  automations: AutomationView[]
  now: number
}

export interface AutomationRunsResponse {
  runs: AutomationRunRecord[]
}

/** Stable pagination cursor for one history entry: `startedAt:run`. Run
 *  numbers alone are not unique (a skipped slot and the next actual run can
 *  share one). */
export function automationRunCursor(entry: Pick<AutomationRunRecord, 'startedAt' | 'run'>): string {
  return `${entry.startedAt}:${entry.run}`
}

export function parseAutomationRunCursor(raw: string): { startedAt: number; run: number } | undefined {
  const match = /^(\d+):(\d+)$/.exec(raw)
  if (!match) return undefined
  const startedAt = Number(match[1])
  const run = Number(match[2])
  if (!Number.isSafeInteger(startedAt) || startedAt < 0 || !Number.isSafeInteger(run) || run < 1) {
    return undefined
  }
  return { startedAt, run }
}

export interface AutomationPromptActionInput {
  type: 'prompt'
  prompt: string
  target?: AutomationPromptTarget
}
export type AutomationActionInput = AutomationPromptActionInput

export interface AutomationCreateInput {
  name: string
  trigger: AutomationTrigger
  action: AutomationActionInput
  /** Absolute workspace directory. Required by HTTP/tool callers when there
   *  is no creating session; the tool server fills the calling session's cwd. */
  cwd?: string
  creatorSessionId?: string
  expires?: string
  maxRuns?: number
}

export interface AutomationUpdateInput {
  name?: string
  trigger?: AutomationTrigger
  action?: AutomationActionInput
  /** A new expiry string, or false to remove it. Omitted keeps it. */
  expires?: string | false
  /** A new max run count, or false to remove it. Omitted keeps it. */
  maxRuns?: number | false
}

export interface AutomationListFilter {
  sessionId?: string
  cwd?: string
}

// ── Turn provenance ──────────────────────────────────────────────────────

/** Machine-readable origin of an automation-delivered user turn, carried on
 *  the transcript frame (`origin`) and persisted as the native user/message
 *  source. The model-facing text is untouched. */
export interface AutomationTurnOrigin {
  kind: 'automation'
  automationId: string
  name: string
  run: number
}

/** Every non-team synthetic turn provenance the host can stamp on a send. */
export type UserTurnOrigin = TeamMessageOrigin | AutomationTurnOrigin

export function isAutomationTurnOrigin(origin: unknown): origin is AutomationTurnOrigin {
  if (!origin || typeof origin !== 'object') return false
  const o = origin as Record<string, unknown>
  return (
    o.kind === 'automation' &&
    typeof o.automationId === 'string' &&
    typeof o.name === 'string' &&
    typeof o.run === 'number'
  )
}

// ── Validation helpers (shared by store coerce + service) ────────────────

export function isAutomationTrigger(value: unknown): value is AutomationTrigger {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (v.tz !== undefined && (typeof v.tz !== 'string' || v.tz.length === 0)) return false
  switch (v.type) {
    case 'at':
      return typeof v.at === 'string' && v.at.trim().length > 0
    case 'every':
      return typeof v.every === 'string' && v.every.trim().length > 0
    case 'cron':
      return typeof v.cron === 'string' && v.cron.trim().length > 0
    default:
      return false
  }
}

export function isAutomationPromptTarget(value: unknown): value is AutomationPromptTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (v.kind === 'session') return typeof v.sessionId === 'string' && v.sessionId.length > 0
  if (v.kind === 'new-session') {
    return (
      v.composition !== null &&
      typeof v.composition === 'object' &&
      !Array.isArray(v.composition) &&
      typeof (v.composition as { cwd?: unknown }).cwd === 'string'
    )
  }
  return false
}

export function isAutomationAction(value: unknown): value is AutomationAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return (
    v.type === 'prompt' &&
    typeof v.prompt === 'string' &&
    v.prompt.length > 0 &&
    isAutomationPromptTarget(v.target)
  )
}

export function automationTriggerEqual(a: AutomationTrigger, b: AutomationTrigger): boolean {
  if (a.type !== b.type) return false
  switch (a.type) {
    case 'at':
      return b.type === 'at' && a.at === b.at && a.tz === b.tz
    case 'every':
      return b.type === 'every' && a.every === b.every && a.tz === b.tz
    case 'cron':
      return b.type === 'cron' && a.cron === b.cron && a.tz === b.tz
  }
}

/** Structural equality over JSON-like values. Object key order is ignored;
 *  undefined properties are treated as absent. */
function automationJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!automationJsonEqual(a[i], b[i])) return false
    }
    return true
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined)
  const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bo, key)) return false
    if (!automationJsonEqual(ao[key], bo[key])) return false
  }
  return true
}

export function automationPromptTargetEqual(a: AutomationPromptTarget, b: AutomationPromptTarget): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'session' && b.kind === 'session') return a.sessionId === b.sessionId
  if (a.kind === 'new-session' && b.kind === 'new-session') {
    return (a.title ?? '') === (b.title ?? '') && automationJsonEqual(a.composition, b.composition)
  }
  return false
}

export function automationActionEqual(a: AutomationAction, b: AutomationAction): boolean {
  return a.prompt === b.prompt && automationPromptTargetEqual(a.target, b.target)
}

/** Structural projection of a session's create-time fields (the client's
 *  SessionInfo and the server's both satisfy it). */
export interface AutomationCompositionSource {
  cwd?: string
  model?: string
  agent?: string
  preset?: string
  presetRevision?: string
  profileId?: string
  permissionMode?: SdkAgentPermissionMode
  effortLevel?: string
  thinking?: ThinkingSetting
  betas?: string[]
  fastMode?: boolean
  taskBudget?: { total: number }
  additionalDirectories?: string[]
  pluginSettings?: PluginSessionSettingsMap
  mcpServerNames?: string[]
  enabledPlugins?: string[]
  firstPartyTools?: Record<string, boolean | null>
  appToolsGit?: boolean
}

/** Copy a session's persisted spawn composition into an automation snapshot.
 *  Mirrors "New like this": every field the create route can persist rides
 *  along, and first-party overrides use the create-time projection (boolean
 *  pins only; null inherit markers are dropped). Returns undefined when the
 *  source has no workspace directory. */
export function sessionSpawnSnapshotFromSession(
  session: AutomationCompositionSource,
  cwdFallback?: string,
): SessionSpawnSnapshot | undefined {
  const cwd = session.cwd ?? cwdFallback
  if (!cwd) return undefined
  const snapshot: SessionSpawnSnapshot = { cwd }
  if (session.model !== undefined) snapshot.model = session.model
  if (session.agent !== undefined) snapshot.agent = session.agent
  if (session.preset !== undefined) snapshot.preset = session.preset
  if (session.presetRevision !== undefined) snapshot.presetRevision = session.presetRevision
  if (session.profileId !== undefined) snapshot.profileId = session.profileId
  if (session.permissionMode !== undefined) snapshot.permissionMode = session.permissionMode
  if (session.effortLevel !== undefined) snapshot.effortLevel = session.effortLevel
  if (session.thinking !== undefined) snapshot.thinking = session.thinking
  if (session.betas !== undefined) snapshot.betas = [...session.betas]
  if (session.fastMode !== undefined) snapshot.fastMode = session.fastMode
  if (session.taskBudget !== undefined) snapshot.taskBudget = { total: session.taskBudget.total }
  if (session.additionalDirectories !== undefined) {
    snapshot.additionalDirectories = [...session.additionalDirectories]
  }
  if (session.pluginSettings !== undefined) {
    snapshot.pluginSettings = Object.fromEntries(
      Object.entries(session.pluginSettings).map(([pluginId, settings]) => [pluginId, { ...settings }]),
    )
  }
  if (session.mcpServerNames !== undefined) snapshot.mcpServerNames = [...session.mcpServerNames]
  if (session.enabledPlugins !== undefined) snapshot.enabledPlugins = [...session.enabledPlugins]
  const firstParty = firstPartyOverridesForCreate(session)
  if (firstParty !== undefined) snapshot.firstPartyTools = firstParty
  return snapshot
}

const OUTCOMES = new Set<string>(['fired', 'late', 'skipped', 'disabled', 'failed', 'expired'])
const STATUSES = new Set<string>(['active', 'paused', 'done'])
const EXECUTION_STATUSES = new Set<string>([
  'not-started',
  'dispatched',
  'running',
  'completed',
  'failed',
  'interrupted',
  'unknown',
])
const REASON_CODES = new Set<string>([
  'target-missing',
  'target-terminated',
  'workspace-missing',
  'session-create-failed',
  'agent-unavailable',
  'send-failed',
  'transient-error',
  'coalesced',
  'expired',
  'disabled',
])
const DENIAL_KINDS = new Set<string>([
  'permission',
  'question',
  'plan-review',
  'sandbox-escalation',
  'elicitation',
  'dialog',
  'plugin-approval',
])

function coerceDenialRecord(raw: unknown): AutomationDenialRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.kind !== 'string' || !DENIAL_KINDS.has(r.kind)) return null
  if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return null
  const optStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.length > 0 ? boundAutomationOutput(v, AUTOMATION_HISTORY_OUTPUT_MAX_BYTES) : undefined
  const out: AutomationDenialRecord = {
    kind: r.kind as AutomationDenialKind,
    at: r.at,
  }
  const toolName = optStr(r.toolName)
  if (toolName !== undefined) out.toolName = toolName
  const serverName = optStr(r.serverName)
  if (serverName !== undefined) out.serverName = serverName
  const detail = optStr(r.detail)
  if (detail !== undefined) out.detail = detail
  return out
}

/** Validate/normalize one persisted run-history entry. Malformed entries are
 *  dropped instead of failing the parent automation record. */
export function coerceAutomationRunRecord(raw: unknown): AutomationRunRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const run = typeof r.run === 'number' && Number.isInteger(r.run) && r.run > 0 ? r.run : null
  const startedAt = typeof r.startedAt === 'number' && Number.isFinite(r.startedAt) ? r.startedAt : null
  if (run === null || startedAt === null) return null
  const trigger = r.trigger === 'manual' ? 'manual' : r.trigger === 'scheduled' ? 'scheduled' : null
  if (trigger === null) return null
  if (r.outcome !== undefined && (typeof r.outcome !== 'string' || !OUTCOMES.has(r.outcome))) return null
  if (typeof r.execution !== 'string' || !EXECUTION_STATUSES.has(r.execution)) return null
  const attemptCount =
    typeof r.attemptCount === 'number' && Number.isInteger(r.attemptCount) && r.attemptCount > 0
      ? r.attemptCount
      : 1
  const optNum = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const optStr = (v: unknown): string | undefined => {
    if (typeof v !== 'string' || v.length === 0) return undefined
    return boundAutomationOutput(v, AUTOMATION_HISTORY_OUTPUT_MAX_BYTES)
  }
  const denials: AutomationDenialRecord[] = []
  let validDenialCount = 0
  if (Array.isArray(r.denials)) {
    for (const value of r.denials) {
      const denial = coerceDenialRecord(value)
      if (!denial) continue
      validDenialCount++
      if (denials.length < AUTOMATION_DENIAL_MAX) denials.push(denial)
    }
  }
  const denialCountRaw = optNum(r.denialCount)
  const denialCount =
    denialCountRaw !== undefined && Number.isInteger(denialCountRaw) && denialCountRaw >= 0
      ? Math.max(denialCountRaw, validDenialCount)
      : validDenialCount
  const out: AutomationRunRecord = {
    run,
    trigger,
    startedAt,
    attemptCount,
    execution: r.execution as AutomationExecutionStatus,
    denials,
    denialCount,
  }
  const finishedAt = optNum(r.finishedAt)
  if (finishedAt !== undefined) out.finishedAt = finishedAt
  if (typeof r.outcome === 'string') out.outcome = r.outcome as AutomationOutcome
  if (typeof r.reasonCode === 'string' && REASON_CODES.has(r.reasonCode)) {
    out.reasonCode = r.reasonCode as AutomationReasonCode
  }
  const reason = optStr(r.reason)
  if (reason !== undefined) out.reason = reason
  const output = optStr(r.output)
  if (output !== undefined) out.output = output
  const sessionId = optStr(r.sessionId)
  if (sessionId !== undefined) out.sessionId = sessionId
  const messageUuid = optStr(r.messageUuid)
  if (messageUuid !== undefined) out.messageUuid = messageUuid
  const messagePreview = optStr(r.messagePreview)
  if (messagePreview !== undefined) out.messagePreview = messagePreview
  const errorCode = optStr(r.errorCode)
  if (errorCode !== undefined) out.errorCode = errorCode
  const errorMessage = optStr(r.errorMessage)
  if (errorMessage !== undefined) out.errorMessage = errorMessage
  const turnSummary = optStr(r.turnSummary)
  if (turnSummary !== undefined) out.turnSummary = turnSummary
  return out
}

/** Validate/normalize one persisted automation record. Used on disk load: a
 *  single malformed entry is skipped (with a warning by the caller) instead
 *  of failing the whole store. */
export function coerceAutomationRecord(raw: unknown): AutomationRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' && r.id.startsWith('aut_') ? r.id : null
  const name = typeof r.name === 'string' ? r.name.trim() : ''
  const cwd = typeof r.cwd === 'string' ? r.cwd : ''
  const tz = typeof r.tz === 'string' ? r.tz : ''
  if (!id || !name || !cwd || !tz) return null
  if (!isAutomationTrigger(r.trigger) || !isAutomationAction(r.action)) return null
  if (typeof r.status !== 'string' || !STATUSES.has(r.status)) return null
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : null
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : null
  const runCount = typeof r.runCount === 'number' && Number.isInteger(r.runCount) && r.runCount >= 0 ? r.runCount : null
  if (createdAt === null || updatedAt === null || runCount === null) return null
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
  const rec: AutomationRecord = {
    id,
    name,
    createdAt,
    updatedAt,
    cwd,
    trigger: r.trigger,
    tz,
    action: r.action,
    status: r.status as AutomationStatus,
    runCount,
  }
  const creatorSessionId = str(r.creatorSessionId)
  if (creatorSessionId !== undefined) rec.creatorSessionId = creatorSessionId
  const expiresAt = num(r.expiresAt)
  if (expiresAt !== undefined) rec.expiresAt = expiresAt
  if (typeof r.maxRuns === 'number' && Number.isInteger(r.maxRuns) && r.maxRuns > 0) rec.maxRuns = r.maxRuns
  const nextDueAt = num(r.nextDueAt)
  if (nextDueAt !== undefined) rec.nextDueAt = nextDueAt
  const retryAt = num(r.retryAt)
  if (retryAt !== undefined) rec.retryAt = retryAt
  const lastRunAt = num(r.lastRunAt)
  if (lastRunAt !== undefined) rec.lastRunAt = lastRunAt
  if (typeof r.lastOutcome === 'string' && OUTCOMES.has(r.lastOutcome)) {
    rec.lastOutcome = r.lastOutcome as AutomationOutcome
  }
  if (typeof r.lastOutput === 'string') rec.lastOutput = r.lastOutput
  const lastMessageUuid = str(r.lastMessageUuid)
  if (lastMessageUuid !== undefined) rec.lastMessageUuid = lastMessageUuid
  const lastSessionId = str(r.lastSessionId)
  if (lastSessionId !== undefined) rec.lastSessionId = lastSessionId
  if (typeof r.lastSessionRun === 'number' && Number.isInteger(r.lastSessionRun) && r.lastSessionRun > 0) {
    rec.lastSessionRun = r.lastSessionRun
  }
  if (Array.isArray(r.history)) {
    // Keep the newest AUTOMATION_HISTORY_MAX *valid* entries; iterate backwards
    // so a corrupt tail does not hide older valid entries (malformed entries
    // are dropped without failing the parent record).
    const history: AutomationRunRecord[] = []
    for (let i = r.history.length - 1; i >= 0 && history.length < AUTOMATION_HISTORY_MAX; i--) {
      const entry = coerceAutomationRunRecord(r.history[i])
      if (entry) history.push(entry)
    }
    if (history.length > 0) rec.history = history.reverse()
  }
  const claim = r.claim
  if (claim && typeof claim === 'object' && !Array.isArray(claim)) {
    const c = claim as Record<string, unknown>
    if (
      typeof c.owner === 'string' &&
      typeof c.run === 'number' &&
      Number.isInteger(c.run) &&
      typeof c.startedAt === 'number' &&
      typeof c.expiresAt === 'number'
    ) {
      rec.claim = { owner: c.owner, run: c.run, startedAt: c.startedAt, expiresAt: c.expiresAt }
    }
  }
  return rec
}

/** UTF-8 byte length without Node's Buffer so this module stays browser-safe. */
export function automationPromptByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/** Bound output text to a valid UTF-8 byte budget (same contract as the opencode
 *  automation output cap). */
export function boundAutomationOutput(text: string, maxBytes = AUTOMATION_OUTPUT_MAX_BYTES): string {
  if (automationPromptByteLength(text) <= maxBytes) return text
  const suffix = '\n…[truncated]'
  const budget = Math.max(0, maxBytes - automationPromptByteLength(suffix))
  const truncated = new TextDecoder().decode(new TextEncoder().encode(text).subarray(0, budget))
  return truncated.replace(/\uFFFD+$/u, '') + suffix
}

/** One-line summary used by the `automation-tools` list output. */
export function summarizeTrigger(trigger: AutomationTrigger): string {
  switch (trigger.type) {
    case 'at':
      return `at ${trigger.at}`
    case 'every':
      return `every ${trigger.every}`
    case 'cron':
      return `cron ${trigger.cron}`
  }
}

export function summarizeTarget(target: AutomationPromptTarget): string {
  return target.kind === 'session' ? `session ${target.sessionId}` : `new session${target.title ? ` "${target.title}"` : ''}`
}
