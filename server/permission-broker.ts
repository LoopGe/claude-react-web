// Permission arbitration for tool-use requests.
//
// Extracted from session-manager.ts for modularity and testability.
// PermissionBroker owns:
//   - canUseTool callback construction (the core permission gate)
//   - decide / answerQuestion (client decision responses)
//   - listPending / denyAll (query and teardown)
//   - per-session permission broadcast (request + resolved)
//
// SessionManager retains:
//   - Global broadcast of permission_request events (desktop notifications)
//   - persist() after decide/answerQuestion (session metadata updates)
//   - setPermissionMode (session.permissionMode mutation)

import type { CanUseTool, PermissionResult } from '../shared/sdk-shapes/index.js'
import { randomUUID } from 'node:crypto'
import type {
  PendingPermission,
  PermissionEvent,
  PermissionRequestSnapshot,
  PermissionDecisionSummary,
  PermissionSubscriber,
  QuestionAnswer,
  Session,
} from './session-types.js'
import { toSnapshot, sanitizeQuestions, formatQuestionAnswers, formatQuestionClarification, promoteToSession } from './permission-helpers.js'
import { HttpError } from './errors.js'
import { createAsyncSubscription } from './async-subscription.js'
import { createLogger } from './log.js'
import { EDIT_TOOL_PATH_FIELD, isAutoApprovableEditBash, isInScopeEditTool, isInScopePath, isSensitiveAutoEditPath } from './accept-edits-bash.js'
import {
  hasSandboxEscalationFields,
  parseSandboxEscalationInput,
  sandboxDenialMarker,
  sandboxEscalationHint,
  sandboxUnavailableMessage,
  withoutSandboxEscalationFields,
  type PermissionSandboxFacts,
  type SandboxBoundary,
  type SandboxEscalationGrant,
  type SandboxEscalationRequest,
} from '../shared/sandbox-escalation.js'
import { resolveWritableTarget } from './providers/native/path-fence.js'
import { isMemoryRootWrite, isMemoryRootRead, type MemoryRoots } from './memory-permission.js'
import { toolServerRegistry } from './tool-servers/registry.js'
import { SUBMIT_PLAN_TOOL_NAME } from '../shared/interactive-tools.js'
import { APPROVAL_ANSWER, type PermissionApproval } from '../shared/permission-request.js'
import type { PluginApprovalResult } from '../shared/app-plugins/plugin-approval.js'
import { recordAutomationDenial } from './automation-turn-events.js'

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
import { isAutoApprovableEditPowerShell } from './accept-edits-powershell.js'
import { isReadOnlyBash } from './readonly-bash.js'
import { classifyToolAction, sanitizeToolInput } from './auto-classifier.js'
import type { AuxLlmTarget } from './anthropic-api.js'
import type { UsageAuxReading } from '../shared/usage.js'
import { ClassifierLimiter } from './auto-classifier-limiter.js'
import { getMessagesForClassifier } from './session-utils.js'
import { AutoDenialTracker } from './auto-denial-tracker.js'
import { QUESTION_RESULT } from '../shared/question-result.js'

// The question-result marker + check live in shared/question-result.ts
// (neutral, host-free); the broker stamps the marker and re-exports both so
// host consumers can keep importing them from here.
export { QUESTION_RESULT, isQuestionResult } from '../shared/question-result.js'

/** True for a plugin-raised approval parked on the question channel. */
function isPluginApprovalPending(
  p: PendingPermission,
): p is Extract<PendingPermission, { origin: 'plugin' }> {
  return p.kind === 'question' && p.origin === 'plugin'
}

/** Decode the answer-question payload for a plugin approval. Free text,
 *  skipped questions, multiple selections and unoffered "always" tokens all
 *  fail closed as a cancelled request. */
function approvalResult(approval: PermissionApproval, answers: QuestionAnswer[]): PluginApprovalResult {
  const selected = answers.length === 1 ? answers[0] : null
  if (selected === APPROVAL_ANSWER.allowSession) return { outcome: 'approved', remember: false }
  if (selected === APPROVAL_ANSWER.deny) return { outcome: 'denied', remember: false }
  if (approval.remember && selected === APPROVAL_ANSWER.allowAlways) return { outcome: 'approved', remember: true }
  if (approval.remember && selected === APPROVAL_ANSWER.denyAlways) return { outcome: 'denied', remember: true }
  return { outcome: 'cancelled' }
}

function approvalDecisionSummary(result: PluginApprovalResult): PermissionDecisionSummary {
  if (result.outcome === 'approved') {
    return { behavior: 'allow', persisted: result.remember, message: 'approval granted' }
  }
  if (result.outcome === 'denied') {
    return { behavior: 'deny', persisted: result.remember, message: 'approval denied' }
  }
  return { behavior: 'deny', persisted: false, message: 'approval cancelled' }
}

/** A broker result that may carry the internal question-result marker or a
 *  one-shot sandbox escalation grant (plain optional field — native-session
 *  reads it without importing host modules). */
export type BrokerPermissionResult = PermissionResult & {
  [QUESTION_RESULT]?: true
  sandboxEscalation?: SandboxEscalationGrant
}

/** The SDK's `CanUseTool` with the return narrowed to non-nullable. SDK
 *  ≥0.3.25x allows a callback to return null under the out-of-band protocol
 *  (the host has already echoed `options.requestId` via its own transport, so
 *  the SDK must skip writing the control_response). This broker never does
 *  that — it always resolves in-band through the SDK's awaited promise
 *  (createPendingRequest → PermissionResult) — so its results are never null.
 *  Returning `Promise<PermissionResult>` is still assignable to `CanUseTool`
 *  at the `query({ canUseTool })` call site. */
export type BrokerCanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2] & {
    permissionMode?: string
    /** The calling provider's tool-definition read-only metadata
     *  (`ToolDef.readOnlyHint` — for MCP tools, the server's declared
     *  `annotations.readOnlyHint`). The SDK's canUseTool options do not
     *  surface it, so the native loop threads it through its permission
     *  seam. It remains part of the permission-request evidence (tool cards
     *  and the conservative read-only fast paths); absent is always "not
     *  proven" (fail-closed). */
    readOnlyHint?: boolean
    /** Sandbox facts for the calling tool: configured/effective mode, backend
     *  availability, the tool's boundary, and the live cwd/writable roots.
     *  Absent when the host configured no sandbox port or the caller supplied
     *  no evidence (the non-sandbox behavior is unchanged). */
    sandboxFacts?: PermissionSandboxFacts
    /** The calling tool's boundary when known even without `sandboxFacts`
     *  (e.g. sandbox mode off). Passed only for escalation-capable tools
     *  (`process`/`write-fence`), so non-capable tools' same-named inputs stay
     *  ordinary tool input. */
    sandboxBoundary?: SandboxBoundary
  },
) => Promise<BrokerPermissionResult>

