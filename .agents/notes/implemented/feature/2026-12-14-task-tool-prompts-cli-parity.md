# Agent Note: Task tool prompts ported from the Claude CLI

Status: implemented

## Problem

The task checklist can sit frozen at `0/N` for a whole run: the agent creates tasks and then never marks any of them `in_progress` or `completed` until the turn ends (or never). A real session log shows four `TaskCreate` calls and zero `TaskUpdate` calls afterwards.

The native TaskCreate/TaskUpdate ToolDefs carried one-line descriptions, and the only workflow rule in the prompt was `TASK_MANAGEMENT_GUIDANCE` — the CLI's "mark each task as completed" nudge. Neither says "mark it in_progress before starting". The Claude CLI (2.1.322) puts that rule in the tools' model-facing long prompt instead: TaskCreate's "When to Use This Tool" has "When you start working on a task - Mark it as in_progress BEFORE beginning work", and TaskUpdate's prompt carries the `pending → in_progress → completed` workflow, the blocked/incomplete rules, and a concrete start example.

## Decision

TaskCreate's and TaskUpdate's `description` carry the Claude CLI 2.1.322 tool prompts verbatim (`prompt()`, the text the CLI sends as the tool description). The split mirrors the CLI:

- The tool description owns when-to-use and the status workflow (start → `in_progress`, complete only when fully done, keep `in_progress` when blocked).
- `TASK_MANAGEMENT_GUIDANCE` (system prompt) keeps its existing completion-only nudge, unchanged.

The CLI text's teammate-gated lines ("potentially assigned to teammates", owner-assignment tips) are omitted: this app has no task-assignment feature. `task-tools.test.ts` pins the two load-bearing sentences so the port cannot silently regress.

## Alternatives considered

**Extend only the system nudge.** Rejected: the CLI does not put the start-time rule in its nudge either, and a workflow paragraph in the system prompt is diluted among far more text than a description attached to the tool the model is about to call.

**Repeat one "mark in_progress" sentence in both the nudge and the tool description.** Rejected: two copies of the same rule drift; the CLI's division of labor gives each rule one home.

**Keep the previous one-line descriptions and lean on model priors.** Rejected: the observed run is the counter-example — the model planned with TaskCreate and then never touched the tools again.

## Consequences

- Every request now carries roughly 700 extra tokens of tool metadata (TaskCreate ≈ 300, TaskUpdate ≈ 400). Acceptable against a broken progress surface.
- The model reads the workflow at the moment it chooses a tool, which is where the CLI's own design places it; the checklist should move mid-run instead of flipping `0/N → N/N` at turn end.
- The copied text pins an upstream (CLI 2.1.322) shape. It is not mechanically synced; later CLI changes must be ported deliberately.
- Unit tests can only pin the text's presence. Whether the model actually obeys needs a live run — watch the checklist on the next long session.