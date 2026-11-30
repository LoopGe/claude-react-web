# Agent Note: Steering bypasses slash invocations

Status: implemented

## Problem

A slash invocation sent into a live turn after steering admission opens
(`steeringOpen`, flipped when the prompt is durable + consumed) was steered:
`trySteerMessage` gated on content SHAPE only (`isSteerableUserText` — string
or text-only blocks), and the mid-run steering spec's "纯文本" definition
never considered slash forms. A steered supplement injects LITERAL text at a
tool-hook boundary; the provider's TURN-START interception/expansion never
runs on it. So `/compact 保留…` reached the model as prose guidance and no
compaction fired; the same held for builtin/custom commands, skill bodies and
MCP prompts (the model saw unexpanded `/name args`). The existing
queued-behind-a-live-turn e2e passed only because it raced the second send in
before admission opened.

## Decision

`isSlashInvocation(text)` in `shared/skills.ts` — the slash grammar compiled
from the single-owned `CANONICAL_SKILL_NAME_SOURCE` — gates `trySteerMessage`
before `enqueueSupplement`. A match returns false, taking the existing
transparent normal-queue fallback: the prompt is queued-not-published (T7b)
and materializes at the turn terminal, where the provider's turn-start path
owns interception/expansion. One routing decision point in the manager, both
providers.

The gate is grammar-only, no catalog lookup: an unknown `/name` also queues
(the turn-start path passes it through as ordinary text). Slash-shaped prose
is ambiguous; queueing it is the conservative reading, and normal prose is
unaffected.

Recognition is equivalent to native's turn-start set for text-only content:
native reads the FIRST text block (`invocationTextOf`), the gate reads the
newline-joined text (`userTextOf`), and a first-block match always survives
joining — the appended `\n…` lands in the permissive argument tail
(`\s+[\s\S]*`). Argument EXTRACTION remains the turn-start path's first-block
contract (see Consequences).

On claude the gate covers the grammar-matching forms; the CLI's supplement
injection is `additionalContext`, not a prompt, so slash text never expands
there either — queueing is strictly better than literal injection.

## Alternatives considered

- **A `/compact`-only special case.** Rejected: every slash form has the same
  root cause (turn-start expansion skipped); a compact-only guard would leave
  commands/skills/MCP prompts injecting unexpanded literals.
- **Provider-side `enqueueSupplement` admission rejection.** Rejected: it
  duplicates the grammar per provider and moves the routing decision out of
  the manager, which owns the steer/queue choice for both providers.
- **A catalog-aware gate.** Rejected: the manager is provider-agnostic and
  the catalog lives in the provider; grammar-first matches the repo's
  mention design (any `@non-space` token is a mention, no existence check).

## Consequences

- **Multi-text-block argument extraction is unchanged (pre-existing).** A
  two-block send `[{text:'/compact'},{text:'keep X'}]` queues correctly, but
  native's control turn reads the first block only — compaction runs without
  the second block's focus text, exactly as for an idle send. Unifying
  extraction with the gate's joined view is a turn-start contract change,
  not a steering fix.
- **The invocation wrapper regex is compiled in three places**
  (`native-session.ts` `SKILL_COMMAND_RE`, `session-log/fork.ts`,
  `shared/skills.ts` `SLASH_INVOCATION`). The name SOURCE is single-owned;
  consolidating the wrapper into one shared export is a deferred cleanup —
  it touches files under concurrent edit, and the gate compiles from the
  shared source already.
- No client change: there is no composer steer-prediction badge; bubble
  state follows the broadcast stamp, which now reads queued for slash sends.

## Testing

`shared/skills.test.ts` pins the recognizer grammar (args, case, colon
segments, CJK-led rejection, paths, leading space, bare `/`).
`server/session-manager-steering.test.ts` pins the routing: mid-turn slash
text never calls `enqueueSupplement`, carries no `steeredAt`, and takes the
queued-not-published path (`enqueueUserMessage` count pinned, ledger uuid
present). `server/providers/native/e2e-slash.test.ts` opens steering
admission DETERMINISTICALLY (waits for the first prompt's `consumedAt` while
the streamer is gated), then sends `/compact 保留 API 决策`: it queues, the
control turn compacts with the focus instructions reaching the summarizer,
and the ring entry carries no `steeredAt`.

## Related

- [Native compact focus instructions](../feature/2026-11-30-native-compact-focus-instructions.md)
  — its Deferred mid-turn steering item is resolved here.
- [Native slash surface](../feature/2026-11-26-native-slash-surface.md) —
  owns the turn-start interception order the gate restores ownership to.
- `docs/superpowers/specs/2026-10-14-mid-run-steering-design.md` — the
  "纯文本" admission definition this gate amends (shape ∧ not-slash).