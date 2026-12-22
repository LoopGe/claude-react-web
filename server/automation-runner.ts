// Executes one claimed automation run.
//
// Prompt actions target either an existing session or a new ordinary session
// composed from the stored spawn snapshot. The host seam (satisfied by
// SessionManager through automation-host.ts in production, a fake in unit
// tests) is narrow so the runner is testable without spawning providers.
// Unrecoverable preconditions throw AutomationPreconditionError (the service
// pauses the automation with the reason); every other failure is retryable
// and gets the 5-minute backoff.

import { promises as fs } from 'node:fs'
import type {
  AutomationNewSessionTarget,
  AutomationReasonCode,
  AutomationRecord,
  AutomationTurnOrigin,
  SessionSpawnSnapshot,
} from '../shared/automation.js'
import type { AutomationRun } from './automation-lifecycle.js'
import { isLateRun } from './automation-lifecycle.js'

export class AutomationPreconditionError extends Error {
  readonly code: AutomationReasonCode

  constructor(message: string, code: AutomationReasonCode = 'transient-error') {
    super(message)
    this.name = 'AutomationPreconditionError'
    this.code = code
  }
}

export interface AutomationSessionInfoLike {
  id?: string
  cwd?: string
  terminated?: boolean
  slept?: boolean
  canRetryResume?: boolean
}

export interface AutomationCreateSessionInput {
  composition: SessionSpawnSnapshot
  title?: string
}

export interface AutomationRunnerHost {
  get(sessionId: string): AutomationSessionInfoLike
  isSessionLive(sessionId: string): boolean
  isSessionHeldElsewhere(sessionId: string): boolean
  /** True while a previously sent prompt uuid is still unconsumed. */
  isPromptPending(sessionId: string, uuid: string): boolean
  resume(sessionId: string): Promise<unknown>
  send(
    sessionId: string,
    text: string,
    clientOperationId?: string,
    skillMentions?: undefined,
    origin?: AutomationTurnOrigin,
  ): Promise<{ uuid?: string }>
  /** Create a fresh ordinary session from a stored spawn composition. */
  createSession(input: AutomationCreateSessionInput): Promise<{ id: string }>
}

export interface AutomationPromptRunOptions {
  /** Persist a newly created session for this run before the prompt is
   *  dispatched. Returning false aborts the dispatch (the claim was lost). */
  checkpointSession?: (sessionId: string) => Promise<boolean>
}

export interface AutomationRunResult {
  outcome: 'fired' | 'late' | 'skipped'
  output: string
  ran: boolean
  messageUuid?: string
  /** Session created/adopted by a new-session target. */
  sessionId?: string
}

function statusOfError(err: unknown): number | undefined {
  if (err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number') {
    return (err as { status: number }).status
  }
  return undefined
}

function messageOfError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Stable idempotency key for one automation run's prompt dispatch (same
 *  contract as opencode's `msg_<id>_<run>` identity). */
export function automationRunOperationId(automationId: string, run: number): string {
  return `automation:${automationId}:${run}`
}

async function ensureDirectory(cwd: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(cwd)
  } catch {
    throw new AutomationPreconditionError(`Session workspace directory does not exist: ${cwd}`, 'workspace-missing')
  }
  if (!stat.isDirectory()) {
    throw new AutomationPreconditionError(`Session workspace is not a directory: ${cwd}`, 'workspace-missing')
  }
}

/**
 * Resolve the session a new-session run should prompt. A run that already
 * checkpointed a session (failed mid-dispatch or crashed after spawning) adopts
 * that session — even from another host after resuming it — instead of
 * spawning a duplicate. Anything else creates a fresh session, checkpoints it,
 * and makes sure it is live before dispatch.
 */