const log = createLogger('broker')

/** Read-only built-in tools that `default` (Always ask) and `dontAsk` mode
 *  auto-approve. Conservative first cut: only tools that purely read/inspect.
 *  WebFetch/WebSearch (network) and TodoWrite (mutates todo state) are
 *  intentionally excluded → they prompt under default and are auto-denied
 *  under dontAsk. Under dontAsk, read-only Bash commands are handled
 *  separately via isReadOnlyBash; under default even read-only Bash prompts. */
const READONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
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

/** Canonicalize a root for the real-path sensitivity check. `resolvedTarget`
 *  is canonical, so roots must be too (Windows 8.3 temp paths, macOS `/var`). */
async function canonicalSensitivityRoot(root: string): Promise<string> {
  try {
    return await resolveWritableTarget(root, '.', [])
  } catch {
    return root
  }
}

/** Built-in read-only names plus the registry-declared first-party read-only
 *  FQNs. Looked up per call so runtime registrations are observed. */
function isReadOnlyAutoApprovedTool(toolName: string): boolean {
  return READONLY_TOOL_NAMES.has(toolName) || firstPartyReadOnlyTools().has(toolName)
}

/** Tools that are always safe in auto-mode — they either only read,
 *  manage internal task state, or are interactive signals that are
 *  already intercepted above (AskUserQuestion, SubmitPlan).
 *  Aligned with SDK's SAFE_YOLO_ALLOWLISTED_TOOLS. */
const SAFE_AUTO_TOOLS: ReadonlySet<string> = new Set([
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
  // team_remove_member is deliberately NOT here: it permanently deletes a
  // teammate session, so it goes through the normal classifier gate in auto
  // mode and prompts the user in default mode.
  'team_spawn', 'team_member_update', 'team_list_agents', 'team_send_message',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  // User interaction (intercepted above but guard just in case)
  'AskUserQuestion',
  // Non-destructive (WebSearch intentionally excluded — network op per SDK)
  'Sleep',
])

export class PermissionBroker {
  /** Per-broker concurrency limiter for auto-mode classifier calls.
   *  Shared across all sessions managed by this broker instance. */
  private classifierLimiter = new ClassifierLimiter(5)

  /** Resolver for a session's auxiliary LLM target — the model the auto-mode
   *  classifier runs on plus the credentials of that session's own profile
   *  (see AuxLlmTarget). Required: a broker built without it would silently
   *  lose the classifier's model and, with the shipped
   *  `autoClassifierModel: ''` default, fail closed to the human prompt on
   *  every tool call. */
  private auxTargetFor: (sessionId: string) => AuxLlmTarget | undefined

  /** Optional auxiliary-usage sink for classifier verdicts. */
  private recordAuxUsage?: (sessionId: string, usage: UsageAuxReading, model: string) => void

  constructor(
    auxTargetFor: (sessionId: string) => AuxLlmTarget | undefined,
    recordAuxUsage?: (sessionId: string, usage: UsageAuxReading, model: string) => void,
  ) {
    this.auxTargetFor = auxTargetFor
    this.recordAuxUsage = recordAuxUsage
  }

  /** Per-session denial tracker for auto mode. When consecutive denials
   *  reach 3 or total denials reach 20, the classifier is skipped and
   *  the tool call falls through to the human prompt. */
  private denialTrackers = new Map<string, AutoDenialTracker>()

  private getDenialTracker(sessionId: string): AutoDenialTracker {
    let t = this.denialTrackers.get(sessionId)
    if (!t) { t = new AutoDenialTracker(); this.denialTrackers.set(sessionId, t) }
    return t
  }

  /** Remove the denial tracker for a session that is being unloaded.
   *  Prevents unbounded growth of the tracker map. */
  removeDenialTracker(sessionId: string): void {
    this.denialTrackers.delete(sessionId)
  }

  /** Broker-owned pending permission/question table, one per live Session.
   *  The Session no longer carries `pending`; the broker is the single owner.
   *  Weak-keyed by the Session object so a teardown (or GC after the manager
   *  drops it) releases the table, and two Session objects with the same id
   *  never share pending state. */
  private readonly pendingBySession = new WeakMap<Session, Map<string, PendingPermission>>()

  /** Pending requests for a session (lazily allocated). */
  pendingOf(session: Session): Map<string, PendingPermission> {
    let pending = this.pendingBySession.get(session)
    if (!pending) {
      pending = new Map()
      this.pendingBySession.set(session, pending)
    }
    return pending
  }

  /** Pending request count without allocating a table for sessions that
   *  never prompted. Accepts undefined for the manager's diagnostics paths. */
  pendingCount(session: Session | undefined): number {
    return session ? (this.pendingBySession.get(session)?.size ?? 0) : 0
  }

  // ─── canUseTool construction ──────────────────────────────────────

  /** Shared lifecycle for creating a pending permission/question request.
   *  Handles timeout timer, abort handler, wrapped resolve, and broadcast.
   *  Callers only supply the kind-specific PendingPermission fields.
   *
   *  `notifyPendingChanged` fires after every mutation of the session's
   *  broker-owned pending table (enqueue, timeout, abort) so the manager can
   *  rebroadcast a fresh SessionInfo whose `pendingPermissionCount` reflects the new size.
   *  decide() / answerQuestion() / denyAll() paths are NOT covered here
   *  because the manager already wraps them with persist() / unload-time
   *  broadcasts. */
  private createPending<P extends PendingPermission, R>(
    session: Session,
    ctx: { toolUseID: string; signal: AbortSignal },
    broadcastReq: (s: Session, p: PendingPermission) => void,
    broadcastRes: (s: Session, pid: string, d: PermissionDecisionSummary) => void,
    notifyPendingChanged: (s: Session) => void,
    buildPending: (
      pid: string,
      resolve: (result: R) => void,
      abortHandler: () => void,
    ) => P,
    abortedResult: (toolUseID: string) => R,
    label?: string,
  ): Promise<R> {
    return new Promise<R>((resolve) => {
      const pid = randomUUID()
      if (label) log.info(`[session ${session.meta.id}] ${label} ${pid}`)
      const abortHandler = () => {
        if (!this.pendingOf(session).has(pid)) return
        this.pendingOf(session).delete(pid)
        log.info(`[session ${session.meta.id}] permission ${pid} aborted (interrupt)`)
        resolve(abortedResult(ctx.toolUseID))
        broadcastRes(session, pid, {
          behavior: 'deny',
          persisted: false,
          message: 'aborted',
        })
        notifyPendingChanged(session)
      }
      const pending = buildPending(pid, resolve, abortHandler)
      this.pendingOf(session).set(pid, pending)
      ctx.signal.addEventListener('abort', abortHandler, { once: true })
      broadcastReq(session, pending)
      notifyPendingChanged(session)
    })
  }

