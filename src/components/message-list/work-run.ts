/**
 * Turn-level Work Run folding (L2) over the existing message rows.
 *
 * `foldToolGroupRows` folds consecutive tool-only rows into one card. A long
 * turn still alternates thinking / tool groups / short narration, so it can
 * produce dozens of visible rows. This pass groups contiguous *process* rows
 * between two visible boundaries into one `WorkRun` header. The header owns
 * the members and renders them inside an AnimatedCollapse body (ToolGroupCard's
 * height primitive), so expanding/collapsing tweens the card height; an open
 * run is one measured box rather than individually virtualized rows.
 *
 * The pass is pure and runs on the rows AFTER tool-group folding and AFTER
 * frozen/live draft rows are merged. That placement is load-bearing: drafts
 * are built by MessageList, not by `buildTranscriptRows`, and a draft that
 * landed outside the run would defeat the whole fold.
 */

import type { SdkMessage } from '../../types'
import type { SubagentStatus } from '../../session-store/types'
import {
  MARKER_TOOL_NAMES,
  PLAN_PROPOSAL_TOOL_NAMES,
  REPORT_FINDINGS_TOOL_NAME,
  SKILL_TOOL_NAME,
  SUBAGENT_TOOL_NAMES,
  WORKFLOW_TOOL_NAME,
} from '../../constants/toolNames'
import { getBlocks } from '../../session-store/normalize'
import { QUESTION_TOOL_NAME } from '../../utils/question-answers'
import { isHumanUserMessage, parseMonitorEventBatch } from '../../../shared/user-frames'
import type { TranscriptRow } from './transcript-rows'

export type WorkRunState = 'running' | 'done' | 'failed' | 'stopped'

/** How a completed turn's work run opens. */
export type WorkRunMode = 'collapsed' | 'auto' | 'open' | 'flat'

export interface WorkRunPresentation {
  workRun: WorkRunMode
  /** Whether intermediate assistant prose is process (folded) or answer. */
  intermediateReplies: 'visible' | 'fold'
}

/** A drill-in surface (subagent / workflow conversation) has no main-thread
 *  `result` frames and no human user turns: the whole filtered row list is one
 *  agent turn whose state comes from the owning lifecycle record. */
export interface WorkRunSingleTurn {
  /** Stable identity prefix for the emitted run ids. */
  key: string
  state: WorkRunState
}

/** Map a subagent / workflow lifecycle status onto a Work Run header state. */
export function workRunStateForStatus(status: SubagentStatus): WorkRunState {
  switch (status) {
    case 'running':
    case 'background':
    case 'pending':
      return 'running'
    case 'done':
      return 'done'
    case 'interrupted':
    case 'rejected':
      return 'failed'
    case 'dismissed':
      return 'stopped'
  }
}

export interface WorkRunSummary {
  /** Process rows in the run. */
  rows: number
  /** Every tool_use block, including MCP/other tools. */
  toolCalls: number
  commands: number
  reads: number
  edits: number
  thoughts: number
  subagents: number
  monitors: number
  /** Intermediate assistant text rows folded into this run. */
  replies: number
  durationMs?: number
}

export interface WorkRun {
  id: string
  state: WorkRunState
  summary: WorkRunSummary
  /** Every message the run covers (tool groups contribute all members). */
  members: SdkMessage[]
  /** Row ids covered by the run (tool groups contribute all member ids). */
  memberIds: string[]
  /** items[] indices covered by the run, for search/navigation reveal. */
  memberItemIndices: number[]
  /** The member rows, rendered inside the header card's collapse body. */
  memberRows: TranscriptRow[]
  open: boolean
  /** Member rows the header hides. */
  hiddenCount: number
  startedAt?: number
}

export interface FoldTurnWorkOptions {
  presentation: WorkRunPresentation
  /** Explicit user overrides. Absent = follow the policy; true = keep open;
   *  false = keep the full member list closed even when the policy would open
   *  it. Search remains a hard override above both. */
  workRunOverrides: ReadonlyMap<string, boolean>
  working: boolean
  /** Active search target: its run is forced open before seek resolution. */
  searchActiveMsgIdx?: number
  /** Static previews never fold; the target match must stay visible. */
  isStatic?: boolean
  /** A background tool/subagent can outlive the turn's result frame. */
  isLiveWorkRow?: (row: TranscriptRow) => boolean
  /** Drill-in surfaces fold the whole row list as one turn instead of
   *  deriving turns from main-thread `result` frames. */
  singleTurn?: WorkRunSingleTurn
}

