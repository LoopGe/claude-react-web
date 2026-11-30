# Agent Note: Native /compact focus instructions

Status: implemented

## Problem

The CLI's `/compact [instructions]` feeds the trailing text to its summarizer
as focus instructions — what to preserve when compressing — and its PreCompact
hook input carries that text as `custom_instructions` (research
`docs/research/2026-11-26-cli-hook-semantics.md` §13.3, dispatcher `TDe`).
Native's control interception matched the command name but discarded the
arguments, and the host's PreCompact payload hardcoded `custom_instructions:
null`. The [slash-surface note](2026-11-26-native-slash-surface.md) deferred
CLI focus parity as a separate feature; the summarizer's `customInstructions`
option and the hook-stdout merge comment already existed, fed only by
PreCompact exit-0 stdout.

## Decision

### Capture and transport

`compactControlInvocation` (native-session.ts) returns
`{ instructions?: string } | null`: the trimmed trailing arguments, or a
bare-`/compact` object with no `instructions` key; whitespace-only arguments
are none. The raw typed turn (arguments included) stays durable with no
instruction event — the arguments are summarizer input, not a prompt
expansion.

`requestCompact(instructions?: string)` carries them to the host. Both spawn
bindings record one request fact, `s.manualCompactRequest = { instructions }`
(runtime-only, never persisted); the post-settle trigger consumes and clears
it and calls `runManualCompact(s, request.instructions)`, which threads
`focusInstructions` through `runInPlaceCompact` to the summarizer. The auto
path passes nothing.

### Ryt merge and hook payload parity

`mergeCompactInstructions(user?, hook?)` in `compact-summary.ts` implements
the CLI's `Ryt` exactly: user text first, hook exit-0 stdout appended after a
single `\n`; an empty/absent side contributes nothing; neither side →
undefined. `runInPlaceCompact` passes the merged text as the summarizer's
`customInstructions` (the option's contract is now the merged instructions,
not hook stdout alone). The hook side is normalized to match: the engine's
PreCompact merge trims each hook's stdout before the join (CLI `TDe` maps
`.output.trim()`), so a whitespace-carrying hook cannot give the merge a
blank-line separator.

`preCompactDispatch(s, trigger, customInstructions?)` sends
`custom_instructions: customInstructions ?? null` — the hook sees the user's
focus text before it can append its own. The auto path, a bare `/compact`,
and the REST `sm.compact` route (handoff / plugin-compact, no user-instruction
source) all keep `null`.

The builtin catalog row advertises `argumentHint: '[instructions]'`.

## Alternatives considered

- **A parallel `manualCompactInstructions` string beside the boolean flag.**
  Rejected: two fields with one lifecycle (set during the control turn,
  consumed and cleared together at the trigger) is one fact split in two; the
  request object owns it.
- **Inlining the merge at the call site.** Rejected: `Ryt` is a named CLI
  parity contract, and `compact-summary.ts` owns the instructions→prompt
  contract — the merge lives beside the option it feeds and is unit-pinnable.
- **Extending the REST `sm.compact` route with instructions.** Rejected: its
  callers (handoff, plugin idle-compact) have no user-instruction source; the
  focus text enters only through the native control action.
- **Passing focus instructions into the provider's `compactInPlace`.**
  Rejected: summarization is host-owned; the provider receives the finished
  summary, so its contract is unchanged.

## Consequences

- The auto path is unchanged: payload `null` (the hooks parity pin) and
  hook-only instructions (the compact-hooks exit-0 pin) both stand.
- The seven test factories mocking `compact-summary.js` spread
  `importOriginal` so the real merge helper survives; only the LLM round-trip
  is mocked.
- The durable `/compact` user event still replays into model history on
  resume — the slash-surface note's live≠replay deferred item is untouched;
  the recorded arguments do not change it.

## Deferred

- **Mid-turn `/compact` is steered as prose (pre-existing).** The control
  interception fires only at turn start; `isSteerableUserText` has no slash
  guard, so a `/compact` sent into a live turn after `steeringOpen` is
  injected as mid-run guidance and no compaction runs — with or without
  focus instructions. Verified in review; the steering-admission question
  (which slash forms bypass steering) is its own change.
- **One-shot request drop now carries typed text.** The slash-surface note's
  "one-shot manual request silently dropped when idle gating skips" deferred
  item stands; the dropped payload is now the user's focus instructions, not
  a bare flag.

## Testing

`server/compact-summary.test.ts` pins the Ryt merge (both sides ordered,
either side alone, empty-as-absent, neither → undefined).
`server/providers/native/hooks/engine.test.ts` pins the per-hook stdout trim
(whitespace-carrying PreCompact stdout → trimmed instructions).
`server/providers/native/hooks/compact-hooks.test.ts` pins the manual seam:
focus instructions reach the hook payload and merge ahead of hook stdout;
without focus instructions the payload stays `null` and the summary hook-only.
`server/providers/native/e2e-slash.test.ts` pins the capture (CJK arguments,
whitespace-only → undefined, case-insensitive name keeps arguments, raw turn
durable) and the full chain — typed `/compact 保留 API 决策` through the real
SessionManager post-settle trigger to the summarizer's `customInstructions`.

## Related

- [Native slash surface](2026-11-26-native-slash-surface.md) — owns the
  control-action lifecycle; its deferred focus-parity item is resolved here.
- [Native hook engine](2026-11-26-native-hook-engine.md) — PreCompact
  placement before summarization (RS §13.3).
- `docs/research/2026-11-26-cli-hook-semantics.md` §13.3 — `TDe` payload and
  `Ryt` merge, the CLI source of both parity contracts.