  private createPendingRequest<P extends PendingPermission>(
    session: Session,
    ctx: { toolUseID: string; signal: AbortSignal },
    broadcastReq: (s: Session, p: PendingPermission) => void,
    broadcastRes: (s: Session, pid: string, d: PermissionDecisionSummary) => void,
    notifyPendingChanged: (s: Session) => void,
    buildPending: (
      pid: string,
      resolve: (result: PermissionResult) => void,
      abortHandler: () => void,
    ) => P,
    label?: string,
  ): Promise<PermissionResult> {
    return this.createPending<P, PermissionResult>(
      session,
      ctx,
      broadcastReq,
      broadcastRes,
      notifyPendingChanged,
      buildPending,
      (toolUseID) => ({ behavior: 'deny', message: 'aborted', interrupt: false, toolUseID }),
      label,
    )
  }

  /**
   * Park a plugin-originated approval on the session's pending-question
   * channel. The host renders it through the question dialog and resolves it
   * with the user's decision; cancellation by abort, session close or an
   * unsupported dismissal resolves `cancelled`, never a grant.
   */
  requestApproval(
    session: Session,
    request: PermissionApproval,
    ctx: { signal: AbortSignal; toolName: string; toolUseID?: string },
    onPermissionRequest: (session: Session, snapshot: PermissionRequestSnapshot) => void,
    onPendingChanged: (session: Session) => void,
  ): Promise<PluginApprovalResult> {
    if (ctx.signal.aborted) return Promise.resolve({ outcome: 'cancelled' })
    if (session.runtime.turn.automationOrigin !== undefined) {
      recordAutomationDenial(session, {
        kind: 'plugin-approval',
        toolName: ctx.toolName,
        detail: 'Plugin approval request cancelled during unattended automation turn',
      })
      return Promise.resolve({ outcome: 'cancelled' })
    }
    const toolUseID = ctx.toolUseID ?? ''
    const broadcastReq = (s: Session, p: PendingPermission) => {
      const snapshot = toSnapshot(p)
      this.broadcastPermissionRequest(s, p, snapshot)
      onPermissionRequest(s, snapshot)
    }
    const broadcastRes = (s: Session, pid: string, d: PermissionDecisionSummary) => {
      this.broadcastPermissionResolved(s, pid, d)
    }
    return this.createPending<Extract<PendingPermission, { origin: 'plugin' }>, PluginApprovalResult>(
      session,
      { toolUseID, signal: ctx.signal },
      broadcastReq,
      broadcastRes,
      onPendingChanged,
      (pid, resolveApproval, abortHandler) => ({
        kind: 'question',
        id: pid,
        toolName: ctx.toolName,
        questions: [],
        approval: request,
        origin: 'plugin',
        toolUseID,
        createdAt: Date.now(),
        resolveApproval,
        signal: ctx.signal,
        abortHandler,
      }),
      () => ({ outcome: 'cancelled' }),
      `plugin approval request (${request.subject?.name ?? 'unscoped'})`,
    )
  }

