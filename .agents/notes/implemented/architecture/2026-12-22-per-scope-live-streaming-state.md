# Agent Note: Per-scope live streaming state for sidechain threads

Status: implemented

## Problem

The client session store kept one live-streaming state on the mirror —
`liveTurn`, `draft`, `thinkingDraft`, `frozenDrafts`, `draftRowKeys` and their
sequences — shared by the main transcript and every sidechain thread (subagent,
workflow child, forked skill). Sidechain `stream_event` frames were only tagged
`sidechain: true` so finalize-time pruning would leave them alone: they could
still flip the main phase, never produced a draft of their own, and every view
that mounted a live `MessageList` read the same draft. A disk-transcript dialog
(`SubagentTranscriptBody`) mounted the parent store with no parent filter, so
the parent's main draft leaked into it, while a running subagent's own stream
text was never shown; `SubagentConversationBody` and `WorkflowOverlay` had no
draft for the thread they were displaying.

## Decision

- `ServerMirror.liveScopes` is a `ReadonlyMap<LiveScope, LiveScopeState>`, keyed
  `main` or `agent:<toolUseId>`; `liveScopeOf(message)` derives the scope from
  `parent_tool_use_id`. Every live field (`liveTurn`, `draft`/`draftSeq`,
  `thinkingDraft`/`thinkingSeq`, `frozenDrafts`, `draftRowKeys`) lives on the
  scope. Draft keys namespace as `<scope>:draft:<seq>` /
  `<scope>:thinking:<seq>` while main keeps the legacy `draft:<seq>` /
  `thinking:<seq>` keys.
- Stream accumulation (`updateLiveTurnMirror`), the 80 ms fold
  (`flushLiveTurn`), finalized-text pruning (`pruneFinalizedLiveTurnText`),
  draft supersede (`supersedeFinalizedDrafts`) and the main-turn result freeze
  (`finishMainTurnForResult`) all operate on one scope. `streamingContent` and
  `activePhase` remain main-scope projections.
- Transcript views subscribe through
  `useLiveScopeField(storeId, scope, field)`. `SessionMessageList` passes
  `main`; `SubagentConversationBody`, `SubagentTranscriptBody` and
  `WorkflowOverlay` pass `agent:<toolUseId>`. `MessageList` no longer infers
  draft ownership from `sessionId` — live state requires the explicit
  `(liveStoreId, liveScope)` pair, so static/search previews and disk views
  cannot pick up another scope's draft. `dockQueued` gates queued-prompt
  empty-state suppression to the main transcript only.
- Sidechain scopes settle when their owning record (`ActiveSubagent`, workflow
  or workflow child, skill) reaches a terminal or dismissed status:
  `settleLiveScope` freezes residual text as a tail-placed `FrozenDraft`
  (`placement: 'tail'`; sidechain scopes have no `result` frame to anchor to),
  clears the live fields and closes the scope. Settled/dismissed scopes ignore
  late `stream_event` frames (a dismissed async subagent keeps streaming), and
  a finalized assistant frame salvages the unanchored tail half-card by
  dropping it and aliasing the frame uuid to the draft key. Background/pending
  owners stay live across the main turn's `result`. `reconcileLiveScopes`
  settles terminal/dismissed owners; unknown owners are never settled.
  Reopening a closed scope is explicit: when TASKS_SNAPSHOT rescues an existing
  record from terminal to active, `rescuedLiveOwnerIds` + `reopenLiveScopes`
  fold the frozen tail back into the live draft so continuation stays one row.
  `TASKS_SNAPSHOT`, `DISMISS_SUBAGENT`, `applyMessage` (before `trimFront`,
  since the trim drops settled records whose owner left the window), replay
  rebuilds and `rebuildIndexesFromMessages` run reconciliation.
  `SESSION_TERMINATED` drops all scopes; hard eviction (`evictMessages`) drops
  the scopes of owner records it prunes.
- `SessionSnapshot.liveScopes` projects each scope to a `LiveScopeSnapshot`
  memoized by `LiveScopeState` identity, so an unrelated dispatch or another
  scope's flush keeps the entry reference-stable for row-layer subscribers.

## Alternatives considered

**Keep the `sidechain: true` tag and add a parallel sidechain draft slot.**
Rejected: main and sidechain still share one accumulator and phase; every
future live-transcript feature would need sidechain branches, and the leak is
structural — a disk-transcript view cannot tell whose draft it is reading.

**Gate drafts on `parentToolUseIdFilter` instead of an explicit live scope.**
Rejected: the filter is a view-time row filter over the main item list; a
subagent view needs to read a different scope's draft, and the disk transcript
renders the parent store with no sidechain items to filter against.

**Settle sidechain scopes only when the session terminates.** Rejected: a
finished or dismissed subagent's live accumulator would stay open forever and
late frames could reopen/duplicate rows.

## Consequences

- Every live assertion and mutation now touches one scope entry plus the map
  identity; `LIVE_TURN_FLUSH` still re-renders only the leaves because
  `useLiveScopeField` returns a single scope field and unrelated scopes keep
  their projected entry identity.
- Each sidechain tool-use scope persists for the session lifetime (its
  `frozenDrafts` and `draftRowKeys` are session-memory rows/aliases, like the
  main scope's); settled scopes are closed and inert rather than deleted,
  except hard-evicted owner records (retracted messages), whose scopes are
  dropped with them.
- Unknown sidechain owners are left untouched by reconciliation (never settled,
  never reopened) and may still open a scope from a stream frame, so a frame
  for an unindexed owner is never dropped prematurely. Reopening is restricted
  to owners whose existing record transitioned terminal → active in a
  TASKS_SNAPSHOT rescue; a historical record re-seeded by page-back cannot
  reopen a settled scope.
- Streaming sidechain text no longer feeds the Side Chat's
  `streamingContent` scroll signal; that signal is now explicitly main-scope
  only.

## Related

- [Inline is the only streaming render mode](../simplification/2026-11-20-inline-only-streaming.md)
  — the leaf-isolation contract and `streamingContent` origin this change
  scopes per thread.
- [Streaming thinking block](../feature/2026-11-23-thinking-stream-block.md)
  — the thinking draft/supersede rules now carried per scope.
