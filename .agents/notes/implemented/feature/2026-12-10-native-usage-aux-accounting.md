# Agent Note: native-only usage page + auxiliary-call accounting

Status: implemented

## Problem

The Session Settings Usage tab was still shaped around the Claude CLI /
claude.ai subscription:

- The Account section rendered a locked note on every native session
  (`supportsAccountInfo: false`), and the whole `/sessions/:id/account` route,
  provider capability, shared shape and i18n copy existed only to say "not
  supported".
- Plan rate limits were equally dead: the native provider always reported
  `rate_limits_available: false`.
- The per-model table carried a cost column and a thinking column that the
  Anthropic Messages API cannot fill (native has no pricing table and does not
  report thinking tokens separately), plus a large `$—` readout.

At the same time the page showed only the MAIN conversation's totals. The
app's auxiliary LLM calls — session recap, turn-end prompt suggestions, title
generation, memory recall, web-fetch extraction, prompt/agent hooks, dream
consolidation, compaction summaries, commit messages, permission-classifier
verdicts and plugin AI — spent real tokens that were either discarded
(`callAnthropicMessages` returned text only) or explicitly excluded from
session usage (the suggestion fork's comment said "never touches session
usage").

## Decision

1. **Delete the Claude-only surfaces outright.** The Account section, plan
   rate-limit meters, subscription badge, cost/thinking columns and the `$—`
   readout are gone. So are their plumbing: `shared/account-info.ts`, the
   `/sessions/:id/account` route, `SessionManager.accountInfo()`, the provider
   `accountInfo()` method and `supportsAccountInfo` capability,
   `SessionInfo.accountInfoSupported`, and the rate-limit/cost fields of the
   usage wire shape. Native-only means no compatibility shim is needed.
2. **One auxiliary usage tracker.** `server/aux-usage.ts` owns an in-memory
   `AuxUsageTracker` per `SessionManager`: `(session, caller) → calls + input +
   output + cache read/write + models`. It is host state, never module-global,
   so tests and multiple managers stay isolated.
3. **Capture at the boundary.** `callAnthropicMessages` accepts an
   `onUsage(reading, model)` sink: the JSON path reads the response `usage`;
   the SSE path merges `message_start.message.usage` with `message_delta.usage`
   and reports what it witnessed even when the stream later aborts (the
   upstream billed it). The native core gets the same data through a new
   `NativeAuxUsagePort` (and `onUsage` on `NativeAuxLlmPort` for title /
   memory / web fetch); multi-round runners (agent hooks, dream) report their
   `TurnStats` round count and accumulated usage.
4. **All callers, one table.** The `/usage` route returns
   `{ session: { model_usage }, auxiliary: { [caller]: entry } }`.
   `SessionManager.usage` merges the tracker snapshot next to the provider
   payload; the provider's `getUsage` stays main-conversation-only, so the
   suggestion fork's prefix cache read is counted exactly once, in the
   auxiliary bucket. The panel renders callers in a fixed order and hides
   zero-call rows.
5. **Tokens, not dollars.** There is no pricing table, so the auxiliary table
   shows request counts and tokens only. Adding money would require a
   user-editable per-model price table — a separate feature, not a silent
   estimate.
6. **Live-only, not durable.** The Usage tab already only serves live
   sessions. Auxiliary counters restart with the process; the main per-model
   totals are still rebuilt from the durable session log on resume. Ordinary
   hibernate keeps the counters (the session lives on); delete/clear drops
   them.

## Alternatives considered

- **Provider-local counters merged in `getUsage`.** Rejected: recap, commit
  message, classifier and plugin AI run in the manager/host, not in the native
  core; two stores and two merge paths would drift.
- **Module-global tracker.** Rejected: per-manager isolation is the same
  reason the recap legacy shim moved away from module state.
- **Persisting auxiliary usage as a durable event.** Rejected for v1: the
  panel is a live-session read, and a new durable event means schema,
  migration and replay work for numbers that reset with the process anyway.
- **Pricing each model to show USD.** Rejected: gateways serve arbitrary
  model ids with no published price; an invented table would be worse than
  the honest token counts.
- **Only recap + prompt suggestions.** Rejected by user decision: the page
  should account for every auxiliary caller, so the tracker/capture seams cover
  all of them and new callers can reuse the same port.

## Consequences

- The Usage page has no account/plan/cost/thinking content left; the main
  table is model/in/out/cache with a totals row, and the auxiliary table is a
  separate bucket.
- Auxiliary counts are unavailable for sessions that were dormant across a
  server restart (main totals still recover from the log).
- The prompt-suggestion fork's cache-read number looks large; it is a cheap
  cache read of the main prefix, not new prompt tokens. The cache tooltip
  keeps the read/write split so this is visible.
- Structured runs (`POST /structured`) are session-less and intentionally not
  counted; subagent rounds remain part of the main by-model billing.
- The account half of the [native gating projection](2026-11-26-native-gating-projection.md)
  is superseded by this change; the gating note keeps the plugins/hooks/memory
  mechanics.