  /** Build the canUseTool callback for a session.
   *
   *  `onPermissionRequest` is called for global broadcast (desktop
   *  notifications on dormant sessions). Per-session broadcast to
   *  permissionSubscribers happens internally.
   *
   *  `onPendingChanged` fires whenever the session's pending map mutates
   *  via this broker ?enqueue, timeout, or abort. The manager uses it
   *  to rebroadcast SessionInfo so the sidebar can show a pending-count
   *  badge. (decide/answerQuestion/denyAll are NOT routed through here
   *  because the manager already follows them with its own persist/
   *  broadcast.)
   *
   *  IMPORTANT: `session` must be the fully-constructed Session object.
   *  Calling this before the session is assigned would pass undefined. */
  buildCanUseTool(
    session: Session,
    onPermissionRequest: (session: Session, snapshot: PermissionRequestSnapshot) => void,
    onPendingChanged: (session: Session) => void = () => { /* no-op default */ },
  ): BrokerCanUseTool {
    // Capture broadcast callbacks for use inside the closure.
    const broadcastReq = (s: Session, p: PendingPermission) => {
      const snapshot = toSnapshot(p)
      this.broadcastPermissionRequest(s, p, snapshot)
      onPermissionRequest(s, snapshot)
    }
    const broadcastRes = (s: Session, pid: string, d: PermissionDecisionSummary) => {
      this.broadcastPermissionResolved(s, pid, d)
    }

    const canUseTool: BrokerCanUseTool = async (toolName, toolInput, ctx) => {
      // One call uses one mode: native main turns pass their active-turn
      // holder (turn-start snapshot, refreshed in place by an explicit user
      // mode switch so the next call binds the new mode), while all other
      // callers retain the session's current next-turn value.
      const mode = ctx.permissionMode ?? session.meta.permissionMode ?? 'default'
      const sandboxBoundary = ctx.sandboxFacts?.boundary ?? ctx.sandboxBoundary ?? 'none'
      const escalationCapable = sandboxBoundary === 'process' || sandboxBoundary === 'write-fence'
      const denyResult = (message: string): BrokerPermissionResult => ({
        behavior: 'deny',
        message,
        interrupt: false,
        toolUseID: ctx.toolUseID,
      })
      const allowResult = (input: Record<string, unknown>): BrokerPermissionResult => ({
        behavior: 'allow',
        // Control fields are engine-only for escalation-capable tools; other
        // tools may legitimately accept inputs with these names.
        updatedInput: escalationCapable ? withoutSandboxEscalationFields(input) : input,
        toolUseID: ctx.toolUseID,
      })
      const requestPending = (
        opts: {
          sandboxEscalation?: SandboxEscalationRequest
          suppressAlwaysAllowRule?: boolean
          label?: string
        } = {},
      ) => {
        // Automation-origin turns run unattended: never park an interactive
        // ask for a human. Deny immediately so the model can re-plan and the
        // transcript shows the denial.
        const automationOrigin = session.runtime.turn.automationOrigin
        if (automationOrigin !== undefined) {
          const mcpServer = (ctx as { mcpServer?: unknown }).mcpServer
          recordAutomationDenial(session, {
            kind: opts.sandboxEscalation !== undefined ? 'sandbox-escalation' : 'permission',
            toolName,
            ...(typeof mcpServer === 'string' && mcpServer.length > 0 ? { serverName: mcpServer } : {}),
            detail: opts.sandboxEscalation !== undefined
              ? 'Sandbox escalation request auto-denied during unattended automation turn'
              : 'Interactive permission request auto-denied during unattended automation turn',
          })
          return Promise.resolve(
            denyResult(
              `Automation "${automationOrigin.name}" is running unattended: interactive permission requests are auto-denied.`,
            ),
          )
        }
        return this.createPendingRequest(session, ctx, broadcastReq, broadcastRes, onPendingChanged, (pid, resolve, abortHandler) => ({
        kind: 'permission' as const,
        id: pid,
        toolName,
        input: toolInput,
        title: ctx.title,
        displayName: ctx.displayName,
        description: ctx.description,
        suggestions: ctx.suggestions,
        defaultToNo: ctx.defaultToNo,
        suppressAlwaysAllowRule: opts.suppressAlwaysAllowRule ?? ctx.suppressAlwaysAllowRule,
        mcpServer: ctx.mcpServer,
        ...(opts.sandboxEscalation ? { sandboxEscalation: opts.sandboxEscalation } : {}),
        ...(escalationCapable ? { sandboxControlFields: true } : {}),
        toolUseID: ctx.toolUseID,
        createdAt: Date.now(),
        resolve,
        signal: ctx.signal,
        abortHandler,
      }), opts.label ?? `tool permission request — ${toolName}`)
      }
      // Per-call trace ?gated through the scope logger. To enable just
      // this scope without flooding the rest:
      //   LOG_LEVEL=debug LOG_SCOPES=broker
      // Used to investigate whether subagent tool calls actually route
      // through canUseTool (key signal: does `agentID=<uuid>` ever appear
      // for a subagent's Bash, and does sessionMode reflect bypass?).
      log.debug(
        `canUseTool fired ?tool=${toolName} ` +
        `agentID=${ctx.agentID ?? 'main'} ` +
        `sessionMode=${mode} ` +
        `toolUseID=${ctx.toolUseID}`,
      )
      // `AskUserQuestion` is an interactive tool (not a permission check)
      // but it still routes through canUseTool. Intercepting here is the
      // only reliable way to override its output ?PreToolUse.block and
      // PostToolUse.updatedToolOutput were tested against SDK 2.1.133
      // and neither actually short-circuits the built-in "no interactive
      // UI" placeholder handler. canUseTool deny+message DOES short-
      // circuit it: the model sees our `message` as the tool_result and
      // proceeds as if it got a real answer. See docs in README.
      if (toolName === 'AskUserQuestion') {
        const automationOrigin = session.runtime.turn.automationOrigin
        if (automationOrigin !== undefined) {
          recordAutomationDenial(session, {
            kind: 'question',
            toolName: 'AskUserQuestion',
            detail: 'Interactive question auto-denied during unattended automation turn',
          })
          return {
            behavior: 'deny',
            message: JSON.stringify({
              note: `Automation "${automationOrigin.name}" is running unattended: interactive questions are unavailable.`,
              answers: [],
            }),
            interrupt: false,
            toolUseID: ctx.toolUseID,
            [QUESTION_RESULT]: true,
          } satisfies BrokerPermissionResult
        }
        const questions = sanitizeQuestions(toolInput)
        // If the model sent completely malformed input (no valid questions),
        // resolve immediately instead of showing an empty dialog.
        if (questions.length === 0) {
          return {
            behavior: 'deny',
            message: JSON.stringify({
              note: 'AskUserQuestion input was malformed ?no valid questions found.',
              answers: [],
            }),
            interrupt: false,
            toolUseID: ctx.toolUseID,
            // Malformed input is still an ANSWER payload for the model (the
            // note explains why no dialog appeared), not a permission error.
            [QUESTION_RESULT]: true,
          } satisfies BrokerPermissionResult
        }
        // All permission requests wait indefinitely for user input,
        // matching Claude Code CLI behaviour. No auto-deny timer.
        return this.createPendingRequest(session, ctx, broadcastReq, broadcastRes, onPendingChanged, (pid, resolve, abortHandler) => ({
          kind: 'question' as const,
          id: pid,
          toolName: 'AskUserQuestion',
          questions,
          toolUseID: ctx.toolUseID,
          createdAt: Date.now(),
          resolve,
          signal: ctx.signal,
          abortHandler,
        }), `AskUserQuestion permission request ?${questions.length} question(s)`)
      }
      // SubmitPlan is a plan PROPOSAL: "here's the plan — should I start
      // executing?" It requires human review regardless of permission mode.
      // This check MUST come before the bypassPermissions early-return so that
      // even in bypass mode the user sees the plan card. The review is its own
      // pending kind, NOT a permission: its three outcomes (approve / revise /
      // dismiss) must never grow permission semantics such as "always allow".
      if (toolName === SUBMIT_PLAN_TOOL_NAME) {
        const automationOrigin = session.runtime.turn.automationOrigin
        if (automationOrigin !== undefined) {
          recordAutomationDenial(session, {
            kind: 'plan-review',
            toolName: SUBMIT_PLAN_TOOL_NAME,
            detail: 'Plan review auto-denied during unattended automation turn',
          })
          return {
            behavior: 'deny',
            message: `Automation "${automationOrigin.name}" is running unattended: plan review is unavailable.`,
            interrupt: false,
            toolUseID: ctx.toolUseID,
          } satisfies PermissionResult
        }
        const plan = (toolInput as { plan?: unknown }).plan
        if (typeof plan !== 'string' || !plan.trim()) {
          return {
            behavior: 'deny',
            message: 'SubmitPlan requires a non-empty markdown plan.',
            interrupt: false,
            toolUseID: ctx.toolUseID,
          } satisfies PermissionResult
        }
        // Match the tool's contract: a "#" heading is what the plan card and
        // the executor rely on to parse the proposal. Bad input is rejected
        // here, BEFORE a pending exists, so the user never sees a card for a
        // plan the model could not have produced correctly.
        if (!/^#\s+\S/.test(plan.trim())) {
          return {
            behavior: 'deny',
            message: 'SubmitPlan requires a markdown plan starting with a "#" heading.',
            interrupt: false,
            toolUseID: ctx.toolUseID,
          } satisfies PermissionResult
        }
        return this.createPendingRequest(session, ctx, broadcastReq, broadcastRes, onPendingChanged, (pid, resolve, abortHandler) => ({
          kind: 'plan-review' as const,
          id: pid,
          toolName: SUBMIT_PLAN_TOOL_NAME,
          plan,
          toolUseID: ctx.toolUseID,
          createdAt: Date.now(),
          resolve,
          signal: ctx.signal,
          abortHandler,
        }), `plan review request — ${toolName}`)
      }
      // Native auto-memory root-scoped exemption. The memory store lives
      // OUTSIDE the session cwd, so acceptEdits' in-cwd auto-approve never
      // covers it and every "save what I learned" write would prompt (a
      // background dream run would stall on a permission decision). Auto-allow
      // ONLY targets whose REALPATH lands inside the session's resolved memory
      // roots: writes inside ownDir, reads inside ownDir, a plugin-provided
      // read-only store, or the native session-log tree (the dream's consolidation source).
      // Read-only stores NEVER get a write exemption (write-isolation invariant —
      // the write helper checks own only). Realpath, not lexical, so a symlink
      // inside a root cannot escape it. Gated off dontAsk (CI lockdown keeps its
      // restrictive posture); bypassPermissions is unaffected. Inert when
      // session.memoryRoots is undefined (claude sessions). The session-log
      // read root grants the main session no new reach — its tool-layer
      // containment already refuses that tree — it only unblocks the dream.
      //
      // The CORE's realpath-validated resolve is the write-isolation authority:
      // the exemption engages only once that seed has settled (getAutoMemoryRoots
      // non-null) AND the user has not disabled auto-memory (§5.4 — the exemption
      // is justified by the explicit opt-in switch). A rejected override never
      // settles the seed, so the broker never exempts against roots the core
      // refused — a cwd-internal junction into a read-only store passes the
      // lexical root resolve and the tool's lexical cwd check, but the core's
      // realpath guard rejects it and this gate keeps the write prompting.
      if (session.runtime.capabilities.memoryRoots && session.meta.memory?.autoMemoryEnabled !== false && mode !== 'dontAsk') {
        const validated = session.services.handle.getAutoMemoryRoots?.()
        if (validated) {
          const roots: MemoryRoots = {
            own: validated.ownDir,
            external: validated.external.map((store) => store.dir),
            sessionLogs: session.runtime.capabilities.memoryRoots.sessionLogs,
          }
          // session.cwd anchors relative path fields against the same base the
          // tool executes against (the acceptEdits convention), so the exemption
          // judges the path actually written, not one anchored at process.cwd().
          // Sensitive files under an override root still prompt.
          if (await isMemoryRootWrite(toolName, toolInput, roots, session.meta.cwd)) {
            return allowResult(toolInput)
          }
          if (await isMemoryRootRead(toolName, toolInput, roots, session.meta.cwd)) {
            return allowResult(toolInput)
          }
        }
      }
      // `default` (Always ask): read-only tools auto-approve, matching DSH's
      // read semantics — the native Read/Grep/Glob/LS tools enforce their own
      // session-root path fence, and external MCP tools are not included (a
      // server-declared readOnlyHint is not trusted evidence). Writes, shell
      // commands, network tools and unknown tools still prompt below.
      if (mode === 'default' && isReadOnlyAutoApprovedTool(toolName)) {
        return allowResult(toolInput)
      }
      // ── Ask-aware sandbox + one-shot escalation ──────────────────────
      // Control fields are engine-only for escalation-capable tools; for any
      // other tool, same-named inputs are ordinary tool input and pass through.
      // Invalid pairing/enum/blank justification is a model-correctable deny
      // (no pending, no execution).
      let escalationRequest: SandboxEscalationRequest | undefined
      let escalationFieldsPresent = false
      if (escalationCapable) {
        const escalationParse = parseSandboxEscalationInput(toolInput)
        if (!escalationParse.ok) return denyResult(escalationParse.message)
        escalationRequest = escalationParse.request
        escalationFieldsPresent = hasSandboxEscalationFields(toolInput)
      }
      const sandboxFacts = ctx.sandboxFacts
      if (mode !== 'default') {
        // Escalation is an Always-ask-only affordance; reject it before the
        // acceptEdits / bypass / dontAsk / auto branches.
        if (escalationCapable && escalationFieldsPresent) {
          return denyResult(
            'sandbox_permissions is only available in Always ask mode while the workspace sandbox is active. Remove it for this call.',
          )
        }
      } else if (sandboxFacts?.mode === 'workspace-write') {
        const boundary = sandboxFacts.boundary
        if (boundary === 'process') {
          // Backend unavailable: fail closed, no prompt, no escalation.
          if (!sandboxFacts.backendAvailable) {
            return denyResult(sandboxUnavailableMessage(sandboxFacts.unavailableReason))
          }
          if (escalationRequest) {
            return requestPending({ sandboxEscalation: escalationRequest, suppressAlwaysAllowRule: true })
          }
          // Confined shell call: auto-allow without prompting; never expose
          // control fields to the tool.
          return allowResult(toolInput)
        }
        if (boundary === 'write-fence') {
          const pathField = EDIT_TOOL_PATH_FIELD[toolName]
          const target = pathField ? toolInput[pathField] : undefined
          if (!pathField || typeof target !== 'string' || target === '') {
            if (escalationFieldsPresent) {
              return denyResult(pathField
                ? `invalid escalation: ${toolName} requires a string ${pathField}.`
                : `sandbox_permissions is not available for ${toolName}.`)
            }
            // Missing target: normal pending prompt.
          } else {
            const lexicalInside = isInScopePath(target, sandboxFacts.cwd, sandboxFacts.writableRoots)
            let resolvedTarget: string | undefined
            if (lexicalInside) {
              // Resolve the real target BEFORE any auto-allow: a symlink/junction
              // inside the fence can escape it or alias a sensitive path.
              try {
                resolvedTarget = await resolveWritableTarget(sandboxFacts.cwd, target, sandboxFacts.writableRoots ?? [])
              } catch {
                resolvedTarget = undefined
              }
            }
            if (resolvedTarget !== undefined) {
              // The canonical real target decides sensitivity, so a
              // non-sensitive lexical alias to a sensitive path still prompts.
              const canonicalCwd = await canonicalSensitivityRoot(sandboxFacts.cwd)
              const canonicalRoots = await Promise.all(
                (sandboxFacts.writableRoots ?? []).map(canonicalSensitivityRoot),
              )
              if (!isSensitiveAutoEditPath(resolvedTarget, canonicalCwd, canonicalRoots)) {
                // Inside roots, non-sensitive, realpath-contained: auto-allow;
                // escalation fields are unnecessary and stripped.
                return allowResult(toolInput)
              }
              // Sensitive path inside the fence: normal pending prompt, never
              // an escalation pending; fields are ignored and stripped on allow.
            } else {
              if (!escalationRequest) {
                return denyResult(`${sandboxDenialMarker('workspace-write')}\n${sandboxEscalationHint('operation')}`)
              }
              return requestPending({ sandboxEscalation: escalationRequest, suppressAlwaysAllowRule: true })
            }
          }
        } else {
          // boundary === 'none': not sandbox-protected; escalation unavailable.
          // Fall through to the normal pending prompt.
        }
      } else {
        // mode === 'default' but the sandbox is not workspace-write (facts
        // absent or mode off): escalation is unavailable; normal prompting.
        if (escalationCapable && escalationFieldsPresent) {
          return denyResult('sandbox_permissions is only available while the process sandbox mode is workspace-write.')
        }
      }
      // `acceptEdits` auto-approves pure file-editing tools so the user isn't
      // prompted for every Edit/Write. Non-edit tools (Bash, etc.) fall through
      // to the pending-request path below and still prompt. Implemented here
      // (not via the SDK's permissionMode flag) for the same reason as
      // bypassPermissions: with a canUseTool callback present the SDK routes
      // EVERY tool through us, so its built-in acceptEdits auto-allow never
      // fires. Placed AFTER the SubmitPlan check so plan review is never
      // skipped.
      if (mode === 'acceptEdits') {
        // File-editing tools: auto-approve ONLY when the target path is inside
        // a working directory — cwd or one the user added via
        // additionalDirectories (official semantics — edits outside every root
        // still prompt). isInScopeEditTool is the single source of truth for
        // "which tools are editing tools" (it returns false for any non-edit
        // tool), so no separate name-set guard is needed. Fail-closed.
        const extraRoots = session.meta.additionalDirectories
        const isInScopeEdit = isInScopeEditTool(toolName, toolInput, session.meta.cwd, extraRoots)
        // Bash: auto-approve ONLY the whitelisted filesystem commands operating
        // on in-scope paths (mkdir/touch/rm/rmdir/mv/cp). The check is strictly
        // fail-closed — anything unprovable (shell metacharacters, paths
        // outside cwd, traversal, unknown commands, sed) falls through to a
        // prompt. Mirrors official Claude Code acceptEdits semantics.
        const command = (toolInput as { command?: unknown })?.command
        const commandText = typeof command === 'string' ? command : undefined
        const isSafeBash =
          toolName === 'Bash' &&
          isAutoApprovableEditBash(commandText, session.meta.cwd, extraRoots)
        const isSafePowerShell =
          toolName === 'PowerShell' &&
          isAutoApprovableEditPowerShell(commandText, session.meta.cwd, extraRoots)
        if (isInScopeEdit || isSafeBash || isSafePowerShell) {
          return allowResult(toolInput)
        }
        // Read-only first-party tools (registry-declared) auto-approve too —
        // same exemption the built-in Read/Grep/Glob tools get elsewhere.
        if (firstPartyReadOnlyTools().has(toolName)) {
          return allowResult(toolInput)
        }
        // Non-edit, non-safe-Bash tools fall through to the prompt below.
      }
      // `bypassPermissions` is implemented here rather than via the SDK's
      // own permissionMode flag. That flag is set at spawn time and the
      // SDK then refuses to transition into it mid-session, which makes
      // the UI toggle unreliable. By routing every tool call through our
      // own callback we can flip the behaviour on the fly — session state
      // (`permissionMode`) is the single source of truth, no CLI-side
      // --dangerously-skip-permissions plumbing required.
      if (mode === 'bypassPermissions') {
        // Explicit "Allow everything". The UI promises unrestricted internet
        // access and edits anywhere on this computer, so the host adds no
        // second-guessing: no sensitive-path exceptions, no `.git` / `.claude`
        // / shell-rc fallback to a prompt. SubmitPlan review and
        // AskUserQuestion are handled above and are NOT permissions — bypass
        // must never swallow those interactions.
        return allowResult(toolInput)
      }
      // `dontAsk` is the CI lockdown mode: auto-DENY everything that would
      // otherwise prompt, allowing ONLY read-only built-in tools and read-only
      // Bash commands (this app has no permissions.allow rule system, so those
      // are the sole auto-approve paths). Mirrors official Claude Code
      // semantics. Placed AFTER SubmitPlan/AskUserQuestion so interactive
      // and plan-review flows are never silently denied.
      if (mode === 'dontAsk') {
        const isReadOnlyTool = isReadOnlyAutoApprovedTool(toolName)
        const isReadOnlyBashCmd =
          toolName === 'Bash' &&
          isReadOnlyBash((toolInput as { command?: unknown })?.command)
        if (isReadOnlyTool || isReadOnlyBashCmd) {
          return allowResult(toolInput)
        }
        // Everything else: auto-deny WITHOUT a prompt. interrupt:false so the
        // model sees the denial and can re-plan rather than aborting the turn.
        return {
          behavior: 'deny',
          message:
            'dontAsk mode: auto-denied. Only read-only tools and read-only ' +
            'Bash commands run in this mode; switch modes to make changes.',
          interrupt: false,
          toolUseID: ctx.toolUseID,
        } satisfies PermissionResult
      }
      // `auto` mode: AI classifier decides whether the tool call is safe.
      // Pipeline: safe-tool allowlist → acceptEdits fast path → denial
      // circuit-breaker → AI classifier → fall back to human prompt.
      // Placed AFTER SubmitPlan/AskUserQuestion so interactive and
      // plan-review flows are never silently handled by the classifier.
      if (mode === 'auto') {
        const tracker = this.getDenialTracker(session.meta.id)

        // 1. Safe tools — always allow, no classifier needed.
        if (SAFE_AUTO_TOOLS.has(toolName) || firstPartyReadOnlyTools().has(toolName)) {
          tracker.recordAllow()
          return allowResult(toolInput)
        }

        // 2. acceptEdits fast path — mirrors SDK behaviour: file edits inside
        //    an allowed working directory (cwd or an additional one) and safe
        //    Bash/PowerShell commands auto-approve without calling the
        //    classifier.  Avoids an API round-trip for every routine
        //    Edit/Write, which was the main source of "auto mode still shows
        //    dialogs" complaints.
        const extraRoots = session.meta.additionalDirectories
        const isInScopeEdit = isInScopeEditTool(toolName, toolInput, session.meta.cwd, extraRoots)
        const command = (toolInput as { command?: unknown })?.command
        const commandText = typeof command === 'string' ? command : undefined
        const isSafeBash = toolName === 'Bash' && isAutoApprovableEditBash(commandText, session.meta.cwd, extraRoots)
        const isSafePowerShell = toolName === 'PowerShell' && isAutoApprovableEditPowerShell(commandText, session.meta.cwd, extraRoots)
        if (isInScopeEdit || isSafeBash || isSafePowerShell) {
          tracker.recordAllow()
          return allowResult(toolInput)
        }

        // 3. Denial circuit-breaker — after 3 consecutive or 20 total
        //    classifier denials, stop calling the classifier and fall
        //    through to the human prompt for the rest of the session.
        if (!tracker.shouldUseClassifier) {
          log.warn(`auto denial limit reached for session ${session.meta.id}, falling back to prompt`)
          // fall through
        } else if (this.classifierLimiter.tryAcquire()) {
          // 4. AI classifier — the final decision layer.
          try {
            const cleaned = sanitizeToolInput(toolName, toolInput)
            const result = await classifyToolAction({
              toolName,
              toolInput: cleaned,
              messages: getMessagesForClassifier(session, 5),
              cwd: session.meta.cwd ?? '',
              signal: ctx.signal,
              target: this.auxTargetFor(session.meta.id),
              onUsage: (usage, model) => this.recordAuxUsage?.(session.meta.id, usage, model),
            })
            if (result.allow) {
              tracker.recordAllow()
              return allowResult(toolInput)
            }
            tracker.recordDenial()
            log.info(`auto classifier blocked ${toolName}: ${result.reason}`)
          } catch (err: unknown) {
            // Errors don't count as denials — the classifier didn't
            // actively block; something went wrong.
            log.warn(`auto classifier error for ${toolName}: ${err}`)
          } finally {
            this.classifierLimiter.release()
          }
        } else {
          log.warn(`auto classifier concurrency limit reached for ${toolName}`)
        }
        // Fall through to the pending-request path below — the user sees
        // the normal permission dialog and can approve or deny.
      }
      return requestPending()
    }

    return canUseTool
  }