export interface FoldTurnWorkResult {
  rows: TranscriptRow[]
  /** items[] index → run id, populated even while collapsed. */
  workRunByItemIndex: Map<number, string>
  /** rendered row id → run id, used by generic reveal paths. */
  workRunByRowId: Map<string, string>
}

const COMMAND_TOOLS = new Set(['Bash'])
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'])
const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])
const SUBAGENT_TOOLS = new Set<string>([
  ...SUBAGENT_TOOL_NAMES,
  WORKFLOW_TOOL_NAME,
  SKILL_TOOL_NAME,
])

const ALWAYS_VISIBLE_TOOL_NAMES = new Set<string>([
  QUESTION_TOOL_NAME,
  REPORT_FINDINGS_TOOL_NAME,
  ...PLAN_PROPOSAL_TOOL_NAMES,
  ...MARKER_TOOL_NAMES,
])

/** Work-run headers use a negative itemIndex outside the existing leading
 *  (`-1..`) and trailing (`-1000..`) sentinel ranges. */
const WORK_RUN_ITEM_INDEX_BASE = 1_000_000

export function isAlwaysVisibleRow(row: TranscriptRow): boolean {
  const msg = row.msg
  if (row.toolGroup || row.workRun) return false
  // A monitor EVENT batch is a user-role frame but work output, not human
  // input; it must be eligible for the work run like the tools around it.
  if (row.monitorEvent) return false
  if (msg.type === 'user') return true
  if (msg.type === 'result') return true
  if (msg.type === 'system') return true
  if (msg.isDraft) return true
  if (msg.type !== 'assistant') return true

  const ext = msg as {
    is_error?: unknown
    error?: unknown
    isApiErrorMessage?: unknown
    terminal_reason?: unknown
  }
  if (ext.is_error === true
    || typeof ext.error === 'string'
    || ext.isApiErrorMessage === true
    || ext.terminal_reason === 'max_tokens') return true

  for (const block of getBlocks(msg)) {
    if (block.type === 'tool_use' && typeof block.name === 'string'
      && ALWAYS_VISIBLE_TOOL_NAMES.has(block.name)) return true
    if (block.type === 'image' || block.type === 'file') return true
  }
  return false
}

/** A pure reasoning row (thinking blocks only). A lone one still folds: the
 *  header is the density win, and a single hidden thinking line is the noise
 *  this layer exists to remove. Lone tool/monitor rows keep the single-row
 *  guard (a header over one tool card adds chrome without hiding meaning). */
function isReasoningRow(row: TranscriptRow): boolean {
  if (row.toolGroup || row.workRun || row.monitorEvent) return false
  if (row.msg.type !== 'assistant') return false
  const blocks = getBlocks(row.msg)
  return blocks.length > 0 && blocks.every(block => block.type === 'thinking')
}

export function isProcessRow(
  row: TranscriptRow,
  presentation: Pick<WorkRunPresentation, 'intermediateReplies'>,
): boolean {
  if (isAlwaysVisibleRow(row)) return false
  if (row.toolGroup || row.monitorEvent) return true
  if (row.msg.type !== 'assistant') return false

  if (isReasoningRow(row)) return true
  const blocks = getBlocks(row.msg)
  if (blocks.length > 0 && blocks.every(block => block.type === 'tool_use')) return true

  if (presentation.intermediateReplies === 'fold'
    && hasAssistantText(row)
    && !isAlwaysVisibleRow(row)) return true

  return false
}

