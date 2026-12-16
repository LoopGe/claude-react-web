# Agent Note: Unified transcript card anatomy

Status: implemented

## Problem

Transcript cards had drifted into four families with different header
shapes: the compact Edit / Write file card (`.file-card`), the generic
`ToolCard` header (single-line 18px icon + title + pill chips), bespoke
headers (Plan / Question decision cards with status rails, Subagent /
Workflow status dots, Findings, ToolGroup, WorkRun, TurnChanges,
ReportCard, MentionContext), and the self-painted `DeliveryCard`. Grounds,
radii, titles and status treatments no longer matched even though every
card plays the same role in the transcript. The request was to unify every
card on the Edit card's visual language without changing card behavior.

## Decision

All transcript cards now use the Edit / Write card anatomy (option A from
the design preview the user reviewed):

- **Base:** in-bubble cards use the flat `--bg` hole + `radius-md`, like
  `.file-card.tool-card`; grouped bodies keep the existing `--bg-elev`
  lift. Page-hosted turn cards (ToolGroup, WorkRun, TurnChanges,
  DeliveryCard) and standalone system-frame ToolCard rows (Recap,
  LocalCommand, MemoryRecall, MonitorEvent, BashMessage, synthetic user —
  direct children of `.virtuoso-item-wrapper`) keep `--bg-elev` so they
  remain visible on the page ground and adopt `radius-md`.
- **Tile:** every card has a 34px tinted tile. File tools use `FileGlyph`
  (extension → family tint); non-file tools use the new `ToolTile`
  (accent = search/web/recap/reports, warn = agent/orchestration/plan/
  question/findings/memory, neutral = shell/tasks/todo/monitor/unknown,
  ok = code-glyph fallbacks; files keep FileGlyph). The `±` TurnChanges
  tile uses the accent tone.
- **Two-line heading:** title (fs-md medium, mono for code-like subjects)
  over a muted fs-sm subtitle. Former pill chips are folded into the
  `·`-separated subtitle; action buttons stay in the right-aligned
  `.tool-card-actions` cluster (status badge first). `ToolCard` views pass
  a `subtitle` whenever they carry secondary meta (title-only cards such
  as synthetic user / local command / raw fallbacks stay valid);
  `FilePathTitle` renders the two-line block for Read / NotebookEdit and
  keeps click-to-copy on the absolute path (the button is the fit-content
  text block, not the blank heading column). Plan / Question `<details>`
  shells ride `.tool-card` with the shared `.file-card-main` row (they
  keep block display rather than `.file-card`).
- **Bespoke statuses:** Plan / Question / Subagent / Workflow carry their
  lifecycle word in a `.pill` status capsule in the actions cluster
  (`decision-card-status` for Plan / Question, `card-status-pill` for
  Subagent / Workflow) instead of the decision card's left rail or the
  subagent's status icon; the `.pill` base owns geometry, the semantic
  classes only add ink/tint. Minimized-permission reopen buttons stay.
- **Function kept:** no fold/preview/drill-in interaction changed. Subagent
  and Workflow still open their overlays (the trailing chevron on
  SubagentCard is now a real ghost button too). The path-less Edit / Write
  fallbacks render the same tile + two-line header.

Shared primitives live in `src/components/ToolCard.tsx` (`ToolTile`), the
`.file-card-*` / `.tool-tile` / `.tool-card-*` rules in `utilities.css` and
`chat.css`, and the per-card sheets for the bespoke cards.

## Alternatives considered

- **Independent bottom face (`--bg-elev-2`) or 12px radius** — rejected by
  the user's choice of option A; the Edit hole + `radius-md` was the
  reference look.
- **Neutral-only tiles, 28px compact tiles, or bare icons** — rejected in
  favour of the 34px family-coloured tile.
- **Chips kept beside a location-only subtitle, or status-as-subtitle** —
  rejected in favour of folding the old chip text into the subtitle.
- **Status dots instead of word pills on bespoke cards** — rejected; the
  explicit lifecycle words (pending / approved / answered / done) were
  kept, only re-homed into a unified pill.

## Consequences

- Grep / Glob path chips lost their click-to-copy affordance: the path is
  now plain subtitle text (the chips' hover hints also became plain text).
- The card face relies on host polarity: in-bubble cards are `--bg`, the
  grouped / page-hosted lifts remain `--bg-elev`.
- The old `tool-card-polarity` and `tool-card-filepath` style pins and
  several browser fixtures were updated for the two-line anatomy.
- This extends the [Write compact file card](2026-11-29-write-compact-file-card.md)
  decision to every transcript card (NotebookEdit is no longer the
  ToolCard-chrome holdout) and preserves the button anatomy from
  [the card-button ghost unification](2026-11-29-card-button-ghost-unification.md).