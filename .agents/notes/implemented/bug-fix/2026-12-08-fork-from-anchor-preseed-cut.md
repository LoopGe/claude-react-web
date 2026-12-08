# Agent Note: Fork-from-anchor cuts the client-visible pre-seed

Status: implemented

## Problem

The turn-tail "Fork from here" button (`resumeSessionAt` = the clicked turn's last assistant uuid) produced forks that all looked identical: every fork showed the source's entire conversation, no matter which turn was clicked. The provider half was correct — `buildForkSeed` cuts the native log at the anchor, so the model's next request carried only the retained prefix. The manager half was not: `doFork` pre-seeded the fork's seq store / in-memory ring via `preseedForkTranscript(forkId, sourceId, { seed: opts?.historySeed })`, and only `discard()` passed a seed. Every other fork let `composeTranscriptEntries(sourceId)` compose the source's FULL renderable transcript. `getTranscriptWindow` and the WS history replay both serve that pre-seed, so the UI kept the turns after the clicked anchor while the model had already dropped them. The crash-recovery `forkFromLastSafe` fork had the same defect: its panel still showed the poisonous trailing turn it was forking away from.

## Decision

`doFork` composes the same cut-at-anchor seed `discard()` uses whenever `resumeSessionAt` is set and the caller passed no explicit seed, then hands it to `preseedForkTranscript` (which feeds both the seq store and the spawn `historySeed`). The former `composeDiscardSeed` is now `composeCutSeed` — one truncation path for in-place discard and for forks that keep the source — keeping the anchor turn, its own result frame (from `resultFrameStore`), and dropping every later turn.

The composition is best-effort: when the anchor cannot be placed in the manager transcript (a stale sidecar, a non-renderable frame, the unit double's synthetic anchors), the fork logs a warning and falls back to the full pre-seed. Cut validity stays the provider's call — `buildForkSeed` throws `fork-boundary` for a uuid its log does not carry — so the manager never becomes a second, stricter gate on which forks are legal. `preseedForkTranscript` already has the same degrade-don't-fail posture for compose errors.

## Alternatives considered

**Truncate in the client after loading the fork.** Wrong layer: the server would keep shipping the discarded future over REST and WS, search/export/context surfaces would still see it, and a restart would change the transcript.

**Read a prefix from the provider log (`readHistoryForReconcile` with a new `beforeUuid`).** The provider readers only expose a suffix (`afterUuid`). Adding a prefix mode would duplicate the cut semantics (result-frame merge, steer splice, subagent backfill) that the manager's seq store already owns, and would still need the discard-proven result-frame handling.

**Fail the fork when the manager transcript cannot place the anchor.** Rejected: the provider is the authority on cut validity, and unit doubles / stale sidecars would turn a pre-seed accelerator into a hard new refusal. Falls back and lets the provider decide.

## Consequences

A fork now visibly ends at the clicked turn, and the crash-recovery fork hides the trailing turn it drops, matching what the model retains. The fork's seq-store pre-seed and live ring agree, so the panel does not change shape on restart. Cost: fork-from-anchor now reconciles the source transcript once (the same work `discard()` already paid), and `preseedForkTranscript` errors degrade to an empty seed as before. The inherited result-frame sidecar is not copied to plain forks (pre-existing behavior); the anchor result rides the pre-seeded seq sidecar.

`server/providers/native/e2e-persistence.test.ts` pins the behavior: forking at turn 1 of a two-turn session exposes turn 1 in `getTranscriptWindow` and the live ring, and never turn 2.