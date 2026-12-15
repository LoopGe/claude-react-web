# Agent Note: Remove model-generated subagent progress summaries

Status: implemented

## Problem

The native provider's `SubagentProgress` forked each running subagent's own conversation every ~30 s to produce a one-line present-tense progress summary (`task/progress.summary`, behind an `agentProgressSummaries` option defaulting on). The client folded it into `progressSummary` and rendered that raw English sentence in several places: above the tool cards on the subagent resource page, the SubagentOverlay header, the inline SubagentCard, the swarm popover, the TasksPanel roster/detail, and the task resource page. The user judged the sentence disruptive to the UI — a stray, unlocalized line with no length guarantee floating above the transcript and adding a jittering row elsewhere — and asked for it to be removed everywhere, including the generation side.

## Decision

Remove the model-generated progress-summary feature end-to-end (2026-12-15):

- **Provider:** `SubagentProgress` (`server/providers/native/subagent-progress.ts`) only ticks the mechanical `task/progress` frame on the ~30 s cadence (`usage` triple + `lastToolName`); the summary fork, prompt, normalization, 64-token cap, the summary-specific `native_task_progress_total` outcomes, the `agentProgressSummaries` option, and `forkProfile` in `NativeStreamRequest` are deleted. The mechanical metric count stays. `appendMessages` / `maxTokens` remain on the nested stream seam for the prompt-suggestion fork.
- **Wire:** the neutral `task/progress` frame drops `summary`; `native-host-frame-adapter` no longer projects a `summary` field. `shared/sdk-shapes/` stays vendored verbatim.
- **State:** `TaskRecordUi.progressSummary` / `ActiveSubagent.progressSummary`, the pump fold, snapshot projection, sidechain-index join, and the debug-session projection are removed. Stale task sidecars written before this change may still carry the key until their records settle or are evicted; nothing reads or renders it.
- **UI:** the render sites and CSS are removed from the subagent resource page, SubagentOverlay header, SubagentCard, swarm popover, TasksPanel (running rows have no preview line; the detail note falls back to the localized running/active copy), and task resource page. `lastToolName` remains as the swarm row detail and task-resource hint.

Mechanical progress is kept: `lastToolName` still surfaces "Running `<tool>`" in the swarm popover and the task resource hint, and the usage triple remains emit-only (unchanged from before).

## Alternatives considered

**Remove only the subagent resource page line.** First narrowed to the page where the sentence was noticed; rejected when the user asked for every surface ("都去掉") — leaving it in the card/overlay/tasks would keep the same raw sentence in the product.

**Hide every UI surface but keep generating the summary.** Keeps a model fork running every ~30 s per subagent for data nobody displays; rejected — generation, wire field, and state are removed together.

**Keep the feature behind a default-off option.** No consumer needs it; a dormant option plus field across four layers is speculative surface. Rejected in favor of deletion (no compat shim).

## Consequences

No raw model-authored status sentence remains in the UI, and no extra model call / token cost (nor the always-on-thinking 400 limitation of the removed fork) is paid. Live progress is limited to the mechanical `lastToolName` and the emit-only usage triple. The user loses the free-form "what is the subagent doing" prose; the last tool name plus the subagent's own transcript cover that need.

## Testing

- `server/providers/native/subagent-progress.test.ts`: mechanical cadence, counter accumulation, zeroed first tick, `stop()`, and run-signal abort.
- `server/providers/native/subagent.test.ts` / `e2e-subagent.test.ts`: cadence wiring emits `task/progress` with `lastToolName`, no summary fork call; foreground lifecycle fold unchanged.
- `server/providers/native-host-frame-adapter.test.ts`: `task_progress` projection has no `summary`.
- `server/session-pump.test.ts`, `server/session-manager.test.ts`, `shared/tasks.test.ts`, `server/task-restart-notice.test.ts`, and the client store/UI tests: `progressSummary` is gone from the record/store/pump joins and every render site/CSS rule.

## Related

[2026-11-27 native task-panel parity](../feature/2026-11-27-native-task-panel-parity.md) introduced the summary fork this note supersedes; its foreground lifecycle emission and mechanical progress frames still stand.

[2026-12-07 single-session group with side panel](../architecture/2026-12-07-single-session-group-with-side-panel.md) owns the subagent resource page where the sentence was first reported.
