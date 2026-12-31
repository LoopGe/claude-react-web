# Agent Note: Work Run turn-level transcript density

Status: implemented

## Problem

A long agent turn alternates thinking, consecutive tool calls, and short narration. CRW already folded consecutive tool-only rows into one `ToolGroupCard` (L1), but a completed turn could still leave dozens of rows visible, pushing the final answer out of view. KiroCrew, opencode, and deepseek-harness all project messages into rows and then fold at more than one level; the common shape is a density funnel: L1 consecutive tools, L2 the whole turn's working section, L3 whether intermediate assistant replies count as answers.

CRW was missing L2. Adding a turn-level row model, though, would rewrite the existing transcript row model, virtualization, search routing, turn navigation, fork, rewind, and copy in one step.

## Decision

Work Run is a **client-side synthetic row** produced by the pure `foldTurnWorkRows` pass over the existing `TranscriptRow` pipeline. There is no new server message type and no turn-level row model: the pass runs after tool-group folding and after frozen/live draft merge, collapses a contiguous process segment into one header row, and drops the member rows while collapsed. The header owns the members and renders them inside an `AnimatedCollapse` body (ToolGroupCard's height primitive), so expanding/collapsing tweens the card height; an open run is one measured box rather than individually virtualized rows. Static previews never fold.

Visible boundaries cut a work run and are never folded: human user messages and steers, `result` frames, system rows, drafts, error/max-token assistant rows, image/file blocks, and the question/plan/marker/findings tool cards. Monitor event batches are work output, not human input, so they stay eligible. Work Run ids are `work:<turnKey>:<boundaryId>`, where `turnKey` comes from `result.turnAnchors.userUuid` (or the turn's head user/message) and `boundaryId` is the preceding visible row — the id survives running → completed because the result frame does not change the turn key.

A native combined assistant message (reasoning + text + tool_use in one SDK frame) is projected by `splitMixedAssistantMessage` into maximal reasoning / content / tool runs. The reasoning run is process, the content run is a visible boundary, and the tool run is fold-eligible — so a reply stays visible while its own thinking joins the surrounding work run (the DSH "one node, two rows" shape). The store, log, and wire message stays combined; only the row projection splits. A lone reasoning row still folds (the header hides one thinking line); lone tool/monitor rows keep the single-row guard. The latest/final assistant prose is a visible boundary, not the end of the fold: work after it (a trailing tool call or background launch) folds into its own run, so a running turn never leaks raw process rows below its latest reply.

The owner (`MessageList`) handles the lifecycle around the pure pass: the user override map (expand/collapse wins over policy, search force-open wins over both), and background-live detection so a result frame does not fold a run whose tool/subagent is still working. Running runs stay collapsed like completed ones until the user opens them — there is no live-tail preview.

## Presets

`TranscriptDetailMode` (`shared/transcript-detail.ts`) maps to one `TranscriptPresentation` object that Work Run, `ToolGroupCard`, and `ThinkingBody` all read:

- **standard** — the default: work folds immediately (running and completed alike); intermediate replies stay visible; reasoning preview on. Work Run is the single fold layer, so tool calls stay flat inside it (`toolGroups.grouping: 'flat'`, no nested ToolGroupCard).
- **classic** — the pre-Work-Run layout: no Work Run at all, but L1 tool groups still fold with the shipped auto-settle behavior (`grouping: 'grouped'`).

The mode is a global config value with a per-session override (session Settings → Appearance, including reset-to-inherit). Exactly two modes ship: Standard (Work Run on, flat tools) and Classic (Work Run off, tool groups on). The presentation engine still supports the intermediate-reply fold switch for explicit presentation overrides/tests; no shipped preset uses it.

## Drill-in surfaces

Subagent and workflow conversations have no main-thread `result` frames and no human user turns — the row list is one agent turn. `foldTurnWorkRows` accepts a `singleTurn` descriptor (`{ key, state }`) that skips result-frame scanning and folds the whole filtered row list as one turn through the same rules (process segments around visible replies, single-row guard, search force-open). The state comes from the owning lifecycle record (`workRunStateForStatus`: running/background/pending → running, done → done, interrupted/rejected → failed, dismissed → stopped):

- `SubagentConversationBody` (overlay + resource preview): key = toolUseId, state = `ActiveSubagent.status`.
- `SubagentTranscriptBody` (disk transcript dialog + resource preview): key = the resolved subagent's toolUseId (or agentId), state from the same record.
- `WorkflowOverlay`: key = the right column's current `parentToolUseIdFilter` (workflow id at the top level, focused child id when drilled in), state from the focused child record or the workflow record.

All transcript hosts — main chat, side chat, subagent/workflow drill-ins, disk-transcript dialog/resource, and the search preview (both the search panel and the outline preview) — receive the session's resolved `transcriptDetail`. Callers that omit it (tests/embeds) keep the classic layout. The search preview remains static: `isStatic` returns rows unchanged so Work Run never folds there, while its tool grouping follows the mode (flat under standard, grouped under classic). Classic drill-ins keep their pre-existing plain rows: sidechain rows (`parent_tool_use_id` set) are excluded from ToolGroupCard eligibility by the parent gate, so only the main transcript folds tool groups under classic.

Flat tool rows are real rows in the Work Run pass: `summarizeWorkRun` counts tool calls on non-grouped assistant rows, and `isLiveWorkRow` checks each row's message (not only tool-group members) so background-live detection also works with flat tools. In single-turn mode the supplied record state is authoritative — the background-live override applies only to main-transcript result-frame turns, so stale inner tool statuses cannot mask a failed/stopped record.

## Pagination and anchors

`advanceRowAnchor` keys on row ids, so a folded row list is just a shorter row list. The invariants are pinned by tests: a `loadOlder` prepend moves `firstItemIndex` by the number of newly rendered rows, never by the `oldestSeq` delta; a prepended page that re-keys the head run (the head user was paged out) is a head replacement (`frontShift 0`), not a rebuild. The known limit already documented for tool groups remains: a page that folds entirely into the head group inserts zero rows, so `firstItemIndex` does not change and react-virtuoso's `startReached` may not re-arm; the anchor cannot fix that without misaligning survivors.

## Alternatives considered

**A turn-level `DisplayItem` model (KiroCrew / deepseek-harness).** Rejected: it would replace `transcript-rows` as the single row model and force search, turn navigation, fork/rewind anchors, copy, and virtualization to be rebuilt around it. The L2 pass gets the density win without touching those contracts.

**A server-side `work_run` message type.** Rejected: it would enter persistence, replay, fork, rewind, and every provider/host adapter, and would have to be synthesized identically on every client surface. The fold is deterministic from rows the client already has.

**Boolean switches (`collapseAllSteps`, `toolCallsStartExpanded`, `reasoningStartsExpanded`).** Rejected after the KiroCrew review: three independent booleans produce an unpredictable state matrix across rows. One detail-mode policy keeps Work Run, tool groups, and thinking coherent.

**Folding intermediate assistant replies as a user mode.** Rejected: an intermediate reply can be a report the user came for, so both shipped presets keep every reply visible. The `intermediateReplies: 'fold'` switch remains a presentation-engine capability for explicit `workRunPresentation` overrides/tests; it is not a settings preset. The completed turn's final answer (the `result.turnAnchors.assistantUuid` row, falling back to the turn's last assistant prose when that anchor is a tool-only call) and a running turn's latest prose always stay visible.

**Shipping standard as opt-in.** Rejected: the density problem is the default experience, so `standard` is the default and `classic` is the escape hatch.

## Consequences

- Work Run headers are synthetic negative `itemIndex` rows (`-1_000_000 - n`), outside the existing leading/trailing sentinel ranges. They carry `ref`, `members`, `memberIds`, `memberItemIndices`, and `memberRows`; row ids, not item indices, remain the identity for anchors and reveal.
- No post-completion settle hold: a finished or interrupted run folds immediately. A timed hold would have to reuse `open` (the only non-running visible body state is the whole segment), so it would reveal every member and then collapse — a flash on interruption.
- Running runs follow the same collapsed/expanded rule as completed runs; the header toggle is the only way to reveal members while running. The former live-tail preview was removed (2026-12-31) — it split running vs completed runs into two presentation states for little gain.
- Open runs render their members inside the header's `AnimatedCollapse` body (ToolGroupCard's model); they are not individually virtualized. A historical collapsed run is header-only — the body mounts on first open — so a long transcript pays nothing until a run is opened.
- The final/latest assistant prose is pushed visible and the fold continues after it: trailing work gets its own Work Run instead of raw rows.
- The single-row guard is reasoning-aware: a segment of one reasoning row becomes a Work Run; a segment of one tool group or monitor event stays verbatim.
- Split-run ids (`<item>:rN`) and search ordinals are derived from the same run enumeration as `routeSplitItemOrdinal`; the settled draft's DOM alias follows the content/reply run (`isContentRun`), not a preceding reasoning run.
- Search and navigation force the target's run open before seeking; a collapsed run still exposes all member item indices through `workRunByItemIndex` so a jump can open then land on the member row.
- Chat, the side-chat drawer, the subagent/workflow drill-ins, the disk-transcript dialog/resource, and the search preview all receive the resolved `transcriptDetail`. Drill-ins fold as a single turn under standard (and have no Work Run under classic); static search previews never fold regardless of mode. `MessageList` keeps the `workRunPresentation` override for tests/embeds.
- Static previews do not fold; a search target can never be hidden by Work Run. Under standard their tool calls are flat; under classic they keep ToolGroupCard grouping.
- The zero-row prepend limit above is inherited from the tool-group anchor and is not solved by this change.

## Testing

- `src/components/message-list/work-run.test.ts` — pure fold classification, id stability, overrides/search, the intermediate-reply fold override, the reasoning/reply split, work after the final/latest prose, single-turn drill-in folding + status mapping, and `loadOlder` anchor regressions over folded rows.
- `src/components/MessageList.test.tsx` — rendered headers, toggle/search reveal, immediate collapse on completion, background-live, the reply-fold override, the mixed-message reasoning fold, flat tool rows under standard, single-turn drill-in rendering, and a `firstItemIndex` prepend integration test.
- `src/components/SubagentOverlay.test.tsx` / `WorkflowOverlay.test.tsx` — `transcriptDetail` and single-turn Work Run state forwarding.
- `src/components/message-list/transcript-presentation.test.ts` — the preset matrix, including `classic`.
- `src/components/message-list/message-split.test.ts` — reasoning / content / tool run splitting and redacted-thinking placement.
- `src/components/message-list/transcript-rows.test.ts` — split row ids and the reply-run draft heir.
- `src/components/message-list/search-addressing.test.ts` — ordinal routing across a reasoning run.