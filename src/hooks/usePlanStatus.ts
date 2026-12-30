// Context and hook for the plan-mode status lookup.
//
// MessageList computes a Map<tool_use_id, 'approved'|'rejected'|'pending'>
// once per render via computePlanStatus and provides it through this
// context so deeply nested ToolUseBlocks (rendered inside per-message
// memoised MessageView trees) can read their own status without
// prop-drilling.
//
// The provider is exported as a renderless React component constructed
// via createElement to keep this file in the hooks/ directory (which
// the project's eslint react-refresh rule treats as non-component).

import { createContext, createElement, useContext, useMemo, type ReactNode } from 'react'
import type { PlanStatusMap } from '../utils/plan-status'
import type { ToolResultEntry, ToolStatus } from '../session-store/types'
import type { PlanReviewAnnotation } from '../../shared/permission-request'

const Ctx = createContext<PlanStatusMap>(new Map())
const ContentCtx = createContext<ReadonlyMap<string, string>>(new Map())
const ToolStatusCtx = createContext<ReadonlyMap<string, ToolStatus>>(new Map())
const ToolResultCtx = createContext<ReadonlyMap<string, ToolResultEntry>>(new Map())
type PlanAnnotationsMap = Readonly<Record<string, readonly PlanReviewAnnotation[]>>
const EMPTY_PLAN_ANNOTATIONS: PlanAnnotationsMap = {}
const PlanAnnotationsCtx = createContext<PlanAnnotationsMap>(EMPTY_PLAN_ANNOTATIONS)

export function PlanStatusProvider({
  value,
  children,
}: {
  value: PlanStatusMap
  children: ReactNode
}) {
  return createElement(Ctx.Provider, { value }, children)
}

/** Reviewer annotations recorded per reviewed SubmitPlan tool_use id (from the
 *  session meta's `planAnnotations` map, provided by Chat). */
export function PlanAnnotationsProvider({
  value,
  children,
}: {
  value: PlanAnnotationsMap | undefined
  children: ReactNode
}) {
  // Every WS session-update rebuilds SessionInfo (and thus this map) from
  // fresh JSON; keep the context value referentially stable by content so
  // transcript plan cards do not re-render / re-measure on unrelated updates.
  const signature = value === undefined ? '' : JSON.stringify(value)
  const stable = useMemo(
    () => (value === undefined ? EMPTY_PLAN_ANNOTATIONS : value),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `signature` captures value's content
    [signature],
  )
  return createElement(PlanAnnotationsCtx.Provider, { value: stable }, children)
}

export function usePlanAnnotations(toolUseId: string | undefined): readonly PlanReviewAnnotation[] | undefined {
  const map = useContext(PlanAnnotationsCtx)
  if (!toolUseId) return undefined
  return map[toolUseId]
}

export function PlanContentProvider({
  value,
  children,
}: {
  value: ReadonlyMap<string, string>
  children: ReactNode
}) {
  return createElement(ContentCtx.Provider, { value }, children)
}

/** Provides the generic-tool status map (running / success / error)
 *  keyed by tool_use_id. Mirrors PlanStatusProvider — separate context
 *  because the lifecycle is genuinely different (a tool succeeds or
 *  fails, a plan is approved or rejected). */
export function ToolStatusProvider({
  value,
  children,
}: {
  value: ReadonlyMap<string, ToolStatus>
  children: ReactNode
}) {
  return createElement(ToolStatusCtx.Provider, { value }, children)
}

/** Provides captured tool_result payloads keyed by tool_use_id. Mirrors
 *  ToolStatusProvider — each generic ToolCard reads its own result by id
 *  and renders it inline at the bottom of the card. */
export function ToolResultProvider({
  value,
  children,
}: {
  value: ReadonlyMap<string, ToolResultEntry>
  children: ReactNode
}) {
  return createElement(ToolResultCtx.Provider, { value }, children)
}

export function usePlanStatus(toolUseId: string | undefined): 'approved' | 'revising' | 'dismissed' | 'pending' {
  const map = useContext(Ctx)
  if (!toolUseId) return 'pending'
  return map.get(toolUseId) ?? 'pending'
}

/** Look up plan body text extracted from ExitPlanMode tool_result output.
 *  Returns `undefined` when the tool_result hasn't arrived yet (plan not
 *  yet available — the CLI reads it from disk only during execution). */
export function usePlanContent(toolUseId: string | undefined): string | undefined {
  const map = useContext(ContentCtx)
  if (!toolUseId) return undefined
  return map.get(toolUseId)
}

/** Read a tool's lifecycle status by id. Returns 'running' as the
 *  default when the id isn't yet in the map — this is the correct
 *  initial state for any tool that's been emitted but hasn't received a
 *  tool_result. Pass `undefined` for the id (e.g. before the block has
 *  one) and you get 'running' back, which is also the right "initial,
 *  unknown" rendering. */
export function useToolStatus(toolUseId: string | undefined): ToolStatus {
  const map = useContext(ToolStatusCtx)
  if (!toolUseId) return 'running'
  return map.get(toolUseId) ?? 'running'
}

/** Resolve a tool's effective lifecycle status: an explicit status prop
 *  wins, then the context map (via useToolStatus, including its 'running'
 *  default). Used by ToolCard to compute the status it renders in the badge
 *  and gates its background-button on, so the action and the badge can never
 *  disagree on the rule. (ToolStatusBadge itself no longer resolves — it
 *  receives the already-resolved value.) */
export function useResolvedToolStatus(
  toolUseId: string | undefined,
  explicitStatus: ToolStatus | undefined,
): ToolStatus {
  const ctxStatus = useToolStatus(toolUseId)
  return explicitStatus ?? ctxStatus
}

/** Look up a tool's captured result by id. Returns `undefined` when the
 *  tool_result hasn't landed yet (the card then shows only its input +
 *  the running badge) or when the id belongs to a tool that owns its own
 *  result rendering (Plan/Question/Subagent — never stored here). */
export function useToolResult(toolUseId: string | undefined): ToolResultEntry | undefined {
  const map = useContext(ToolResultCtx)
  if (!toolUseId) return undefined
  return map.get(toolUseId)
}

/** Read the full tool-status map from context. Used by ToolGroupCard to
 *  compute summary state for an entire folded group in one pass. */
export function useToolStatuses(): ReadonlyMap<string, ToolStatus> {
  return useContext(ToolStatusCtx)
}

/** Read the whole tool_result map. Used by MessageView's user branch to
 *  decide, per tool_result block, whether it's already been merged into a
 *  card (so the standalone bubble can be suppressed) or is an orphan that
 *  still needs its own bubble. */
export function useToolResults(): ReadonlyMap<string, ToolResultEntry> {
  return useContext(ToolResultCtx)
}
