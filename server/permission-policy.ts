// Pure permission policy tables and decision helpers for PermissionBroker.
// Extracted from permission-broker.ts so security-critical allowlists, plugin
// approval decoding and SubmitPlan input validation are table-testable without
// a Session, pending queue or WebSocket broadcast.

import type {
  PendingPermission,
  PermissionDecisionSummary,
  QuestionAnswer,
} from './session-types.js'
import { toolServerRegistry } from './tool-servers/registry.js'
import { SUBMIT_PLAN_TOOL_NAME } from '../shared/interactive-tools.js'
import { APPROVAL_ANSWER, type PermissionApproval } from '../shared/permission-request.js'
import type { PluginApprovalResult } from '../shared/app-plugins/plugin-approval.js'

/** In-process tool FQNs declared read-only (e.g. `mcp__git-tools__git_status`,
 *  `mcp__appdebug__logs`). These are safe in every permission mode the way the
 *  built-in read tools are — the SDK's own `readOnlyHint` annotation is not
 *  surfaced through the canUseTool options, so the generic ToolServerRegistry's
 *  annotation-derived FQN set is the single source.
 *
 *  LOOKED UP PER CALL, deliberately NOT a module-level snapshot: `appdebug`
 *  is registered at RUNTIME (enableDevMode, called from runServer after this
 *  module has loaded), so a load-time capture would miss its read-only FQNs
 *  and deny/prompt for tools the spec requires to auto-approve. The registry
 *  holds a handful of servers, so rebuilding the Set is cheap. */
export function firstPartyReadOnlyTools(): ReadonlySet<string> {
  return toolServerRegistry.readOnlyToolFqns()
}

/** True for a plugin-raised approval parked on the question channel. */
export function isPluginApprovalPending(
  p: PendingPermission,
): p is Extract<PendingPermission, { origin: 'plugin' }> {
  return p.kind === 'question' && p.origin === 'plugin'
}

/** Decode the answer-question payload for a plugin approval. Free text,
 *  skipped questions, multiple selections and unoffered "always" tokens all
 *  fail closed as a cancelled request. */
export function approvalResult(approval: PermissionApproval, answers: QuestionAnswer[]): PluginApprovalResult {
  const selected = answers.length === 1 ? answers[0] : null
  if (selected === APPROVAL_ANSWER.allowSession) return { outcome: 'approved', remember: false }
  if (selected === APPROVAL_ANSWER.deny) return { outcome: 'denied', remember: false }
  if (approval.remember && selected === APPROVAL_ANSWER.allowAlways) return { outcome: 'approved', remember: true }
  if (approval.remember && selected === APPROVAL_ANSWER.denyAlways) return { outcome: 'denied', remember: true }
  return { outcome: 'cancelled' }
}

export function approvalDecisionSummary(result: PluginApprovalResult): PermissionDecisionSummary {
  if (result.outcome === 'approved') {
    return { behavior: 'allow', persisted: result.remember, message: 'approval granted' }
  }
  if (result.outcome === 'denied') {
    return { behavior: 'deny', persisted: result.remember, message: 'approval denied' }
  }
  return { behavior: 'deny', persisted: false, message: 'approval cancelled' }
}

/** Validate the SubmitPlan input before any pending card exists. Bad input is
 *  a model-correctable deny; the accepted plan keeps its original text. */
export function validateSubmitPlanInput(
  plan: unknown,
): { ok: true; plan: string } | { ok: false; message: string } {
  if (typeof plan !== 'string' || !plan.trim()) {
    return { ok: false, message: 'SubmitPlan requires a non-empty markdown plan.' }
  }
  // Match the tool's contract: a "#" heading is what the plan card and the
  // executor rely on to parse the proposal.
  if (!/^#\s+\S/.test(plan.trim())) {
    return { ok: false, message: 'SubmitPlan requires a markdown plan starting with a "#" heading.' }
  }
  return { ok: true, plan }
}

/** Read-only built-in tools that `default` (Always ask) and `dontAsk` mode
 *  auto-approve. Conservative first cut: only tools that purely read/inspect.
 *  WebFetch/WebSearch (network) and TodoWrite (mutates todo state) are
 *  intentionally excluded → they prompt under default and are auto-denied
 *  under dontAsk. Under dontAsk, read-only Bash commands are handled
 *  separately via isReadOnlyBash; under default even read-only Bash prompts. */
export const READONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Read',
  'AttachmentRead',
  'Grep',
  'Glob',
  // Directory listing: read-only entry metadata, no file contents.
  'LS',
  'NotebookRead',
  // A skill load only reads the SKILL.md body into the conversation — no
  // mutation, no network. Applies to the native provider's Skill tool too.
  // Assumes the CLI's own skill load has no side effect; a forked skill's
  // inner tool calls are still classified individually.
  'Skill',
  // The native structured-output terminal capture: it records the run's
  // answer (no filesystem mutation, no network), so a structured run must
  // be able to finish under CI lockdown. Inert for claude — no such tool
  // exists there (the CLI's structured output rides outputFormat, not a
  // tool). Deliberately a name-set entry, NOT a dontAsk readOnlyHint
  // exemption: the hint channel would also admit native WebFetch/WebSearch
  // (readOnlyHint: true), which dontAsk excludes as network ops.
  'StructuredOutput',
])

/** Built-in read-only names plus the registry-declared first-party read-only
 *  FQNs. Looked up per call so runtime registrations are observed. */
export function isReadOnlyAutoApprovedTool(toolName: string): boolean {
  return READONLY_TOOL_NAMES.has(toolName) || firstPartyReadOnlyTools().has(toolName)
}

/** Tools that are always safe in auto-mode — they either only read,
 *  manage internal task state, or are interactive signals that are
 *  already intercepted above (AskUserQuestion, SubmitPlan).
 *  Aligned with SDK's SAFE_YOLO_ALLOWLISTED_TOOLS. */
export const SAFE_AUTO_TOOLS: ReadonlySet<string> = new Set([
  // Read-only
  'Read', 'AttachmentRead', 'Grep', 'Glob', 'LS', 'NotebookRead',
  // A skill load only reads SKILL.md into the conversation (both providers).
  'Skill',
  // Code intelligence (read-only)
  'LSP', 'ToolSearch', 'ListMcpResources', 'ReadMcpResource',
  // Task management
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskStop', 'TaskOutput',
  // Plan proposal (SubmitPlan is intercepted above, listed here for
  // defense-in-depth)
  SUBMIT_PLAN_TOOL_NAME,
  // Inter-agent messaging
  'SendMessage', 'TeamCreate', 'TeamDelete',
  // Agent Team session-local control tools (native): they only coordinate
  // team stores and sessions — no filesystem or network access. Safe in auto
  // mode, like the Task* family; they never open a permission dialog.
  // team_wait only waits for a team event (read-only, bounded timeout).
  // team_permission_request only records a pending request for the user to
  // decide — it grants nothing, and no model tool can approve or reject it.
  // team_remove_member and team_disband are deliberately NOT here: they
  // permanently delete teammate sessions (and the whole team's data for
  // disband), so they go through the normal classifier gate in auto mode and
  // prompt the user in default mode. The worktree merge/discard tools also
  // stay outside this set (they mutate git branches and the lead workspace).
  'team_spawn', 'team_member_update', 'team_list_agents', 'team_send_message',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'team_report',
  'team_shutdown_response', 'team_wait', 'team_permission_request',
  // User interaction (intercepted above but guard just in case)
  'AskUserQuestion',
  // Non-destructive (WebSearch intentionally excluded — network op per SDK)
  'Sleep',
])