export function hasAssistantText(row: TranscriptRow): boolean {
  if (row.msg.type !== 'assistant') return false
  return getBlocks(row.msg).some(block =>
    block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
}

function rowMessages(row: TranscriptRow): readonly SdkMessage[] {
  return row.toolGroup ? row.toolGroup.members : [row.msg]
}

function rowItemIndices(row: TranscriptRow): readonly number[] {
  if (row.toolGroup) return row.toolGroup.memberItemIndices
  return row.itemIndex >= 0 ? [row.itemIndex] : []
}

function rowIds(row: TranscriptRow): readonly string[] {
  return row.toolGroup ? row.toolGroup.memberIds : [row.id]
}

/** Timeline grouping category for one Work Run member row. The expanded
 *  timeline renders one rail node per category (in first-appearance order)
 *  instead of one flat list, so a turn's commands, edits and reads read as
 *  three tidy clusters. */
export type WorkRunRowGroup =
  | 'commands'
  | 'reads'
  | 'edits'
  | 'subagents'
  | 'thoughts'
  | 'replies'
  | 'monitors'
  | 'other'

function toolGroupForName(name: string): WorkRunRowGroup | null {
  if (COMMAND_TOOLS.has(name)) return 'commands'
  if (READ_TOOLS.has(name)) return 'reads'
  if (EDIT_TOOLS.has(name)) return 'edits'
  if (SUBAGENT_TOOLS.has(name)) return 'subagents'
  return null
}

function rowGroupOf(message: SdkMessage): WorkRunRowGroup | null {
  if (message.type !== 'assistant') return null
  const blocks = getBlocks(message)
  for (const block of blocks) {
    if (block.type === 'tool_use' && typeof block.name === 'string') {
      const group = toolGroupForName(block.name)
      if (group) return group
    }
  }
  if (blocks.length > 0 && blocks.every(block => block.type === 'thinking')) return 'thoughts'
  if (blocks.some(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')) {
    return 'replies'
  }
  if (blocks.some(block => block.type === 'tool_use')) return 'other'
  return null
}

export function workRunRowGroup(row: TranscriptRow): WorkRunRowGroup {
  if (row.monitorEvent) return 'monitors'
  if (!row.msg) return 'other'
  if (row.toolGroup) {
    for (const member of row.toolGroup.members) {
      const group = rowGroupOf(member)
      if (group) return group
    }
    return 'other'
  }
  if (row.msg.type === 'user' && parseMonitorEventBatch(row.msg)) return 'monitors'
  return rowGroupOf(row.msg) ?? 'other'
}

function countToolUse(summary: WorkRunSummary, message: SdkMessage): void {
  if (message.type !== 'assistant') return
  for (const block of getBlocks(message)) {
    if (block.type !== 'tool_use') continue
    summary.toolCalls += 1
    const name = typeof block.name === 'string' ? block.name : ''
    if (COMMAND_TOOLS.has(name)) summary.commands += 1
    else if (READ_TOOLS.has(name)) summary.reads += 1
    else if (EDIT_TOOLS.has(name)) summary.edits += 1
    else if (SUBAGENT_TOOLS.has(name)) summary.subagents += 1
  }
}

export function summarizeWorkRun(rows: readonly TranscriptRow[]): WorkRunSummary {
  const summary: WorkRunSummary = {
    rows: rows.length,
    toolCalls: 0,
    commands: 0,
    reads: 0,
    edits: 0,
    thoughts: 0,
    subagents: 0,
    monitors: 0,
    replies: 0,
  }

  for (const row of rows) {
    if (row.toolGroup) {
      for (const message of row.toolGroup.members) {
        if (message.type === 'user' && parseMonitorEventBatch(message)) {
          summary.monitors += 1
          continue
        }
        countToolUse(summary, message)
      }
      continue
    }

    if (row.monitorEvent) {
      summary.monitors += 1
      continue
    }

    if (row.msg.type !== 'assistant') continue
    // Flat tool rows are not wrapped in a toolGroup, so they reach this branch.
    countToolUse(summary, row.msg)
    const blocks = getBlocks(row.msg)
    if (blocks.length > 0 && blocks.every(block => block.type === 'thinking')) {
      summary.thoughts += 1
      continue
    }
    if (hasAssistantText(row)) summary.replies += 1
  }

  // Per-RUN span, not the turn's total: a turn split into several work runs
// would otherwise repeat the same total duration on every header. The total
// stays on TurnTailRow.
  const times = rows
    .map(row => row.receivedAt)
    .filter((time): time is number => typeof time === 'number')
  if (times.length >= 2) summary.durationMs = times[times.length - 1]! - times[0]!

  return summary
}

function resultState(msg: SdkMessage): WorkRunState {
  const ext = msg as { is_error?: unknown; terminal_reason?: unknown }
  if (
    ext.terminal_reason === 'aborted_streaming'
    || ext.terminal_reason === 'aborted_tools'
    || ext.terminal_reason === 'session_ended'
  ) {
    return 'stopped'
  }
  if (ext.is_error === true || ext.terminal_reason === 'error') return 'failed'
  return 'done'
}

function syntheticHeaderMessage(id: string): SdkMessage {
  return {
    type: 'system',
    subtype: 'work_run',
    uuid: id,
  } as unknown as SdkMessage
}

function makeWorkRunId(turnKey: string, boundaryId: string): string {
  return `work:${turnKey}:${boundaryId}`
}

function findHeadIndex(rows: readonly TranscriptRow[], userUuid: string | null | undefined): number {
  if (userUuid) {
    const byUuid = rows.findIndex(row => row.msg.uuid === userUuid)
    if (byUuid >= 0) return byUuid
  }
  const byHuman = rows.findIndex(row => row.msg.type === 'user' && isHumanUserMessage(row.msg))
  return byHuman >= 0 ? byHuman : 0
}

function findFinalAnswerIndex(rows: readonly TranscriptRow[], assistantUuid: string | null | undefined): number {
  if (assistantUuid) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!
      if (row.msg.uuid === assistantUuid && hasAssistantText(row)) return i
    }
  }
  // The result anchor is the turn's LAST assistant message, which can be a
  // tool-only call that follows the answer (e.g. a background task launched
  // after the reply). Fall back to the last assistant prose so compact
  // folding cannot hide the answer behind a trailing tool call. When the turn
  // has no prose at all, -1 keeps the whole turn eligible for folding.
  for (let i = rows.length - 1; i >= 0; i--) {
    if (hasAssistantText(rows[i]!)) return i
  }
  return -1
}