  // ─── Public query methods ─────────────────────────────────────────

  /** Detach the abort listener and clear the auto-deny timer for a pending
   *  request so the closure doesn't keep the session alive. */
  private cleanupPending(p: PendingPermission): void {
    try {
      p.signal.removeEventListener('abort', p.abortHandler)
    } catch {
      /* ignore */
    }
  }

  /** List pending tool-permission/question requests. */
  listPending(session: Session): PermissionRequestSnapshot[] {
    return Array.from(this.pendingOf(session).values()).map(toSnapshot)
  }

  /**
   * Resolve a pending tool-permission request.
   *
   * For "allow": `persistForSession=true` promotes the SDK-provided
   * suggestions to the current session scope, so the same tool+args won't
   * prompt again within this Query.
   *
   * For "deny": `interrupt` defaults to false (the model sees the deny result
   * and re-plans). A caller can pass `interrupt: true` to abort the whole turn
   * instead. Plan reviews never ride this path — they use `resolvePlanReview`.
   */
  decide(
    session: Session,
    pid: string,
    decision:
      | { behavior: 'allow'; persistForSession?: boolean }
      | { behavior: 'deny'; message?: string; interrupt?: boolean },
  ): void {
    const p = this.pendingOf(session).get(pid)
    if (!p) throw new HttpError(404, `pending permission ${pid} not found`)
    if (p.kind === 'plan-review') {
      throw new HttpError(400, `pending ${pid} is a plan review, use /plan-reviews instead`)
    }
    log.info(`[session ${session.meta.id}] decide ${pid} -> ${decision.behavior} (${p.toolName})`)
    if (p.kind === 'question') {
      throw new HttpError(
        400,
        `pending ${pid} is an interactive question, use /answer-question instead`,
      )
    }
    this.cleanupPending(p)
    this.pendingOf(session).delete(pid)

    if (decision.behavior === 'allow') {
      // The SDK's runtime Zod schema is stricter than the TypeScript type:
      // `updatedInput` is required (not optional) and `undefined` fields on
      // the object also trip it. We build the payload incrementally and
      // echo the tool's original input, stripping the transient escalation
      // control fields for escalation-capable tools — tools never see them.
      const escalation = p.sandboxEscalation
      // A one-shot escalation is never persisted as a session rule, even when
      // the caller asked for persistence.
      const persistRequested = decision.persistForSession === true && escalation === undefined
      const updatedPermissions = persistRequested ? promoteToSession(p.suggestions) : undefined
      const result: BrokerPermissionResult = {
        behavior: 'allow',
        updatedInput: p.sandboxControlFields === true ? withoutSandboxEscalationFields(p.input) : p.input,
        toolUseID: p.toolUseID,
      }
      if (updatedPermissions && updatedPermissions.length > 0) {
        result.updatedPermissions = updatedPermissions
      }
      if (escalation) {
        result.sandboxEscalation = { mode: escalation.requestedMode }
      }
      p.resolve(result)
      this.broadcastPermissionResolved(session, pid, {
        behavior: 'allow',
        persisted: persistRequested,
      })
    } else {
      const message = decision.message?.trim() || 'User denied the tool request.'
      p.resolve({
        behavior: 'deny',
        message,
        interrupt: decision.interrupt ?? false,
        toolUseID: p.toolUseID,
      })
      this.broadcastPermissionResolved(session, pid, {
        behavior: 'deny',
        persisted: false,
        message,
      })
    }
  }

