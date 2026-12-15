// Shared vocabulary for Ask-aware sandbox behavior and one-shot escalation.
//
// `SANDBOX_ESCALATION_MODE` is an escalation-only target for a single approved
// call — it is NOT a configurable `SandboxMode` (`config.sandbox.mode` stays
// `off | workspace-write`). The model requests it through two transient tool
// input fields (`sandbox_permissions` + `justification`); the permission broker
// strips them before execution and hands the tool a one-shot
// `SandboxEscalationGrant` through its execution context instead.

import type { SandboxMode } from './sandbox.js'

export const SANDBOX_ESCALATION_MODE = 'danger-full-access' as const

export type SandboxEscalationMode = typeof SANDBOX_ESCALATION_MODE

export const SANDBOX_PERMISSIONS_FIELD = 'sandbox_permissions' as const
export const SANDBOX_JUSTIFICATION_FIELD = 'justification' as const

export interface SandboxEscalationRequest {
  requestedMode: SandboxEscalationMode
  justification: string
}

export interface SandboxEscalationGrant {
  mode: SandboxEscalationMode
}

export type SandboxBoundary = 'process' | 'write-fence' | 'none'

export interface PermissionEvidence {
  readOnlyHint?: boolean
  cwd: string
  writableRoots?: readonly string[]
  boundary: SandboxBoundary
}

export interface PermissionSandboxFacts {
  mode: SandboxMode
  backendAvailable: boolean
  unavailableReason?: string
  boundary: SandboxBoundary
  cwd: string
  writableRoots?: readonly string[]
}

export type SandboxEscalationParseResult =
  | { ok: true; request?: SandboxEscalationRequest }
  | { ok: false; message: string }

export function parseSandboxEscalationInput(input: Record<string, unknown>): SandboxEscalationParseResult {
  const permissions = input[SANDBOX_PERMISSIONS_FIELD]
  const justification = input[SANDBOX_JUSTIFICATION_FIELD]

  if (permissions === undefined) {
    if (justification === undefined) return { ok: true }
    if (typeof justification !== 'string') {
      return { ok: false, message: 'invalid justification: expected a non-empty sentence' }
    }
    if (justification.trim() === '') return { ok: true }
    return {
      ok: false,
      message: 'invalid escalation: justification is only valid together with sandbox_permissions',
    }
  }

  if (permissions !== SANDBOX_ESCALATION_MODE) {
    if (permissions === 'workspace-write') {
      return {
        ok: false,
        message: `invalid ${SANDBOX_PERMISSIONS_FIELD}: expected "${SANDBOX_ESCALATION_MODE}" (workspace-write is already in effect; no escalation is needed)`,
      }
    }
    return {
      ok: false,
      message: `invalid ${SANDBOX_PERMISSIONS_FIELD}: expected "${SANDBOX_ESCALATION_MODE}"`,
    }
  }

  if (justification === undefined) {
    return {
      ok: false,
      message: `invalid escalation: ${SANDBOX_PERMISSIONS_FIELD} requires a justification`,
    }
  }
  if (typeof justification !== 'string' || justification.trim() === '') {
    return { ok: false, message: 'invalid justification: expected a non-empty sentence' }
  }

  return {
    ok: true,
    request: { requestedMode: SANDBOX_ESCALATION_MODE, justification: justification.trim() },
  }
}

/** True when either escalation field is present with a meaningful value. A
 *  blank `justification` alone counts as absent, matching parse's no-fields
 *  case; a non-string justification counts as present so parse rejects it. */
export function hasSandboxEscalationFields(input: Record<string, unknown>): boolean {
  if (input[SANDBOX_PERMISSIONS_FIELD] !== undefined) return true
  const justification = input[SANDBOX_JUSTIFICATION_FIELD]
  if (justification === undefined) return false
  return !(typeof justification === 'string' && justification.trim() === '')
}

/** Shallow copy with both control fields removed; returns `input` unchanged
 *  when neither field is present. */
export function withoutSandboxEscalationFields(input: Record<string, unknown>): Record<string, unknown> {
  const hasPermissions = Object.hasOwn(input, SANDBOX_PERMISSIONS_FIELD)
  const hasJustification = Object.hasOwn(input, SANDBOX_JUSTIFICATION_FIELD)
  if (!hasPermissions && !hasJustification) return input
  const copy: Record<string, unknown> = { ...input }
  delete copy[SANDBOX_PERMISSIONS_FIELD]
  delete copy[SANDBOX_JUSTIFICATION_FIELD]
  return copy
}

export function sandboxDenialMarker(mode: 'workspace-write'): string {
  return `[sandbox: file access denied under ${mode} mode]`
}

export function sandboxEscalationHint(subject: 'command' | 'operation'): string {
  return `[sandbox: escalation available — retry this exact ${subject} once with sandbox_permissions: "danger-full-access" + justification; the approval prompt asks the user]`
}

export function sandboxUnavailableMessage(reason?: string): string {
  return `SANDBOX_UNAVAILABLE: ${reason || 'no sandbox backend is available on this host'}`
}

export function withSandboxEscalationSchema(
  schema: Record<string, unknown>,
  subject: 'command' | 'operation',
): Record<string, unknown> {
  const existingProperties = schema.properties
  const properties = typeof existingProperties === 'object' && existingProperties !== null && !Array.isArray(existingProperties)
    ? existingProperties as Record<string, unknown>
    : {}
  // The F1 userspace file fence (operation) is independent of the process
  // sandbox backend; only command escalation requires an enforcing backend.
  const backendRequirement = subject === 'command' ? ' and an enforcing backend is available' : ''
  return {
    ...schema,
    properties: {
      ...properties,
      sandbox_permissions: {
        type: 'string',
        enum: [SANDBOX_ESCALATION_MODE],
        description: `One-shot sandbox escalation for retrying an exact ${subject} the workspace sandbox denied (or one known to need writes outside the workspace). Only available in Always ask mode while workspace-write is active${backendRequirement}; requires justification and asks the user for approval.`,
      },
      justification: {
        type: 'string',
        description: `Required with sandbox_permissions: one sentence for the user explaining why this exact ${subject} needs to run outside the sandbox. Use the language of the user's request.`,
      },
    },
  }
}
