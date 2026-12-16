// Structured rendering for tool_use blocks.
//
// Dispatches by tool name to provide rich views for Edit/Write/Bash/Read
// /etc., falling back to raw JSON for unknown tools.  Nearly every concrete
// view is wrapped in <ToolCard> (see ToolCard.tsx) so they share the same
// chrome — icon, title, chip row, status badge, copy button — and the UI
// stays consistent across the dispatch table.  The exception is Write,
// which paints its own innards as the compact file card (EditWriteViews
// .tsx): no header/body/diff, the card itself opens the file preview —
// but its root still carries the .tool-card class, so the family's width,
// rhythm, clip and grouped-lift rules apply, and it keeps the shared
// ToolStatusBadge + ToolResultSection so tool status and results stay
// visible.
//
// Three tools have their *own* card wrappers because they carry their own
// lifecycle that doesn't map onto the generic running/success/error model
// (PlanCard's pending/approved/rejected, QuestionCard's pending/answered
// /skipped, SubagentCard's child-conversation drill-in):
//
//   - SubmitPlan (legacy ExitPlanMode) → PlanCard (plan proposal, review lifecycle)
//   - AskUserQuestion              → QuestionCard
//   - Agent / Task / Explore       → SubagentCard
//
// The retired EnterPlanMode is NOT a bespoke-card tool — it is the
// plan-mode ENTRY signal (empty input, nothing to review) and renders as a
// lightweight inline marker (EnterPlanModeMarker), distinct from SubmitPlan.
//
// Everything else routes through TOOL_VIEWS below.
//
// `toolUseId` is threaded through to every view so ToolCard can flip the
// status badge from running → success/error when the matching tool_result
// lands. Without it, the badge would be permanently stuck on "running".
//
// The concrete per-tool views live under ./tool-views/ — one file per view,
// except EditToolView/WriteToolView/NotebookEditToolView (EditWriteViews.tsx,
// grouped because they share the diff-rendering engine in diff-shared.tsx).
// New tools: add the view under ./tool-views/, then add an entry to
// TOOL_VIEWS below.

import { memo, useContext, useState, type ComponentType, type ReactNode } from 'react'
import { useT } from '../i18n/useT'
import { SubagentCard } from './SubagentCard'
import { WorkflowCard } from './WorkflowCard'
import { FindingsCard } from './FindingsCard'
import { ToolCard, ToolTile } from './ToolCard'
import { IconShield } from './icons/ToolIcons'
import { formatJson } from '../utils/format'
import { SUBAGENT_TOOL_NAMES, PLAN_PROPOSAL_TOOL_NAMES, LEGACY_ENTER_PLAN_TOOL_NAMES, ENTER_WORKTREE_TOOL_NAME, EXIT_WORKTREE_TOOL_NAME, WORKFLOW_TOOL_NAME, REPORT_FINDINGS_TOOL_NAME } from '../constants/toolNames'
import { QUESTION_TOOL_NAME } from '../utils/question-answers'
import { truncate } from '../utils/text'
import { extractToolUseId } from '../session-store/normalize'
import { McpAppFrame } from './McpAppFrame'
import { McpAppsContext, useMcpAppTool } from '../hooks/useMcpApps'
import type { Block } from '../types'

import type { ToolViewProps } from './tool-views/shared'
import { EnterPlanModeMarker, WorktreeMarker } from './tool-views/markers'
import { PlanCard } from './tool-views/PlanCard'
import { QuestionCard } from './tool-views/QuestionCard'
import { EditToolView, WriteToolView, NotebookEditToolView } from './tool-views/EditWriteViews'
import { BashToolView } from './tool-views/BashToolView'
import { ReadToolView } from './tool-views/ReadToolView'
import { GrepToolView } from './tool-views/GrepToolView'
import { GlobToolView } from './tool-views/GlobToolView'
import { WebFetchToolView } from './tool-views/WebFetchToolView'
import { WebSearchToolView } from './tool-views/WebSearchToolView'
import { SkillToolView } from './tool-views/SkillToolView'
import { SendMessageToolView } from './tool-views/SendMessageToolView'
import { TaskOutputToolView } from './tool-views/TaskOutputToolView'
import { TaskMutationView } from './tool-views/TaskMutationView'
import { TodoWriteView } from './tool-views/TodoWriteView'

type ToolInputView = ComponentType<ToolViewProps>

