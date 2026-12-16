# Agent Note: the `!` bash-mode card rides the Bash tool card's ToolCard anatomy

Status: implemented

## Problem

The `!`/`!!` bash-mode synthetic message (BashMessage) was the last
tool-shaped transcript card outside the ToolCard family: a bespoke
`.bash-msg` shell with its own header row, `$` prompt styling, exit badge,
spinner and Stop button — visually adjacent to, but anatomically separate
from, the model's own Bash tool card (BashToolView). Two shells for the
same kind of content meant two sets of drift (the header's translucent
ground even needed its own opaque-mode override in glass.css).

## Decision

BashMessage renders through the SAME `ToolCard` chrome and the SAME
`tool-card-bash` semantic class as BashToolView, plus a `tool-card-bash-msg`
hook for the deltas:

- **Header**: terminal icon + `$ command` title (the `bash-tool-line` /
  `bash-tool-prompt` / `bash-tool-command` classes are shared verbatim) +
  copy-command action. The exit code rides a `.pill`-composed
  `bash-msg-exit ok|err` chip (color-only member) beside the SHARED
  ToolStatusBadge — running while in flight, done/failed from the exit
  code. timeout/interrupted still override the chip text.
- **Stop**: a ghost `.action-btn` member (`bash-msg-abort`) in the header
  actions cluster, via a new generic `actions?: ReactNode` slot on
  ToolCard (placed between the background button and copy). Hover keeps
  the destructive semantic as the tasks-row-stop solid-invert precedent;
  the old bespoke danger-wash button + hit-area hack are deleted.
- **Body**: the labelled stdout/stderr regions, truncation note and
  "Running…" placeholder are unchanged (they were already good); children
  are null when nothing shows, so a settled empty-output command is
  header-only like other body-less tool cards. Long/multiline commands
  take the SAME fold as BashToolView (preview title + "show full command"
  details, same thresholds) — user-chosen over keeping the old
  wrap-in-header display, so both bash surfaces clip and expand alike.
  The full command also rides the title's native `title` tooltip.
- **In-flight definition tightened**: the old `pending = stdout === null
  && !sending` mislabelled a settled EMPTY-output command (exit marker
  present, no stdout) as running. Now `pending = !sending && stdout ===
  null && exitCode === null` — a settled frame always carries bash-exit.

The `.bash-msg` shell, header, prompt, spinner and old Stop rules are
deleted; the glass.css opaque override and its pin go with them (the
shared `.tool-card-header` ground is not translucent). `bash-msg-abort`
joins card-btn-anatomy's ACTION_MEMBERS (overlays.css added to the member
scan); `.bash-msg` leaves the radius-roles card list (the shell is
`.tool-card` now).

## Alternatives considered

**Keep the bespoke shell, restyle it to match.** Rejected for the same
reason as the system-card unification: a second header/badge/button
implementation is the drift these unifications exist to kill.

**Search marks in the command title.** Written and reverted: the search
index segments a bash frame as ONE raw-XML text segment
(extractPlainText keeps the tags), so a title-mark walk would disagree
with the index ordinals. The pre-existing stdout/stderr AnsiText marks
and their ordinal walk are preserved unchanged; fixing bash-frame
indexing is a separate decision.

## Consequences

- One anatomy for both bash surfaces; skins retune them together.
- ToolCard's `actions` slot is generic (any card may place header actions
  without a bespoke cluster); BashMessage is its first consumer.
- Tests key on `.tool-card-bash-msg`; a browser fixture + spec pin the
  three states (settled / failed / running+Stop) end-to-end.

> Follow-up (2026-12-16): the bash-mode exit chip became the card subtitle and the header moved to the two-line tile anatomy — see
> [Unified transcript card anatomy](2026-12-16-card-visual-unification.md).