  /** Settle a `plan-review` pending. Three outcomes, no permission semantics:
   *  - approve: allow the SubmitPlan call (the tool then reports the
   *    approved marker).
   *  - revise: deny with the user's feedback as the tool result and DO NOT
   *    interrupt — the model reads the feedback and revises in the same turn.
   *  - dismiss: deny and interrupt the turn, handing the composer back to the
   *    user for a direct reply.
   */
  resolvePlanReview(
    session: Session,
    pid: string,
    decision: { action: 'approve' | 'revise' | 'dismiss'; feedback?: string },
  ): void {
    const p = this.pendingOf(session).get(pid)
    if (!p) throw new HttpError(404, `pending plan review ${pid} not found`)
    if (p.kind !== 'plan-review') {
      throw new HttpError(400, `pending ${pid} is not a plan review`)
    }
    log.info(`[session ${session.meta.id}] plan review ${pid} -> ${decision.action}`)
    this.cleanupPending(p)
    this.pendingOf(session).delete(pid)

    if (decision.action === 'approve') {
      p.resolve({
        behavior: 'allow',
        updatedInput: { plan: p.plan },
        toolUseID: p.toolUseID,
      })
      this.broadcastPermissionResolved(session, pid, {
        behavior: 'allow',
        persisted: false,
        planReview: 'approve',
      })
      return
    }

    const feedback = decision.feedback?.trim()
    const message = decision.action === 'revise'
      ? `Plan revision requested: ${feedback || 'revise the plan and present it again.'}`
      : 'Plan review dismissed by user — they will reply directly.'
    p.resolve({
      behavior: 'deny',
      message,
      interrupt: decision.action === 'dismiss',
      toolUseID: p.toolUseID,
    })
    this.broadcastPermissionResolved(session, pid, {
      behavior: 'deny',
      persisted: false,
      message,
      planReview: decision.action,
    })
  }

