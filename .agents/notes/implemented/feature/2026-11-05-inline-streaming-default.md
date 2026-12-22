# Agent Note: Inline streaming render is the default

Status: implemented

## Problem

The live turn's text has two homes: the capped floating bubble in the
transcript's bottom stack (`overlay`) and a message card that grows in place at
the end of the transcript (`inline`). Inline shipped as an opt-in global
setting; the app's first-run default was the bubble.

## Decision

`DEFAULT_STREAMING_RENDER_MODE` is `'inline'`. A config that never persisted
`streamingRenderMode` renders the live turn as a growing transcript card;
`overlay` remains available through the Appearance switch and an explicit
`"streamingRenderMode": "overlay"` in `config.json`. The flip is a single
constant — both the server's shipped config and the client's
`DEFAULT_GLOBAL_PREFS` derive from it.

## Alternatives considered

**Keep the bubble as the default (status quo).** Rejected by an explicit product
decision: the inline growing card is the desired first-run experience. The
bubble stays one switch away for anyone who prefers the capped overlay.

**Change only the server's shipped config default, leaving the constant at
`'overlay'`.** Rejected: it splits the default across two sources of truth. The
constant is also the seam's fallback for a caller that omits `streamingMode`,
so that caller would keep the bubble while the app showed the card.

## Consequences

An existing config without the key changes appearance on upgrade; users who
prefer the bubble must turn the switch off once. An explicit persisted
`'overlay'` is still honored, so no migration is needed and the config-write
path is unchanged.

Note the flip reaches only configs that never persisted the key. The Appearance
tab's Save writes its whole staged slice, and `/config/full` always resolves the
mode from the server default, so a user who pressed Save at any point already
has `"streamingRenderMode": "overlay"` on disk and keeps the bubble. Overriding
that persisted value would silently undo a stored preference, so it is left
alone; the split is inherent to "save the whole slice", not to this flip.

Tests that pin overlay behavior now pass `streamingMode="overlay"` explicitly
instead of relying on the constant. A prop-fed transcript (no `sessionId`) used
to resolve to overlay because the inline draft card needed a session store to
grow; that fallback is gone with overlay. Live draft ownership has since moved
from a root-only gate to explicit per-scope live state (`liveStoreId` +
`liveScope`); see
[Per-scope live streaming state for sidechain threads](../architecture/2026-12-22-per-scope-live-streaming-state.md).

## Related

[Inline is the only streaming render mode](../simplification/2026-11-20-inline-only-streaming.md)
supersedes this decision: the setting and the overlay path are removed, so
inline is no longer a default among options but the only mode. The root-only
draft gate has since been replaced by explicit per-scope live state; the
prop-fed overlay fallback does not survive.