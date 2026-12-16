# Agent Note: synthetic-user, command-output and memory-recall cards ride ToolCard

Status: implemented

## Problem

After the Monitor-event fold landed, three transcript cards still wore the
legacy `.msg` + uppercase-mono `.msg-header` shell while every tool-shaped
frame around them had moved to the ToolCard anatomy:

- the synthetic-user fallback in MessageView (label = the raw origin kind:
  `system` / `peer` / `channel` / …),
- `system/local_command_output` (`/usage`, `/voice`, …),
- `system/memory_recall` (auto-memory recall list).

Same complaint as the monitor card: off-style next to the tool family, and
the header label was the only cue separating them from prose.

## Decision

All three render through the shared `ToolCard` chrome (icon + title +
chips + copy, `hideStatus` — none carries a tool lifecycle):

- **Synthetic fallback** → `tool-card-synthetic`, `IconMessageCircle`,
  title = the origin kind verbatim (fail-visible: an unknown kind still
  names itself), Markdown body in `.synthetic-message-body`.
- **Command output** → `tool-card-local-command`, `IconTerminal`, title
  "command output", copy-the-output action; the body keeps
  `.local-command-output-body`'s readable (non-mono) Markdown sizing.
  These system frames are not search-indexed, so no search props are
  threaded (a first cut added them; review flagged the plumbing as
  unreachable and it was removed).
- **Memory recall** → `tool-card-memory-recall`, `IconBrain`, title
  "Recalled from memory", the mode (`selected files` / `synthesized`)
  rides a `pill tool-chip`; entry list and hover cards were unchanged at
  the time (the list and toggle were later realigned — see
  [memory-recall list alignment](2026-12-03-memory-recall-list-alignment.md)).
  The per-entry scope badge composes `.pill` and keeps only
  color deltas (registered in pill-anatomy's T2 set). An empty recall
  renders header-only (children null), matching the old card.

The three `.msg` shells and their header rules are deleted; the shared
body padding rides one grouped rule in messages.css. The MACHINE band
note (2026-11-29-message-card-bands) is updated: these cards deliberately
trade the slate machine ground for the tool family's `--bg-elev` shell —
they are tool-shaped frames, and one anatomy with one ground beats a
per-frame band label. `message-bands.test.ts` no longer lists them.

## Alternatives considered

**Keep the `.msg` shell, restyle the header to look like ToolCard's.**
Rejected: a second header implementation is exactly the drift the pill /
card-button unifications exist to kill; the copy button, actions cluster
and container queries would all need copies.

**Fold these frames into ToolGroupCard too.** Out of scope: they are not
tool calls and carry no launch to attribute to; the monitor fold's
attribution machinery does not generalize to them. They stand alone, in
the family's anatomy.

## Consequences

- `.msg.memory-recall` / `.msg.local-command-output` selectors are gone;
  tests key on `.tool-card-memory-recall` / `.tool-card-local-command`.
- The neutral fallback no longer renders `.msg.tool-result`, so the
  orphan-tool-result band keeps only genuine result frames.
- Search: unchanged — these system frames were never indexed and no
  search props are threaded. The synthetic fallback keeps its existing
  `searchQuery`/`activeMatchInItem` marks path.

> Follow-up (2026-12-16): memory-recall mode and the other ToolCard chips became two-line subtitles and the card header moved to the tile anatomy — see
> [Unified transcript card anatomy](2026-12-16-card-visual-unification.md).
