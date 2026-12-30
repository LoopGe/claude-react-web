import type { QuestionSpec } from './question-spec.js'
import type { SandboxEscalationRequest } from './sandbox-escalation.js'
import type { PluginApprovalRequest } from './app-plugins/plugin-approval.js'
import type { LocalizedText } from './app-plugins/localized-text.js'

/** Normalized approval metadata carried by a plugin-originated question
 *  pending. The host renders this instead of the `questions` form. */
export type PermissionApproval = Omit<PluginApprovalRequest, 'remember'> & { remember: boolean }

/** Stable, locale-independent answer tokens submitted through the existing
 *  answer-question route for an approval pending. */
export const APPROVAL_ANSWER = {
  allowSession: 'allow-session',
  allowAlways: 'allow-always',
  deny: 'deny',
  denyAlways: 'deny-always',
} as const

export type ApprovalAnswer = (typeof APPROVAL_ANSWER)[keyof typeof APPROVAL_ANSWER]

/** Canonical shape for a pending permission request OR interactive question.
 *  Generic over `S` (the suggestions type) so the server can use the SDK's
 *  `PermissionUpdate[]` while the client uses `unknown[]`.
 *  Both ends re-export a concrete instantiation from here. */
export type PermissionRequestBase<S> =
  | {
      kind: 'permission'
      id: string
      toolName: string
      input: Record<string, unknown>
      title?: string
      displayName?: string
      description?: string
      suggestions?: S
      /** SDK `CanUseTool` option: the ask must not be approvable by a single
       *  stray keystroke. The dialog opens on its decline option and offers no
       *  one-key approve. */
      defaultToNo?: boolean
      /** SDK `CanUseTool` option: the ask must not offer a persistent
       *  "don't ask again" choice — the rule it would write grants more than
       *  this ask's own action. Hides the session-wide allow button. */
      suppressAlwaysAllowRule?: boolean
      /** SDK `CanUseTool` option (0.3.274): for `mcp__*` tools, the server
       *  serving the tool and where its definition came from. `source: 'sdk'`
       *  is a host-registered in-process server; every other source is a
       *  configured server whose `name` is untrusted text (escape before
       *  display). Absent for non-MCP tools. */
      mcpServer?: { name: string; source: string }
      /** One-shot sandbox escalation request awaiting approval. Present only
       *  for an Ask-mode pending that asks the user to approve running an
       *  exact operation outside the workspace sandbox; never persisted. */
      sandboxEscalation?: SandboxEscalationRequest
      toolUseID: string
      createdAt: number
    }
  | {
      kind: 'question'
      id: string
      /** `AskUserQuestion` for a model tool call; `plugin:<pluginId>` for a
       *  plugin-raised approval. */
      toolName: string
      questions: QuestionSpec[]
      /** Present on plugin-originated approvals (plugin API 2.5). The dialog
       *  renders the approval layout instead of the `questions` form. */
      approval?: PermissionApproval
      /** Plugin-originated questions have no AskUserQuestion tool call in the
       *  transcript, so there is no inline card to reopen them from. */
      origin?: 'plugin'
      toolUseID: string
      createdAt: number
    }
  /** A proposed plan awaiting review. Deliberately a THIRD kind, not a
   *  permission: the three outcomes (approve / ask for changes / dismiss) are
   *  plan-specific and must never inherit permission semantics such as
   *  "always allow". `plan` carries the full markdown the model submitted. */
  | {
      kind: 'plan-review'
      id: string
      toolName: 'SubmitPlan'
      plan: string
      toolUseID: string
      createdAt: number
    }

/** One reviewer annotation recorded with a plan-review decision. Persisted
 *  on the session meta under the reviewed SubmitPlan's tool_use id, rendered
 *  read-only on the transcript plan card, and (on approve) delivered to the
 *  model as implementation notes in the tool result. */
export interface PlanReviewAnnotation {
  /** Top-level markdown block ordinal the passage starts in (for the card's
   *  pin + highlight anchor). */
  blockIndex: number
  quote: string
  comment: string
}

/** Bounds for persisted plan-review annotations (untrusted input). */
export const PLAN_REVIEW_ANNOTATIONS_MAX = 20
export const PLAN_REVIEW_ANNOTATION_QUOTE_MAX = 2000
export const PLAN_REVIEW_ANNOTATION_COMMENT_MAX = 4000
/** Maximum reviewed plans kept per session (oldest dropped on write). */
export const PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX = 64

/** A model-facing reviewer note (quote + comment) extracted from annotations. */
export interface PlanReviewNote {
  quote: string
  comment: string
}

