# Agent Note: Post-compact context usage refresh

Status: implemented

## Problem

In-place compaction (`runInPlaceCompact`) clears the session's cached
`lastContextUsage` so a turn that settles without a fresh usage payload
cannot re-trigger auto-compact on the stale pre-compact high. That snapshot
also carried the `maxTokens`/`model` window that the pump's mid-turn
assistant derivation (`liteContextUsageFromAssistant`) requires; without it,
assistant frames after the compact were silently refused and no snapshot was
broadcast. The ContextBar therefore stayed frozen at the pre-compact
reading for the rest of the turn (a manual `/compact` followed by a long
turn held 930k/1M = 93%, while the REST breakdown showed the real ~20%),
and the freeze could outlast an error or interrupted turn because the pump's
turn-end reconcile probe is skipped on error results.

## Decision

After clearing `lastContextUsage` and appending the compact frames,
`SessionManager.runInPlaceCompact` immediately fires the existing
fire-and-forget reconcile probe (`reconcileContextUsage`). Every compaction
path sharing `runInPlaceCompact` gets this refresh: idle post-settle
auto-compact, the pre-send auto-compact trigger (`autoCompactBeforeSend` →
`maybeAutoCompact`), manual `/compact`, and mid-turn `compactDuringTurn`.

The provider's `getContextUsage()` answer becomes the new cached snapshot:
native prices its post-compact fixed sections + history and reports
`measuredTotalTokens: 0`, so the auto-compact pressure gate (which reads
the measured lens) still refuses the priced post-compact total while the
ContextBar refreshes immediately and `maxTokens`/`model` are restored for
subsequent mid-turn assistant-frame updates. The probe is safe mid-turn:
the reconcile path has no mid-turn skip, and its staleness guard re-arms if
a newer snapshot lands while it is in flight.

## Alternatives considered

**Keep the stale snapshot with `measuredTotalTokens: 0`.** Rejected: the
auto-compact gate would be satisfied and the first post-compact assistant
frame would refresh the bar, but the bar (and every newly attached tab)
would keep showing the pre-compact high after compaction until the next
model response.

**Seed synchronously with a zeroed snapshot.** Rejected: fabricating a
0 / window reading misrepresents the post-compact context (the fixed
sections and summary still occupy space) and still leaves the bar stale
until the next response; the provider is the authority for the priced
total.

**Teach `liteContextUsageFromAssistant` to derive without a cached
snapshot.** Rejected: the pump has no context-window source of its own
(native assistant frames carry no window), so the cached snapshot or an
equivalent fact carrier is required; re-probing reuses the existing single
authority.

## Consequences

- Non-compacting paths are unchanged; the probe runs only after a compact
  lands and is fire-and-forget (a probe failure or timeout leaves the
  cache empty until the next successful result's reconcile, as before).
- Tests that count `getContextUsage` calls around compaction now see the
  extra post-compact probe.
- Related: [native mid-turn compaction](../feature/2026-12-16-native-mid-turn-compaction.md),
  [native compact local-command result](2026-11-30-native-compact-local-command-result.md),
  [context bar aggregate wire oscillation](2026-11-20-context-bar-aggregate-wire-oscillation.md),
  [native priced pre-turn context total](2026-11-28-native-priced-preturn-context-total.md).