async function resolveNewSession(
  host: AutomationRunnerHost,
  record: AutomationRecord,
  run: AutomationRun,
  target: AutomationNewSessionTarget,
  options: AutomationPromptRunOptions,
): Promise<string> {
  const prior =
    record.lastSessionId !== undefined && record.lastSessionRun === run.run
      ? record.lastSessionId
      : undefined
  if (prior !== undefined) {
    let usable = false
    try {
      const info = host.get(prior)
      usable = info.terminated !== true || info.canRetryResume === true
    } catch {
      usable = false
    }
    if (usable) {
      if (host.isSessionLive(prior)) return prior
      if (host.isSessionHeldElsewhere(prior)) {
        throw new Error(`Session ${prior} is live in another host instance; retry later`)
      }
      try {
        await host.resume(prior)
        return prior
      } catch (err) {
        const status = statusOfError(err)
        if (status !== 404 && status !== 410) throw err
        // The checkpointed session disappeared between probes; fall through
        // to creating a fresh one for this run.
      }
    }
  }

  await ensureDirectory(target.composition.cwd)

  let created: { id: string }
  try {
    created = await host.createSession({
      composition: target.composition,
      title: target.title ?? record.name,
    })
  } catch (err) {
    const status = statusOfError(err)
    const message = messageOfError(err)
    if (
      status === 400 ||
      status === 404 ||
      status === 410 ||
      /^agent ".*" is (?:not defined|disabled)$/.test(message)
    ) {
      const code: AutomationReasonCode = /^agent ".*" is (?:not defined|disabled)$/.test(message)
        ? 'agent-unavailable'
        : /directory|workspace/i.test(message)
          ? 'workspace-missing'
          : 'session-create-failed'
      throw new AutomationPreconditionError(`Cannot start session: ${message}`, code)
    }
    throw err
  }
  if (!created || typeof created.id !== 'string' || created.id.length === 0) {
    throw new Error('Session creation returned no session id')
  }

  // Persist the created session id BEFORE ensuring liveness / dispatching so
  // a retry or crash recovery of this run adopts it instead of spawning again.
  if (options.checkpointSession) {
    const ok = await options.checkpointSession(created.id)
    if (!ok) throw new Error('Automation claim was lost before prompt dispatch')
  }

  if (!host.isSessionLive(created.id)) {
    if (host.isSessionHeldElsewhere(created.id)) {
      throw new Error(`Session ${created.id} is live in another host instance; retry later`)
    }
    try {
      await host.resume(created.id)
    } catch (err) {
      const status = statusOfError(err)
      if (status === 400 || status === 404 || status === 410) {
        throw new AutomationPreconditionError(
          `Cannot start created session ${created.id}: ${messageOfError(err)}`,
          'session-create-failed',
        )
      }
      throw err
    }
  }
  return created.id
}

export async function executePromptRun(
  host: AutomationRunnerHost,
  record: AutomationRecord,
  run: AutomationRun,
  now: number,
  options: AutomationPromptRunOptions = {},
): Promise<AutomationRunResult> {
  const { action } = record
  if (action.type !== 'prompt') {
    throw new AutomationPreconditionError(`Unsupported automation action: ${String((action as { type?: unknown }).type)}`)
  }

  let sessionId: string
  let output: string
  let newSession = false

  if (action.target.kind === 'session') {
    sessionId = action.target.sessionId
    output = `Prompted session ${sessionId}`

    let info: AutomationSessionInfoLike
    try {
      info = host.get(sessionId)
    } catch (err) {
      throw new AutomationPreconditionError(
        `Target session ${sessionId} no longer exists (${messageOfError(err)})`,
        'target-missing',
      )
    }
    if (info.terminated === true && info.canRetryResume !== true) {
      throw new AutomationPreconditionError(`Target session ${sessionId} is terminated`, 'target-terminated')
    }

    // Coalesce: a scheduled slot whose previous automation prompt is still
    // unconsumed in the session does not enqueue another one.
    if (
      run.scheduled &&
      record.lastMessageUuid !== undefined &&
      host.isSessionLive(sessionId) &&
      host.isPromptPending(sessionId, record.lastMessageUuid)
    ) {
      return {
        outcome: 'skipped',
        output: 'Previous automation prompt is still pending in the session',
        ran: false,
      }
    }

    if (!host.isSessionLive(sessionId)) {
      if (host.isSessionHeldElsewhere(sessionId)) {
        // Ownership moved between the pre-claim probe and here: a retryable
        // failure rather than a permanent pause.
        throw new Error(`Session ${sessionId} is live in another host instance; retry later`)
      }
      try {
        await host.resume(sessionId)
      } catch (err) {
        const status = statusOfError(err)
        if (status === 404 || status === 410) {
          throw new AutomationPreconditionError(
            `Target session ${sessionId} cannot be resumed: ${messageOfError(err)}`,
            'target-missing',
          )
        }
        throw err
      }
    }
  } else {
    sessionId = await resolveNewSession(host, record, run, action.target, options)
    output = `Started new session ${sessionId}`
    newSession = true
  }

  let sent: { uuid?: string }
  try {
    sent = await host.send(sessionId, action.prompt, automationRunOperationId(record.id, run.run), undefined, {
      kind: 'automation',
      automationId: record.id,
      name: record.name,
      run: run.run,
    })
  } catch (err) {
    const status = statusOfError(err)
    if (status === 404 || status === 410) {
      throw new AutomationPreconditionError(
        `Target session ${sessionId} is unavailable: ${messageOfError(err)}`,
        'send-failed',
      )
    }
    throw err
  }

  return {
    outcome: isLateRun(run, now) ? 'late' : 'fired',
    output,
    ran: true,
    ...(sent.uuid !== undefined ? { messageUuid: sent.uuid } : {}),
    ...(newSession ? { sessionId } : {}),
  }
}
