# Agent Note: Native unsigned-thinking retention (DSH semantics)

Status: implemented

## Problem

Native-provider sessions on gateway models (Mify `tongyi/qwen4-max`) stopped
thinking almost entirely: session `2a7408eb` made 223 tool calls with only 7
reasoning blocks, the longest run 206 consecutive tool calls with zero thinking.
The same model through the claude provider (CLI) thought on ~100% of tool rounds
(session `c612e1e3`: 304/305).

Root cause, proven by replaying the real session history to the gateway:

- The gateway model decides whether to think by **mimicking its own history**.
  The same history with prior assistant thinking blocks kept → the model thinks
  this round; with them stripped → it does not, **even when the request carries
  `thinking:{type:'enabled',budget_tokens:8000}`**. The thinking field, effort,
  and beta headers are not the deciding factor on this gateway — the presence of
  thinking blocks in history is.
- The gateway **accepts unsigned thinking blocks** as input (the CLI sends them
  verbatim, all 200). "The API rejects unsigned thinking on replay" is true only
  for the first-party Anthropic API, not for this gateway.
- Native's `isRetainedThinkingBlock` (vocabulary/types.ts) required a non-empty
  `signature` to keep a reasoning block, and both the model-history rebuild
  (`session-log/replay.ts` `historyFromEvents`) and the wire projection
  (`wire/wire-projection.ts`) filtered with it. Gateway thinking arrives with
  `signature:''`, so native stripped every thought from history. Once a round
  produced no thinking, history held no thinking example, and the model mimicked
  that — a self-reinforcing no-thinking spiral. The CLI keeps unsigned thinking,
  so its history self-reinforces the opposite way.

## Decision

Adopt DSH's retention semantics (`deepseek-harness`
`packages/llm/llm-deepseek/src/serialize.ts` `assistant()` + `replay.ts`):
**reasoning TEXT always survives into model history and the wire request; the
signature is optional verification metadata, never a retention condition.**

`isRetainedThinkingBlock` now returns `true` for every `reasoning` / `thinking`
block regardless of signature; only an **empty redacted payload** (no text, no
data — nothing to replay) is still dropped. The wire projection already omitted
an absent/empty `signature` FIELD (not the block); that omission is unchanged and
is now the sole signature handling. Signed thinking and non-empty redacted
thinking are retained exactly as before.

This is a retention-policy change only. Grouping, compact floor, sidechain skip,
supplement dedup, and tool-result handling are untouched. The predicate stays in
the core vocabulary (both replay and the wire adapter consume the one copy); the
[reasoning-signature decoupling](../../proposed/architecture/2026-11-23-native-reasoning-signature-decoupling.md)
proposal still owns moving the signature FIELD itself adapter-side.

## Alternatives considered

**Keep stripping unsigned thinking; send `thinking:enabled` to force thought.**
Rejected by experiment: on this gateway an explicit enabled budget does NOT make
the model think when history holds no thinking example. The field is not the
lever; history is.

**Gate retention on first-party vs gateway (strip unsigned only for Anthropic).**
Rejected: it adds a provider-shaped conditional to the core vocabulary for a
distinction the gateway does not actually enforce, and DSH — proven across
DeepSeek/Anthropic/Gemini routes — keeps reasoning text unconditionally. The
simpler, provider-neutral rule is also the correct one.

**Strip only the signature, keep the text, but drop the block when unsigned.**
This was the status quo and is the defect: dropping the block removes the
in-context thinking example the model mimics.

## Consequences

- Gateway models now see their own prior thinking and continue thinking, matching
  the CLI's ~100% rate on code tasks. Existing sessions resume with their
  unsigned thinking restored to history (the durable log always kept the text;
  only the replay/wire filter dropped it).
- First-party Anthropic replay: unsigned thinking is now sent where it previously
  was stripped. The first-party API may reject unsigned thinking on a follow-up;
  this trade is accepted because the shipped deployment target is the gateway,
  and DSH ships the same unconditional retention. If a first-party rejection is
  observed, the fix belongs adapter-side (the wire filter), not in the core
  retention rule.
- The wire-projection round-trip pin gained a `dropEmptySignatures` normalizer
  scoped to `type:'thinking'` objects: the frozen legacy oracle passes
  `signature:''` through verbatim while the neutral path omits the field — one
  deliberate, commented divergence.

What pins it: `vocabulary/types.test.ts`, `loop.test.ts`,
`session-log/replay.test.ts`, and `wire/wire-projection.test.ts` all assert
unsigned retention (block kept, signature field omitted) and empty-redacted drop.

## Related

- [Provider seam neutralization](../architecture/2026-11-18-provider-seam-neutralization.md) — the wire adapter whose retention filter this changes.
- [Native reasoning-signature provider decoupling](../../proposed/architecture/2026-11-23-native-reasoning-signature-decoupling.md) — the proposed move of the signature FIELD adapter-side; this note changes the retention RULE, that note owns the field's location.