/** Narrow one untrusted annotation entry into a trimmed note, or undefined. */
function normalizeNote(raw: unknown): PlanReviewNote | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const quote = typeof r.quote === 'string' ? r.quote.trim() : ''
  const comment = typeof r.comment === 'string' ? r.comment.trim() : ''
  if (quote === '' || comment === '') return undefined
  return {
    quote: quote.slice(0, PLAN_REVIEW_ANNOTATION_QUOTE_MAX),
    comment: comment.slice(0, PLAN_REVIEW_ANNOTATION_COMMENT_MAX),
  }
}

/** Narrow untrusted JSON into the bounded quote+comment notes handed to the
 *  model on approve (`[]` when nothing usable). */
export function planReviewNotes(raw: unknown): PlanReviewNote[] {
  if (!Array.isArray(raw)) return []
  const out: PlanReviewNote[] = []
  for (const item of raw) {
    if (out.length >= PLAN_REVIEW_ANNOTATIONS_MAX) break
    const note = normalizeNote(item)
    if (note) out.push(note)
  }
  return out
}

/** Narrow untrusted JSON into a bounded annotation list, or undefined when
 *  nothing usable remains. Shared by the plan-review route and the
 *  session-meta parser. Entries without a valid blockIndex drop (a record
 *  that cannot anchor to the plan would be unshowable). */
export function coercePlanReviewAnnotations(raw: unknown): PlanReviewAnnotation[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: PlanReviewAnnotation[] = []
  for (const item of raw) {
    if (out.length >= PLAN_REVIEW_ANNOTATIONS_MAX) break
    const note = normalizeNote(item)
    if (note === undefined) continue
    const blockIndex = (item as Record<string, unknown>).blockIndex
    if (typeof blockIndex !== 'number' || !Number.isInteger(blockIndex) || blockIndex < 0) continue
    out.push({ blockIndex, ...note })
  }
  return out.length > 0 ? out : undefined
}

/** Narrow the persisted per-session map (tool_use id → annotations). Invalid
 *  entries drop; the last `PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX` records in
 *  key order (writes append, so the newest) survive. */
export function coercePlanAnnotationsMap(
  raw: unknown,
): Record<string, PlanReviewAnnotation[]> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const entries = Object.entries(raw as Record<string, unknown>)
  const kept = entries.slice(-PLAN_REVIEW_ANNOTATIONS_PER_SESSION_MAX)
  const out: Record<string, PlanReviewAnnotation[]> = {}
  for (const [toolUseId, value] of kept) {
    if (!toolUseId) continue
    const annotations = coercePlanReviewAnnotations(value)
    if (annotations) out[toolUseId] = annotations
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Longest `feedback` string the plan-review route accepts. Inline plan
 *  annotations compose into one structured string, so the cap covers the worst
 *  case of 20 annotations (4k comment + 600-char quote each, ~93k) plus the
 *  free-form overall feedback (the pre-annotation box capped at 4000). */
export const PLAN_REVIEW_FEEDBACK_MAX_CHARS = 120000

/** True when a permission ask may offer a session-wide "always allow": it
 *  carries a non-empty suggestion list and the SDK did not suppress the rule
 *  (a suppressed rule would grant more than this ask's own action). Shared
 *  by PermissionDialog and the Team approvals card so the offer cannot drift. */
export function hasAlwaysAllowSuggestion<S>(request: PermissionRequestBase<S>): boolean {
  return (
    request.kind === 'permission' &&
    Array.isArray(request.suggestions) &&
    request.suggestions.length > 0 &&
    request.suppressAlwaysAllowRule !== true
  )
}

/** Human-facing short label for a pending approval / question / plan review.
 *  Shared by the server's lead notice and the client's approvals card so the
 *  two never drift; `localizeText` resolves plugin-localized approval titles. */
export function permissionRequestLabel<S>(
  request: PermissionRequestBase<S>,
  localizeText: (value: LocalizedText | undefined) => string | undefined,
): string {
  switch (request.kind) {
    case 'permission':
      return request.title ?? request.displayName ?? request.toolName
    case 'question': {
      const approvalTitle = localizeText(request.approval?.title)
      if (approvalTitle !== undefined && approvalTitle.trim() !== '') return approvalTitle
      return request.questions[0]?.header ?? request.questions[0]?.question ?? request.toolName
    }
    case 'plan-review': {
      const first = request.plan.split('\n').find((line) => line.trim() !== '')
      return first?.replace(/^#+\s*/, '').trim() || request.toolName
    }
  }
}