interface EmitContext {
  turnKey: string
  state: WorkRunState
}

export function foldTurnWorkRows(
  rows: readonly TranscriptRow[],
  options: FoldTurnWorkOptions,
): FoldTurnWorkResult {
  const { presentation } = options
  if (options.isStatic || presentation.workRun === 'flat') {
    // Return the SAME array: MessageList keeps its row-model object identity
    // while Work Run is disabled, so streaming/typing re-renders do not churn
    // the whole Virtuoso data array.
    return {
      rows: rows as TranscriptRow[],
      workRunByItemIndex: new Map(),
      workRunByRowId: new Map(),
    }
  }

  const out: TranscriptRow[] = []
  const workRunIds = new Set<string>()
  const workRunByItemIndex = new Map<number, string>()
  const workRunByRowId = new Map<string, string>()
  let syntheticIndex = 0
  let lastVisibleId = 'start'

  const nextSyntheticIndex = (): number => -(WORK_RUN_ITEM_INDEX_BASE + syntheticIndex++)

  const emitWorkRun = (segment: TranscriptRow[], context: EmitContext): void => {
    const foldableSingle = segment.length === 1 && isReasoningRow(segment[0]!)
    if (segment.length < 2 && !foldableSingle) {
      out.push(...segment)
      return
    }

    const first = segment[0]!
    let runId = makeWorkRunId(context.turnKey, lastVisibleId)
    if (workRunIds.has(runId)) {
      runId = `${runId}:${first.id}`
    }
    workRunIds.add(runId)

    const members = segment.flatMap(rowMessages)
    const memberIds = segment.flatMap(rowIds)
    const memberItemIndices = segment.flatMap(rowItemIndices)
    const summary = summarizeWorkRun(segment)
    // A drill-in single turn gets its state from the owning lifecycle record;
    // stale inner tool statuses must not mask a failed/stopped record.
    const live = !options.singleTurn && options.isLiveWorkRow !== undefined && segment.some(options.isLiveWorkRow)
    const state = live ? 'running' : context.state

    const searchOpen = options.searchActiveMsgIdx !== undefined
      && memberItemIndices.includes(options.searchActiveMsgIdx)
    const override = options.workRunOverrides.get(runId)
    // Search is a hard override: navigating to a match must reveal it even if
    // the user closed this run. Otherwise an explicit user choice beats the
    // policy.
    const open = searchOpen || (override ?? presentation.workRun === 'open')
    const hiddenCount = open ? 0 : segment.length

    const header: TranscriptRow = {
      id: runId,
      msg: syntheticHeaderMessage(runId),
      isCompactSummary: false,
      renderableIndex: out.length,
      itemIndex: nextSyntheticIndex(),
      plainText: null,
      workRun: {
        id: runId,
        state,
        summary,
        members,
        memberIds,
        memberItemIndices,
        memberRows: segment,
        open,
        hiddenCount,
        startedAt: segment.find(row => typeof row.receivedAt === 'number')?.receivedAt,
      },
    }

    // The header owns the members: WorkRunRow renders them inside an
    // AnimatedCollapse body (ToolGroupCard's height animation). Keeping them
    // out of the Virtuoso data is what gives the body a single box to tween.
    out.push(header)

    for (const index of memberItemIndices) {
      if (index >= 0) workRunByItemIndex.set(index, runId)
    }
    for (const id of memberIds) workRunByRowId.set(id, runId)
  }

  const emitRegion = (region: readonly TranscriptRow[], context: EmitContext): void => {
    let segment: TranscriptRow[] = []
    const flush = (): void => {
      if (segment.length === 0) return
      emitWorkRun(segment, context)
      segment = []
    }

    for (const row of region) {
      if (isAlwaysVisibleRow(row)) {
        flush()
        out.push(row)
        lastVisibleId = row.id
        continue
      }
      if (isProcessRow(row, presentation)) {
        segment.push(row)
        continue
      }
      flush()
      out.push(row)
      lastVisibleId = row.id
    }
    flush()
  }

  const emitCompletedTurn = (turnRows: readonly TranscriptRow[], result: TranscriptRow): void => {
    const anchors = result.turnAnchors
    const headIdx = findHeadIndex(turnRows, anchors?.userUuid)
    const finalIdx = findFinalAnswerIndex(turnRows, anchors?.assistantUuid)
    const turnKey = anchors?.userUuid ?? turnRows[headIdx]?.msg.uuid ?? 'start'
    const state = resultState(result.msg)

    const before = turnRows.slice(0, headIdx + 1)
    out.push(...before)
    // The head user is the turn key, not a segment boundary: a turn's first
    // work run keeps a stable `...:start` id whether or not later rows land.
    lastVisibleId = 'start'

    // The final answer is a VISIBLE BOUNDARY, not the end of the fold: the
    // work before it folds into one run, the answer stays visible, and work
    // after it (a trailing tool call, a background launch) folds into its own
    // run instead of leaking raw rows below the answer.
    const regionStart = headIdx + 1
    const finalInRegion = finalIdx >= regionStart ? finalIdx - regionStart : -1
    const region = turnRows.slice(regionStart)
    if (finalInRegion < 0) {
      emitRegion(region, { turnKey, state })
    } else {
      emitRegion(region.slice(0, finalInRegion), { turnKey, state })
      const answer = region[finalInRegion]!
      out.push(answer)
      lastVisibleId = answer.id
      emitRegion(region.slice(finalInRegion + 1), { turnKey, state })
    }

    out.push(result)
    lastVisibleId = result.id
  }

  const emitOpenTurn = (turnRows: readonly TranscriptRow[]): void => {
    if (!options.working || turnRows.length === 0) {
      out.push(...turnRows)
      return
    }

    // The FIRST human user opens the turn. A later steer is a visible
    // boundary inside it, not a new turn head — otherwise the process before
    // the steer would be left unfolded in `before`.
    const headIdx = turnRows.findIndex(
      row => row.msg.type === 'user' && isHumanUserMessage(row.msg),
    )
    if (headIdx < 0) {
      out.push(...turnRows)
      return
    }

    const regionAll = turnRows.slice(headIdx + 1)
    let finalIdx = -1
    for (let i = regionAll.length - 1; i >= 0; i--) {
      if (hasAssistantText(regionAll[i]!)) {
        finalIdx = i
        break
      }
    }
    const before = turnRows.slice(0, headIdx + 1)
    const turnKey = before[before.length - 1]!.msg.uuid ?? before[before.length - 1]!.id

    out.push(...before)
    lastVisibleId = 'start'

    // The latest prose is a visible boundary; work after it folds into its
    // own running run instead of leaking raw rows.
    if (finalIdx < 0) {
      emitRegion(regionAll, { turnKey, state: 'running' })
    } else {
      emitRegion(regionAll.slice(0, finalIdx), { turnKey, state: 'running' })
      const answer = regionAll[finalIdx]!
      out.push(answer)
      lastVisibleId = answer.id
      emitRegion(regionAll.slice(finalIdx + 1), { turnKey, state: 'running' })
    }
  }

  if (options.singleTurn) {
    emitRegion(rows, { turnKey: options.singleTurn.key, state: options.singleTurn.state })
    return { rows: out, workRunByItemIndex, workRunByRowId }
  }

  let turnStart = 0
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (row.msg.type !== 'result') continue
    emitCompletedTurn(rows.slice(turnStart, i), row)
    turnStart = i + 1
  }
  if (turnStart < rows.length) emitOpenTurn(rows.slice(turnStart))

  return { rows: out, workRunByItemIndex, workRunByRowId }
}