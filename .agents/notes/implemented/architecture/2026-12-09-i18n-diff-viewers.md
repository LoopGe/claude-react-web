# Agent Note: i18n — diff viewers, path helpers and PDF zoom controls

Status: implemented

## Problem

The diff/code viewer family was next: `FullDiffViewer` 5, `TurnDiffView` 5,
`DiffView` 3, `tool-views/shared.tsx` 5 and `PdfZoomControls` 5 — 23 strings.

1. **Three diff readers share one vocabulary.** `FullDiffViewer`,
   `TurnDiffView` and `DiffView` all render the truncation footer and the
   "View full diff" escape hatch; the chunked viewer adds a KB counter, the
   turn view a line counter.
2. **Path helpers live in a shared `.tsx` module.** `useCopyablePath`,
   `CopyablePathChip` and `PreviewOpenButton` build tooltips with embedded
   newlines and paths; the module already imported `useT` for its copied chip
   but the helper itself was literal.
3. **PDF zoom chrome has test-pinned labels** (`Zoom controls`, `Zoom presets`,
   `Zoom in`, `Zoom out`, `Fit width`).

## Decision

1. **Diff chrome joins `git.diff.*`.** The namespace already owns
   `diff.loading` / `diff.binary` / `diff.empty` / `diff.loadFailed`. New keys:
   `fullViewerAria`, `loadingFull`, `showMoreKb`, `showMoreLines`,
   `truncatedLines`, `longLinesShortened`, `viewFull`. The KB label keeps the
   non-breaking space (`{kb}\u00a0KB`) the old JSX had via `&nbsp;`.
2. **Path helpers join `transcript.tool.*`.** `copyPathHint`, `inPath`,
   `openPreviewHint`, `openPreviewAria`; the tooltip values keep their embedded
   `\n` so the two-line hover format survives. The copied tooltip reuses
   `common.action.copiedConfirmation` (`Copied!`), while the in-card pop keeps
   the existing `action.copied` (`copied`) key.
3. **PDF zoom chrome joins `files.pdf.*`.** Five keys (`zoomControls`,
   `zoomPresets`, `zoomIn`, `zoomOut`, `fitWidth`); percentages remain data.
4. **Shared verbs stay in `common`.** FullDiffViewer's Close reuses
   `action.close`.

## Alternatives considered

- **A new `diff` namespace.** Rejected: `git` already carries the diff
  vocabulary used by the built-in Git page and worktree views, and these
  readers are consumed there.
- **Splitting the tooltip newline into two keys.** Rejected: the tooltip is one
  `title` string; a key with an embedded newline keeps translators in control
  of the two-line layout.
- **Reusing `files.lightbox.zoomIn/zoomOut` for PDF zoom.** Rejected: the
  lightbox keys describe image-viewer chrome; keeping the PDF keys together
  lets the zoom toolbar's vocabulary change independently.

## Consequences

- Baseline tightens **191 → 168 strings / 60 → 55 files**; all five files are
  at 0.
- Tests pin `Show more (1 lines remaining)`, `showing 9 of 10 lines`,
  `View full diff`, `Zoom controls`, `Zoom presets`, `Zoom in`, `Zoom out`
  and `Fit width`; English values are unchanged.
- `tool-views/shared.tsx` now binds `useT` inside each helper that emits copy;
  the existing `FilePathTitle` binding is untouched.
- The `full=1` viewer's KB counter and the turn view's line counter stay
  separate keys because they count different units.