  /** Resolve a pending AskUserQuestion with user-selected answers.
   *
   * The SDK's built-in AskUserQuestion handler is bypassed via canUseTool
   * deny+message: the `message` ends up in the tool_result block the model
   * sees, so it reads the user's answer as if the tool had produced it.
   *
   * `answers[i]` aligns with the `questions[i]` of the pending request.
   * Each entry is a chosen label (single-select), array of labels
   * (multi-select), or null (skipped).
   */
  answerQuestion(session: Session, pid: string, answers: QuestionAnswer[]): void {
    const p = this.pendingOf(session).get(pid)
    if (!p) throw new HttpError(404, `pending ${pid} not found`)
    if (p.kind !== 'question') {
      throw new HttpError(400, `pending ${pid} is not an interactive question`)
    }
    this.cleanupPending(p)
    this.pendingOf(session).delete(pid)

    if (isPluginApprovalPending(p)) {
      const outcome = approvalResult(p.approval, answers)
      p.resolveApproval(outcome)
      this.broadcastPermissionResolved(session, pid, approvalDecisionSummary(outcome))
      return
    }

    const message = formatQuestionAnswers(p.questions, answers)
    const result: BrokerPermissionResult = {
      behavior: 'deny',
      message,
      interrupt: false,
      toolUseID: p.toolUseID,
      // The denial IS the answer — only this path marks it as a question result.
      [QUESTION_RESULT]: true,
    }
    p.resolve(result)
    this.broadcastPermissionResolved(session, pid, {
      behavior: 'deny',
      persisted: false,
      message,
    })
  }

