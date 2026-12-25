# Agent Note: Tool batch concurrency (DSH-style scheduler)

Status: implemented

## Problem

A native turn executed one assistant message's tool calls strictly serially: `runTurn` looped over the round's `tool_use` blocks and awaited each call's hook → permission → body → post-hook before starting the next (`server/providers/native/loop.ts`). A model that emits several independent `Agent` calls (or several read-only calls) in one message — the parallel-tool-call shape the Anthropic API and DSH/opencode both support — therefore paid the sum of their wall times. The three-agent session that surfaced this had `call_01` start 3:59 after `call_00` and `call_02` start after `call_01` finished, while the UI (seeded at tool_use arrival) showed all three as running.

## Decision

`server/providers/native/tool-batch.ts` is a DSH-style batch scheduler (modeled on deepseek-harness `packages/core/tools/src/batch.ts`) wired into `runTurn`. Per-call work is split into an ordered `prepare` (PreToolUse hook, permission; validation stays with the body as before) and a dispatchable `run` body; `executeToolBatch` schedules a round's calls:

- **Fail-closed classification.** `ToolDef.isConcurrencySafe?(input)` (DSH `isConcurrencySafe`): only an exact `true` is `parallel`; absent, non-true, or a throwing classifier is `exclusive`. The mode is re-read before each call's `prepare` (DSH parity; the classifier reads the model's original arguments, which `prepare` cannot change), so a later exclusive call stops pool replenishment and becomes the next barrier.
- **Bounded rolling pool.** Concurrency-safe calls overlap at most `maxParallelToolCalls` at once (default `DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10`; `LoopDeps.maxParallelToolCalls` is a test/wiring override — no settings UI yet). `fillPool` awaits `prepare` one call at a time (so permissions and pre-hooks stay model-ordered), dispatches the body without awaiting, and refills as slots free.
- **Exclusive calls are barriers.** A non-parallel call runs alone: everything before it drains first, everything after waits for it.
- **Model-ordered commit.** `commitReady` advances only the contiguous settled prefix; the loop's commit (uuid mint, `persistToolResult`, live tool_result frame, `appendHistory`) runs in model order even when bodies settle out of order, so disk replay, live frames and the next request's `tool_result` blocks stay aligned with the `tool_use` order.
- **Abort / interrupt.** Abort or a `prepare` stop (permission `interrupt: true`) stops replenishment, drains started bodies, commits them, and synthesizes `aborted` results for every unanswered call in model order. A call whose `prepare` finished just as the abort landed still dispatches with the aborted signal (its tool sees the abort), matching DSH's `fillPool` and the pre-scheduler loop; only calls not yet prepared become `aborted` skips. An internal scheduler failure drains started dispatches, commits what is contiguous, then rethrows (the session's `repairUnansweredToolUses` owns the rest).
- **Hook feedback** is collected per call and flattened in model order (pre before post), so concurrent PostToolUse dispatch cannot reorder the round's feedback message.
- **`capped` (maxTurns) rounds** keep the existing synthetic `max turns reached` results, committed in order, without scheduling.

The declared parallel set is the read-only first-party tools (Read, Grep, Glob, LS, AttachmentRead, WebFetch, WebSearch, ListMcpResources, ReadMcpResource, TaskList, TaskGet, TaskOutput, Skill, Present, the five read-only `team_*` tools), `Agent`, and `Monitor`. `Bash`, `PowerShell`, all writes, worktree tools, task mutations, `RefreshMcpTools`, interactive tools, team mutators and every `mcp__*` tool stay exclusive: MCP servers declare `readOnlyHint` for permission evidence, which the broker explicitly does not trust, and `RefreshMcpTools` mutates the session tool registry.

Concurrent safety already held for the pieces parallel bodies touch: the permission broker keys pending requests per session and tool call; the client keeps a `pending` queue; `NativeTaskManager` records are keyed by `toolUseId`; `PreparedImageStore`/`PreparedPdfStore` are keyed by `toolUseId`; `TranscriptMaterializer` serializes transcript appends. PreToolUse and permission prompts remain serialized through `prepare`, so one batch asks at most one prompt at a time in model order. DSH parity: concurrent subagents may overwrite each other's writes, exactly as `run_in_background` agents already can.

## Alternatives considered

- **opencode-style unbounded per-call fibers** (`step.ts` forks a fiber per streamed tool-call; writes serialized by a per-path keyed mutex in `file-mutation.ts`). Rejected: no exclusive barrier and no file-layer lock in this repo; `Edit`/`Write`/`Bash` need a clean ordering barrier, and unbounded overlap lets a slow read hold no slot while a write races it.
- **Parallelize only `Agent`** (a narrow special case). Rejected: it fixes the reported scenario but leaves the read-only fan-out serial and adds a tool-name special case. The classifier is the same mechanism for both.
- **Derive concurrency safety from `readOnlyHint`.** Rejected: `readOnlyHint` is permission evidence (MCP's server-declared hint is untrusted) and `RefreshMcpTools` is read-only by that flag while mutating the registry. An explicit declaration keeps the two facts independent and fail-closed.
- **Make `Agent` background-by-default** (DSH's `tool-subagent` starts an activation and returns immediately; opencode's subagent is always background). Rejected for this change: the foreground contract (`tool_result` is the final report) is a product behavior with UI/task-panel parity tests; backgrounding is already opt-in via `run_in_background`. Parallel foreground Agents now overlap in the pool without changing that contract.
- **User-configurable `maxParallelToolCalls` setting** now. Deferred: no settings surface owns agent-loop knobs; the constant matches DSH's default and `LoopDeps` allows tests/wiring to override.

## Consequences

- Same-message concurrency-safe calls overlap; the three-Agent case launches all three before any finishes, and the timeline in the UI becomes truthful.
- Exposed: a concurrency-safe call now runs beside a sibling `Agent` (e.g. a trailing `Read` starts immediately instead of waiting behind the Agent). The interrupted-Agent e2e now uses an exclusive `Bash` as its abandoned trailing call.
- Result frames for out-of-order parallel completion wait for the contiguous prefix (DSH's ordered-commit latency trade-off); persistence, live frames and the next request remain model-ordered.
- A permission interrupt now drains already-started siblings before the turn settles instead of leaving them running until the turn unwinds.
- PostToolUse hooks for parallel calls may run concurrently (command/http capped at 12 by the hook engine; prompt/agent serial); their feedback text is still ordered by model order.
- No persisted-format, wire, or UI change; `isConcurrencySafe` is scheduling metadata and never reaches the model-facing schema (the scheduler reads the definition directly).

## Testing

`tool-batch.test.ts` pins the scheduler (overlap + ordered commit, pool cap + rolling refill, exclusive barrier, reclassification, abort drain/skip, prepare stop, failure drain, fail-closed classifier). `loop.test.ts` pins runTurn-level parallelism, ordering, permission order, denial, interrupt, abort, hook-context order and the `maxParallelToolCalls: 1` serial fallback. `tools/concurrency.test.ts` plus `subagent.test.ts`/`monitor.test.ts`/`skill.test.ts` pin the declared parallel/exclusive sets. `e2e-subagent.test.ts` runs two foreground Agents from one assistant message through SessionManager and asserts overlap and model-ordered parent `tool_result` frames.

## Related

- [Unified native background task ownership](2026-11-11-native-background-tasks.md) — `backgroundable` detach/ack semantics stay unchanged inside the scheduler's dispatch stage.
