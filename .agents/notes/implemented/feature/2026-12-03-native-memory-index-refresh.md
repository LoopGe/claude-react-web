# Agent Note: Auto-memory index refresh at the main-turn head

Status: implemented

## Problem

The native auto-memory index snapshot was loaded only at the spawn/settings seed
(`seedAutoMemoryRoots`), and the per-turn `# Memory` section re-read that
snapshot. A memory saved mid-session (the model writing `MEMORY.md`, or dream
consolidating) therefore stayed invisible until the NEXT session — the model
could not see the index it had just changed, and dream's edits only surfaced on
a fresh spawn. The 2026-12-03 design review called this out (§13.3), together
with the recall prefilter and the missing memory-audit surface.

## Decision

Superseded by [auto-memory as a bundled App Plugin](../architecture/2026-12-18-auto-memory-as-plugin.md): the index refresh now lives in the bundled `memory` App Plugin (`plugins/memory/`), behind the host's neutral memory-loop seam.

`NativeSession.refreshAutoMemorySnapshot()` runs at the head of every main user
turn (top of `runMemoryRecall`, which is already gated to main user turns — wake
/ compact-control / subagent paths never reach it). It reads `MEMORY.md` through
the existing bounded `readIndex` port and swaps the snapshot only when the bytes
differ:

- **Changed bytes** → new snapshot, the next request's `# Memory` section carries
  the new index (one prompt-cache miss; accepted because a memory write is a
  low-frequency, user-visible learning moment).
- **Unchanged bytes** → the snapshot object is kept, so the rendered system
  prefix stays byte-identical and the cache survives.
- **Concurrent settings change** → the settings path resolves and stores its own
  snapshot synchronously; the refresh re-checks `resolvedMemoryRoots` identity
  after the read and drops its stale result.
- **Read failure** → `log.warn` and keep the previous snapshot; never throws into
  the user turn.

## Alternatives considered

- A durable message-tail carrier of the index (the 11-28 spec's D2 sketch) —
  rejected: it needs a new injection path and no message-tail segment exists in
  the native core.
- A supplement delta alongside the full index — rejected: two sources of truth
  for the index make the transcript noisy and drift-prone.

## Consequences

- One extra bounded `MEMORY.md` read per main user turn. The snapshot object is
  reused when bytes are unchanged, so the rendered system prefix stays
  byte-identical and prompt cache survives.
- A changed index costs one prompt-cache miss on the next request; accepted
  because a memory write is a low-frequency, user-visible learning moment.
- A failed read leaves the previous snapshot active, so the turn degrades to the
  last known index instead of failing or silently dropping memory context.

## Files

- `server/providers/native/native-session.ts` — `refreshAutoMemorySnapshot`, the
  call in `runMemoryRecall`, and the updated snapshot/section comments.
- `server/providers/native/native-session.test.ts` — the old "does NOT change
  next turn" test is inverted; a new test pins byte-identical output when the
  index is unchanged.
- `docs/superpowers/specs/2026-11-28-native-auto-memory-design.md` §D2 — carrier
  and refresh semantics.

## Verification

- `npx vitest run server/providers/native/native-session.test.ts -t "auto-memory prompt section"`
  — 10 passed.
- `npx vitest run server/providers/native/e2e-memory.test.ts` — 6/7 passed; the
  junction-override case fails identically on the pre-change baseline (verified
  by stashing this diff), so it is pre-existing/environmental, not caused by this
  change.
