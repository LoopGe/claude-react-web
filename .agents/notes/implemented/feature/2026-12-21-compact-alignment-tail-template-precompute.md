# Agent Note: Compact alignment — tool-aware summary input, structured checkpoint, retained recent tail, background precompute

Status: implemented

## Problem

CRW's in-place compaction summarized a capped, tool-less transcript: every user/assistant line was cut to 500 characters, the whole input to 12k characters, tool calls/results/errors were omitted, and the summary prompt was free prose with no output check. After compaction the model history was only `[context snapshot, summary]` — no verbatim recent messages survived, so exact recent code, tool output and errors were lost. All summary latency also sat on the user's critical path (post-settle, pre-send, mid-turn round boundary), and the approach drifted from the sibling implementation studied at `D:\codes\opencode` (checkpoint summary + kept tail, structured template, cache-aware background precompute, provider-native compaction).

## Decision

Align the four high-value pieces while keeping CRW's existing seams (PreCompact/PostCompact/SessionStart hooks, `/handoff`, attachment hydration, language handling, `stop_reason` truncation protection, retain-history UI):

1. **Tool-aware summary input** (`server/compact-text.ts`): a compact-specific serializer renders user/assistant text, `tool_use` inputs, `tool_result`/error outputs and media references (image mime, file upload id/name) with per-part clipping (2000 chars) and a graded exchange-shrink ladder under a CJK-aware 24k-token budget (shared estimator in `shared/token-estimate.ts`). Prior summary text is preserved in full; the previous `<recent-context>` rides as the oldest exchange. Reassembled instruction/context sources (`agent-instructions`, `skill-catalog`, `connector-context`, and the `context` snapshot source tagged on replayed `session/context` messages; sidechains are absent from history) are skipped; the adapter tags each projected message with `compactSourceKind`. `recap.ts` stays unchanged for the away recap.
2. **Structured checkpoint** (`server/compact-summary.ts`): fixed headings (Objective / Requirements / Decisions / Work State / Next Move / Relevant Files / Important Context), terse-bullet rules, update/consolidate prompt when a previous checkpoint exists, and heading validation — one NUDGE retry on a template miss, then fail-open. Truncation still retries once 8192 → 16384, then fails open.
3. **Retained recent tail** (`session/compact` `recent` field): `selectCompactTail` keeps the newest whole messages within `nativeAutoCompactKeepTokens` (default 15000) as a `<recent-context>` block. The summarizer only sees the prefix before the tail; `compactInPlace` persists `recent` and splices `[context, summary, recent?]`. Replay (`activeEpochEntries`/`historyFromEvents`) emits the same third checkpoint floor message with source part `recent`; context usage prices it under the compaction bucket (`contextItem.compactionRecent`). When the whole span fits the keep budget, everything is summarized and no tail is kept.
4. **Background precompute** (`SessionManager`): when an idle session is within `nativeAutoCompactPrecomputeLeadTokens` (default 40000, capped at half the threshold) of `nativeAutoCompactThreshold`, the manager summarizes the prefix in the background and holds it (never applied). Auto/manual/overflow compaction consumes it if the prefix fingerprint matches, no focus/PreCompact instructions are present, and the current tail is at most 40% of the compact budget; otherwise it falls back to synchronous summarization. Consecutive failures cap at 2 (reset by a successful precompute or a landed compact); clear/delete/unload/respawn cancel it. `nativeAutoCompactBackground` (default true) gates it.

Configuration added: `nativeAutoCompactKeepTokens`, `nativeAutoCompactBackground`, `nativeAutoCompactPrecomputeLeadTokens` (documented in `CONFIG.md`).

## Alternatives considered

**keepID reference for the kept tail (opencode's later design).** Storing a message id and rebuilding the tail from pre-compact rows at read time saves event bytes but requires replay to look behind the compact floor, a fork-time ID remap, and tolerates revert-deleted rows. CRW's replay floors strictly after the last compact and forks copy events verbatim, so a snapshot `recent` string is simpler, fork-safe, and naturally degrades to "no tail" on older logs/builds.

**Sending the unchanged main conversation to reuse prompt cache.** opencode's summary request reuses the main request's cached prefix, which makes background summaries cheap. CRW compaction is an auxiliary call with its own model/profile (`auxTargetFor`), different system prompt, and no tool definitions; reusing the main prefix would entangle compaction with the primary request pipeline and model selection for little benefit at our refresh rate. Left out explicitly.

**Provider-native compaction (OpenAI Responses `/responses/compact`, xAI, Azure) and opencode's overflow shrink ladder.** The former is provider-specific and conflicts with CRW's single provider-neutral summary path. The latter is only needed when the summary input can overflow; the new transcript has a fixed 24k-token budget and `deliver`-style shrinking is not required. Both are documented gaps, not parity debt.

**Idle TTL summaries.** opencode's `idle_compaction` (default off) prepares summaries near cache expiry for cold resume. CRW's precompute covers the near-threshold live case; an idle timer adds a second scheduling state and cost path without a current product need.

**Keeping the latest exchange when the whole span fits within keep.** Tested and dropped: CRW's compact input can contain synthetic/skill projections where "latest task input" is ambiguous, and small-conversation summaries are fine without a tail. The tail only activates once the conversation exceeds the keep budget.

## Consequences

- Summary calls now read a richer (up to ~24k-token) transcript and background precompute spends auxiliary tokens even if the summary is never used; `nativeAutoCompactBackground` and the lead setting bound that cost.
- `session/compact` events grow by the kept tail (~15k tokens by default). Older builds ignore `recent` and lose the tail rather than crashing.
- Compaction now depends on the new `compact-text.ts` grammar; summary input tests pin tool calls/results/errors, clipping, CJK budgeting and tail selection.
- The NUDGE path makes an unmatched summary fail open after two calls instead of persisting malformed prose; truncation protection is unchanged.
- Precompute reuse is prefix-fingerprint exact: any change to the summarized prefix falls back to a fresh summary, and mid-turn compaction only reuses a replay-based summary when the live span starts identically.
- Precompute is cancelled on clear/delete/unload/respawn; focused manual compact never reuses it.

## Related

- [Compact summary truncation](../bug-fix/2026-12-18-compact-summary-truncation.md) — the stop-reason retry/fail-open contract retained by the new template path.
- [Native mid-turn compaction](../feature/2026-12-16-native-mid-turn-compaction.md) — the round-boundary pressure/overflow path that now consumes precomputed summaries.
- [Native compact focus instructions](../feature/2026-11-30-native-compact-focus-instructions.md) — focus/PreCompact instructions, which deliberately disable precompute reuse.
- [Native pin-aware auto-compact](../feature/2026-11-25-native-pin-aware-auto-compact.md) — the threshold policy precompute measures against.
