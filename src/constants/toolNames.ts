// Shared tool-name constants used across multiple components and modules.
// Centralising these prevents silent drift when a tool name is added or
// renamed in one place but not the others.

/** Tools that spawn nested subagent sessions. */
export const SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task', 'Explore'])

/** The multi-agent orchestration tool. Like SUBAGENT_TOOL_NAMES it spawns
 *  nested tool_use/tool_result frames (its child agents carry
 *  parent_tool_use_id = the Workflow's tool_use id), but it is handled by
 *  its OWN card/overlay pair (WorkflowCard / WorkflowOverlay) rather than
 *  SubagentCard/SubagentOverlay, because it additionally carries a
 *  declarative phase tree (input.meta.phases) that has no analogue in a
 *  plain Agent/Task/Explore call.
 *
 *  Kept a separate constant (not folded into SUBAGENT_TOOL_NAMES) so the
 *  SubagentOverlay / WorkingBubble subagent-pill paths stay unchanged — a
 *  Workflow gets a bespoke two-column overlay (phase tree + child messages),
 *  not the single-conversation subagent drawer. */
export const WORKFLOW_TOOL_NAME = 'Workflow'

/** Skill invocation tool. Usually a context-only call: the CLI loads SKILL.md
 *  into the current conversation and the model keeps working on the main
 *  thread, so the card has nothing to drill into.
 *
 *  But a skill can also run FORKED — the CLI executes it as its own agent and
 *  returns only a final report (`Skill "x" completed (forked execution)`). The
 *  fork's whole inner conversation is forwarded to the host as frames whose
 *  `parent_tool_use_id` is this tool_use id (verified against a live session:
 *  one `code-review` call carried 64 frames — 13 Bash, 10 Read and 9 nested
 *  Agent launches — under its id). That makes a forked Skill a sidechain
 *  parent exactly like Agent and Workflow, and it needs the same treatment:
 *  without a record + drill-in, the row model drops every one of those frames
 *  (it renders root messages only) and the work is unreachable.
 *
 *  Kept a separate constant from SUBAGENT_TOOL_NAMES for the reason documented
 *  on WORKFLOW_TOOL_NAME: the WorkingBubble's subagent pill and the dismiss
 *  path key off the subagent index, and a skill is not a subagent. It gets its
 *  own index (`activeSkills`) and reuses SubagentOverlay for the drill-in. */
export const SKILL_TOOL_NAME = 'Skill'

/** The plan PROPOSAL tool — the model submits a finished plan for human
 *  review. Carries the plan body. This is the only current name that drives
 *  PlanCard / plan-review rendering.
 *
 *  `ExitPlanMode` is the retired name for the same tool: it stays in the set
 *  so historical transcripts keep rendering as plan cards. New sessions only
 *  ever emit `SubmitPlan`. `EnterPlanMode` (the retired entry signal) is NOT
 *  here — it never carried a plan and renders as a lightweight marker. */
export const SUBMIT_PLAN_TOOL_NAME = 'SubmitPlan'
export const PLAN_PROPOSAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  SUBMIT_PLAN_TOOL_NAME,
  'ExitPlanMode',
])

/** The retired plan-entry signal. Planning is no longer a session state — the
 *  model submits individual plans with SubmitPlan — so this name is
 *  recognized ONLY to keep historical transcripts rendering their inline
 *  "entered planning" marker. */
export const LEGACY_ENTER_PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'EnterPlanMode',
])

/** Worktree entry/exit tools. EnterWorktree creates a new worktree (input.name)
 *  or switches to an existing one (input.path). ExitWorktree leaves the
 *  worktree (input.action = 'keep' | 'remove'). Both are lightweight signals,
 *  rendered as inline markers rather than full tool cards. */
export const ENTER_WORKTREE_TOOL_NAME = 'EnterWorktree'
export const EXIT_WORKTREE_TOOL_NAME = 'ExitWorktree'

/** The worktree pair as one set, so modules that need "is this a worktree
 *  signal?" (transcript grouping, status maps) pair them here instead of
 *  re-pairing the scalars locally. */
export const WORKTREE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ENTER_WORKTREE_TOOL_NAME,
  EXIT_WORKTREE_TOOL_NAME,
])

/** Every tool that renders as a thin inline marker (tool-views/markers.tsx)
 *  instead of a full tool card: the retired plan-entry tool (historical
 *  transcripts only) plus the worktree pair. The transcript's tool-group fold
 *  treats all of them as run boundaries — a collapsed group would hide the
 *  transition cue the marker exists to show. */
export const MARKER_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...LEGACY_ENTER_PLAN_TOOL_NAMES,
  ...WORKTREE_TOOL_NAMES,
])

/** Structured code-review findings report. The agent calls this with
 *  `{ level, findings: [{ file, line, summary, failure_scenario, category,
 *  verdict?, outcome? }] }`. Rendered by a bespoke FindingsCard (severity /
 *  verdict chips + expandable failure scenarios) instead of the generic
 *  ToolCard / raw-JSON fallback. The tool itself is provided out-of-band
 *  (MCP / plugin / SDK custom tool) — this constant only owns the rendering
 *  routing, mirroring ExitPlanMode→PlanCard / Agent→SubagentCard. */
export const REPORT_FINDINGS_TOOL_NAME = 'ReportFindings'