// Dispatch table for per-tool inline views.
//
// Bash and PowerShell share BashToolView — both have the same input shape
// (command, description, run_in_background, timeout) and the same visual
// "shell command + chips + description" layout. The view branches on
// `toolName` to swap the prompt glyph ($ vs >).
const TOOL_VIEWS: Record<string, ToolInputView> = {
  Edit: EditToolView,
  MultiEdit: EditToolView,
  Write: WriteToolView,
  TodoWrite: TodoWriteView,
  Bash: BashToolView,
  PowerShell: BashToolView,
  Read: ReadToolView,
  Grep: GrepToolView,
  Glob: GlobToolView,
  WebFetch: WebFetchToolView,
  WebSearch: WebSearchToolView,
  Skill: SkillToolView,
  SendMessage: SendMessageToolView,
  TaskOutput: TaskOutputToolView,
  NotebookEdit: NotebookEditToolView,
  TaskCreate: TaskMutationView,
  TaskUpdate: TaskMutationView,
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export const ToolUseBlock = memo(function ToolUseBlock({ block, searchQuery, activeMatchIdx, diffActiveMatchIdx }: { block: Block; searchQuery?: string; activeMatchIdx?: number; diffActiveMatchIdx?: number }) {
  const t = useT('transcript')
  const name = block.name
  const input = block.input as Record<string, unknown> | undefined
  const id = extractToolUseId(block)
  // Unconditional — rules of hooks. Undefined unless the transcript provider
  // knows this exact `mcp__<server>__<tool>` name as an MCP Apps tool.
  const mcpApp = useMcpAppTool(name ?? '')

  // The retired EnterPlanMode → lightweight inline marker. It only signals
  // "the model started planning" (empty input, no plan to show) — NOT a plan
  // proposal, so it must NOT render a PlanCard. New sessions never emit it;
  // this keeps historical transcripts rendering.
  if (name != null && LEGACY_ENTER_PLAN_TOOL_NAMES.has(name)) {
    return <EnterPlanModeMarker />
  }

  // EnterWorktree / ExitWorktree → lightweight inline markers (no card, no
  // status badge). Like the retired plan marker these are transition signals,
  // not actionable tool calls with rich input to display.
  if (name === ENTER_WORKTREE_TOOL_NAME) {
    return <WorktreeMarker input={input} action="enter" />
  }
  if (name === EXIT_WORKTREE_TOOL_NAME) {
    return <WorktreeMarker input={input} action="exit" />
  }

  // SubmitPlan (and the retired ExitPlanMode alias) → bespoke PlanCard.
  if (name && PLAN_PROPOSAL_TOOL_NAMES.has(name)) {
    return <PlanCard input={input} toolUseId={id} />
  }

  // AskUserQuestion → bespoke QuestionCard (own lifecycle).
  if (name === QUESTION_TOOL_NAME) {
    return <QuestionCard input={input} toolUseId={id} />
  }

  // Agent / Task / Explore → SubagentCard (drill-in to child conversation).
  if (name && SUBAGENT_TOOL_NAMES.has(name)) {
    if (id) {
      const fallback =
        (typeof input?.description === 'string' && input.description) ||
        (typeof input?.prompt === 'string' && truncate(input.prompt as string, 80)) ||
        undefined
      return <SubagentCard toolUseId={id} fallbackLabel={fallback} />
    }
  }

  // Workflow → WorkflowCard (drill-in to the two-column phase-tree overlay).
  // Like SubagentCard it spawns nested tool_use/tool_result frames (its child
  // agents carry parent_tool_use_id = its own tool_use id), but it gets its
  // own card/overlay pair because it additionally carries a declarative phase
  // tree (input.meta.phases) that has no analogue in a plain Agent/Task/Explore
  // call. Falls through to the raw-JSON branch only when we somehow lack an id.
  if (name === WORKFLOW_TOOL_NAME && id) {
    const fallback =
      (typeof input?.description === 'string' && input.description) ||
      (typeof input?.prompt === 'string' && truncate(input.prompt as string, 80)) ||
      undefined
    return <WorkflowCard toolUseId={id} fallbackLabel={fallback} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />
  }

  // ReportFindings → bespoke FindingsCard (structured code-review report with
  // verdict chips + expandable failure scenarios). Must intercept BEFORE the
  // generic TOOL_VIEWS / raw-JSON fallback so the findings payload isn't
  // rendered as a dump of JSON. The ack tool_result is auto-suppressed via the
  // generic toolResults map (FindingsCard renders the tool_use input, not the
  // result), so no orphan bubble leaks through.
  if (name === REPORT_FINDINGS_TOOL_NAME) {
    return <FindingsCard input={input} />
  }

  const View = name ? TOOL_VIEWS[name] : undefined
  if (View) {
    return <View input={input} toolName={name} toolUseId={id} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} diffActiveMatchIdx={diffActiveMatchIdx} />
  }
  // Unknown tool — fall back to raw JSON inside a generic ToolCard so the
  // status badge is still visible and the row aligns with the rest of the
  // transcript. Title is the tool name itself; nothing better to show.
  // MCP Apps (SEP-1865) tools land here too (`mcp__<server>__<tool>` names
  // never match TOOL_VIEWS); when the server declares a UI resource, a
  // read-only sandboxed render appends below the card.
  const card = (
    <ToolCard
      icon={<ToolTile tone="neutral"><IconShield /></ToolTile>}
      title={name ? <code className="tool-card-title-code">{name}</code> : t('tool.fallbackName')}
      subtitle={t('tool.rawInput')}
      toolUseId={id}
      copyValue={() => formatJson(input)}
      copyLabel={t('tool.copyRawInput')}
      className="tool-card-unknown"
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
    >
      <pre className="tool-input">{formatJson(input)}</pre>
    </ToolCard>
  )
  if (mcpApp) {
    return (
      <McpAppSection toolName={name ?? ''} app={mcpApp}>{card}</McpAppSection>
    )
  }
  return card
})

/** Collapsible MCP Apps UI section under a tool card. Open state is local —
 *  closed (the default) never mounts McpAppFrame, so the resource fetch is
 *  lazy by construction. */
function McpAppSection({ toolName, app, children }: {
  toolName: string
  app: { server: string; uri: string }
  children: ReactNode
}) {
  const t = useT('transcript')
  const apps = useContext(McpAppsContext)
  const [open, setOpen] = useState(false)
  if (!apps) return <>{children}</>
  return (
    <div className="mcp-app-block">
      {children}
      <details className="mcp-app-details" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary className="mcp-app-summary">{t('tool.appUi')}</summary>
        {open && (
          <McpAppFrame sessionId={apps.sessionId} server={app.server} resourceUri={app.uri} toolName={toolName} />
        )}
      </details>
    </div>
  )
}
