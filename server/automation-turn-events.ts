// Automation turn telemetry: per-turn denial collection and the in-process
// turn-report fan-out from the session host back to AutomationService.
//
// Kept separate from automation-hub (which is the WS snapshot/changed fanout)
// and from brokers so a permission denial only appends to a small runtime
// array; the store is written once when the turn settles.

import {
  AUTOMATION_HISTORY_OUTPUT_MAX_BYTES,
  AUTOMATION_DENIAL_MAX,
  boundAutomationOutput,
  type AutomationDenialRecord,
  type AutomationTurnOrigin,
  type AutomationTurnReport,
  type AutomationTurnStatus,
} from '../shared/automation.js'
import type { Session } from './session-types.js'

type TurnReportListener = (report: AutomationTurnReport) => void

const listeners = new Set<TurnReportListener>()

export function subscribeAutomationTurnReports(listener: TurnReportListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function publishAutomationTurnReport(report: AutomationTurnReport): void {
  for (const listener of [...listeners]) {
    try {
      listener(report)
    } catch {
      // Report listeners must never break the pump/broker path.
    }
  }
}

/** Start tracking a new automation-origin turn (resets denials from any prior
 *  turn). Called when the prompt echo/consumption arms `automationOrigin`.
 *  Echo and consumption can both fire for the same prompt; re-arming the same
 *  origin must not wipe denials already collected during the turn. */
export function beginAutomationTurn(session: Session, origin: AutomationTurnOrigin): void {
  const prev = session.runtime.turn.automationOrigin
  const sameTurn =
    prev !== undefined &&
    prev.automationId === origin.automationId &&
    prev.name === origin.name &&
    prev.run === origin.run
  session.runtime.turn.automationOrigin = origin
  if (sameTurn) return
  session.runtime.turn.automationDenials = undefined
  session.runtime.turn.automationDenialCount = undefined
}

export function resetAutomationTurnTracking(session: Session): void {
  session.runtime.turn.automationDenials = undefined
  session.runtime.turn.automationDenialCount = undefined
}

/** Record one interactive request that was auto-denied/cancelled during an
 *  unattended automation turn. Detail rows are capped; count stays exact. */
export function recordAutomationDenial(
  session: Session,
  denial: Omit<AutomationDenialRecord, 'at'>,
): void {
  if (session.runtime.turn.automationOrigin === undefined) return
  const bound = (value: string | undefined): string | undefined =>
    value === undefined
      ? undefined
      : boundAutomationOutput(value, AUTOMATION_HISTORY_OUTPUT_MAX_BYTES)
  const list = (session.runtime.turn.automationDenials ??= [])
  if (list.length < AUTOMATION_DENIAL_MAX) {
    const toolName = bound(denial.toolName)
    const serverName = bound(denial.serverName)
    const detail = bound(denial.detail)
    list.push({
      kind: denial.kind,
      at: Date.now(),
      ...(toolName !== undefined ? { toolName } : {}),
      ...(serverName !== undefined ? { serverName } : {}),
      ...(detail !== undefined ? { detail } : {}),
    })
  }
  session.runtime.turn.automationDenialCount = (session.runtime.turn.automationDenialCount ?? 0) + 1
}

export interface AutomationTurnCompleteOptions {
  error?: string
  summary?: string
  finishedAt?: number
}

/** Finish the current automation-origin turn: publish its report (if any) and
 *  clear origin/denials. Idempotent: a later teardown sees no origin and emits
 *  nothing. */
export function completeAutomationTurn(
  session: Session,
  status: AutomationTurnStatus,
  opts: AutomationTurnCompleteOptions = {},
): void {
  const origin = session.runtime.turn.automationOrigin
  const denials = session.runtime.turn.automationDenials ?? []
  const denialCount = session.runtime.turn.automationDenialCount ?? denials.length
  if (origin !== undefined) {
    const error = opts.error !== undefined && opts.error.length > 0
      ? boundAutomationOutput(opts.error, AUTOMATION_HISTORY_OUTPUT_MAX_BYTES)
      : undefined
    const summary = opts.summary !== undefined && opts.summary.length > 0
      ? boundAutomationOutput(opts.summary, AUTOMATION_HISTORY_OUTPUT_MAX_BYTES)
      : undefined
    publishAutomationTurnReport({
      automationId: origin.automationId,
      run: origin.run,
      sessionId: session.meta.id,
      status,
      finishedAt: opts.finishedAt ?? Date.now(),
      ...(error !== undefined ? { error } : {}),
      ...(summary !== undefined ? { summary } : {}),
      denials: denials.map((d) => ({ ...d })),
      denialCount,
    })
  }
  session.runtime.turn.automationOrigin = undefined
  resetAutomationTurnTracking(session)
}

/** Test hook — clears module-level listeners. */
export function __resetAutomationTurnReportsForTests(): void {
  listeners.clear()
}