  /** Resolve an AskUserQuestion with free-form context instead of selections. */
  clarifyQuestion(session: Session, pid: string, feedback: string): void {
    const normalized = feedback.trim()
    if (!normalized) throw new HttpError(400, 'feedback must not be empty')
    if (normalized.length > 4000) throw new HttpError(400, 'feedback is too long')
    const p = this.pendingOf(session).get(pid)
    if (!p) throw new HttpError(404, `pending ${pid} not found`)
    if (p.kind !== 'question') {
      throw new HttpError(400, `pending ${pid} is not an interactive question`)
    }
    this.cleanupPending(p)
    this.pendingOf(session).delete(pid)
    if (isPluginApprovalPending(p)) {
      // Free text never grants an approval; treat it as a cancelled request.
      const outcome = { outcome: 'cancelled' as const }
      p.resolveApproval(outcome)
      this.broadcastPermissionResolved(session, pid, approvalDecisionSummary(outcome))
      return
    }
    const message = formatQuestionClarification(p.questions, normalized)
    const result: BrokerPermissionResult = {
      behavior: 'deny',
      message,
      interrupt: false,
      toolUseID: p.toolUseID,
      // Clarification is deliberately plain text, so the marker — never the
      // message shape — is what tells the loop this is an answer.
      [QUESTION_RESULT]: true,
    }
    p.resolve(result)
    this.broadcastPermissionResolved(session, pid, {
      behavior: 'deny', persisted: false, message, questionResolution: 'clarified',
    })
  }

  /** Deny all still-pending tool-permission requests so no SDK awaiter
   *  stays hanging forever. Called from unload(), handleProcessExit(),
   *  and pumpSession() finally block. */
  denyAll(session: Session): void {
    for (const [pid, p] of this.pendingOf(session)) {
      this.cleanupPending(p)
      try {
        if (isPluginApprovalPending(p)) {
          p.resolveApproval({ outcome: 'cancelled' })
        } else {
          p.resolve({ behavior: 'deny', message: 'session closed', interrupt: false, toolUseID: p.toolUseID })
        }
        this.broadcastPermissionResolved(session, pid, {
          behavior: 'deny',
          persisted: false,
          message: 'session closed',
        })
      } catch (err) {
        log.error(`[session ${session.meta.id}] failed to deny permission ${pid}:`, err)
      }
    }
    this.pendingOf(session).clear()
  }

  // ─── Subscription ─────────────────────────────────────────────────

  /** Subscription for permission-channel events. */
  subscribePermissions(session: Session): {
    iterable: AsyncIterable<PermissionEvent>
    snapshot: PermissionRequestSnapshot[]
    unsubscribe: () => void
  } {
    const subId = randomUUID()
    const sub = createAsyncSubscription<PermissionEvent>(() => {
      session.runtime.channels.permissionSubscribers.delete(subId)
    })
    const permSub: PermissionSubscriber = { id: subId, push: sub.push, end: sub.end }
    session.runtime.channels.permissionSubscribers.set(subId, permSub)

    return {
      iterable: sub.iterable,
      snapshot: Array.from(this.pendingOf(session).values()).map(toSnapshot),
      unsubscribe: () => {
        sub.end()
        session.runtime.channels.permissionSubscribers.delete(subId)
      },
    }
  }

  // ─── Per-session broadcast ────────────────────────────────────────

  /** Fan-out permission request to per-session subscribers.
   *  Accepts an optional pre-computed snapshot to avoid redundant toSnapshot calls. */
  broadcastPermissionRequest(session: Session, p: PendingPermission, precomputed?: PermissionRequestSnapshot): void {
    const snapshot = precomputed ?? toSnapshot(p)
    for (const sub of session.runtime.channels.permissionSubscribers.values()) {
      sub.push({ kind: 'request', payload: snapshot })
    }
  }

  /** Fan-out permission resolved to per-session subscribers. */
  broadcastPermissionResolved(
    session: Session,
    pid: string,
    decision: PermissionDecisionSummary,
  ): void {
    for (const sub of session.runtime.channels.permissionSubscribers.values()) {
      sub.push({ kind: 'resolved', pid, decision })
    }
  }
}
