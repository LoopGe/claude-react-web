# Agent Note: Write renders a compact file card, not an inline diff

Status: implemented

## Problem

The `Write` tool card was the transcript's loudest card: every created file
rendered its FULL content as an all-additions diff body (ToolCard +
ExpandableDiff), a tall block whose only per-file information was "here are
all the lines". The same content is reachable through the file preview with
far better tooling (line numbers, highlight, wrap, search within the file).
The request was to restyle the card into the compact two-line file card
(type glyph + name over a status/size line, like the attachment cards in
other Claude UIs) — which means deciding what happens to the inline
content, the copy affordance, and search.

## Decision

`WriteToolView` (EditWriteViews.tsx) renders `WriteFileCard`: a two-line
card with a `FileGlyph` type glyph (pure path → icon kind + letter + colour
family mapping in `utils/file-glyph.ts`, tinted via the established
hue-over-transparent `color-mix` pattern against existing `--accent/--ok/
--warn/--danger(-text)` tokens — no new colour tokens), the basename, and a
STATIC subtitle computed from the tool input (`N lines · X B` UTF-8 — a
fact about this write, never re-probed against the disk). The whole card is
the open-in-preview affordance, resolving exactly like `PreviewOpenButton`
(useCopyablePath → fileResource → link.openResource); without a
resource-link context it degrades to an inert div, same gating as the eye
button had.

What the ToolCard chrome carried and the compact card must NOT trade
away, all kept: the live `ToolStatusBadge` (compact) at the card's tail —
a running or failed Write looks different from a successful one; the
`ToolResultSection` footer (see below); the minimized-permission reopen
chip (`WriteReopenRow` — ToolCard's actions-cluster chip is the ONLY
generic path back to a parked permission after minimize, and reviews
rounds 2–3 caught both silent losses); and the `.tool-card` CLASS on the
card's DOM root — deliberately re-attached rather than mirroring its five
downstream CSS rules (`:has` bubble width, inter-card margin, overflow
clip, grouped-surface and summary-hover lifts) one by one. The compact
card paints its own innards (no header/body/diff), and the family's one
override is its background: a flat --bg hole, re-lifted inside
`.tool-group-body`. ToolUseBlock's header documents the chrome exception.

Because the compact renderer no longer draws the content, the SEARCH
INDEXER does not count Write content at all — unconditionally, in both
render branches. `extractToolUseDiffText` returns '' for every Write and
`groupMayMatchSearch`'s input probe skips the `content` key; the probe
additionally matches a Write `file_path` only by BASENAME, because the
compact card dropped the dir text the old FilePathTitle drew. An indexed
but unrenderable match is a phantom — the search bar counts it, the
ordinal navigation lands on a card with nothing lit. (Round 3 briefly
made the exclusion conditional on a usable `file_path` to "stay
lockstep" with the path-less JSON fallback — round 4 review showed that
fallback renders formatJson (escaped, unmarked), so raw-content matches
were counted-but-unreachable there too; visible-but-uncounted, the
non-object fallback's long-standing direction, is the accepted state.)
Server `/api/search` no longer finds text that exists only inside a
Write tool_use content. Content written by Edit/MultiEdit stays indexed
(their diffs still render); NotebookEdit stays indexed (it still renders
its new_source diff).

The card still OWNS its tool_result, footer and all (shared
`ToolResultSection`, exactly the old ToolCard bottom): MessageView
suppresses the standalone result bubble for ids the tool card consumed,
and the result text stays indexed by the generic tool_result branch — so
dropping it would both hide a failed Write's error reason and re-create
the phantom-match class on the result half. Review caught this mid-flight
(round 2); the fix direction that kept every ordinal walk, the group
probe's result side, and the orphan-suppression contract untouched was to
restore result rendering inside the compact card rather than to teach the
consumers about Write.

The size math (split + `TextEncoder().encode`) lives in `FileSizeLine`,
memoised on the content string: search navigation re-renders the card
with fresh `searchQuery`/ordinal props (needed for result highlighting,
so the card itself cannot be memoised away), and without the leaf memo a
multi-MB content string would be re-encoded per keystroke. During
streaming the content genuinely changes per flush and the size line
recomputes — the same cadence the old line-count chip ran at, and far
cheaper than the old per-line diff render.

Edit/MultiEdit/NotebookEdit cards are untouched — the diff IS their
information.

### Glyph upgrade (2026-11-30): drawn marks for common formats

The letter badge read as generic ("总是字母渲染"). DSH's `FileTypeIcon`
(ui-primitives) was the design reference: a closed category union, one
document silhouette (`currentColor` body + fold) with a category mark
inside, category-coloured; code files get full-color brand logos from an
INTERNAL design export. The user chose **all-self-drawn outlines** over
importing a logo set (devicon) or copying DSH's non-public artwork: common
formats (markdown/text/code/table/image/video/audio/archive/pdf/office/
html/json/yaml/config/lock/git/env/terminal) render a hand-drawn 24×24 SVG
sheet + mark in `FileGlyph.tsx`, every fill/stroke `currentColor` so the
existing family classes own the ink and themes/skins swap for free. A few
marks are SVG `<text>` glyphs (M↓ / PDF / W / X / P / { }) — the same
letter-mark register DSH's own generic layer uses for markdown/pdf/office;
the escape from "总是字母" is the silhouette + tint + distinctive mark, not
a ban on letters inside icons. Unknown extensions keep the letter tile —
the fallback is a designed state, not a gap. `fileGlyphOf` now returns
`{ letter, family, kind }` from ONE `BY_EXT` table where kind and family
travel together (review round 1 collapsed the initially-split tables —
the split had already produced a css-without-kind bug), plus a `BY_NAME`
whole-basename table that wins over it (package-lock.json / bun.lockb →
lock, `.env.*` → env, `.bashrc` → terminal). `.key` deliberately keeps the
neutral letter tile: in a coding tool it is far more often a TLS/SSH key
than a Keynote deck. The family set gained a neutral `media` family
(images/video/audio/archives — `--fg` ink on a `--fg-muted` wash, still no
new colour tokens). The prototype-chain defence is a shared `own()` hasOwn
helper covering both tables.

Follow-up (same day): the resource preview's tab chips wear the same mark
via `<FileGlyph bare>` — ink-only 18px (`--size-18px`) silhouette, no tile
ground and NO letter fallback (an unknown-format chip stays text-only; a
lone letter without the tile reads as noise at chip size). Only file-backed
kinds get one (file / diff / upload, resolved from the address);
task/agent/snapshot chips are not files and stay text-only. The tab label
became a flex row at `--fs-md` (user asked for a larger, token-based title;
`.resource-tab-text` owns the ellipsis — a flex container's own
text-overflow never engages on its items). Two cascade facts the review
pinned: `.file-glyph-inline` must declare `background: transparent` because
the family classes carry the card-tile tint as well as the ink (equal
specificity, won by index.css import order), while its double-class SVG
rule out-specifies the card-sized `.file-glyph-svg` regardless of order.
The tab strip also hides its native scrollbar (`scrollbar-width: none` +
the `::-webkit-scrollbar` kill, the `.session-nav-scroll` treatment): with
many tabs the OS bar rendered inside the modal header as foreign chrome.
Scrolling itself is untouched — wheel/trackpad and focus-into-view still
move the strip (browser-verified).

### Edit joins the compact card (2026-11-30, later same day)

The user asked for the Edit card to align with Write — explicitly NOT
just the icon ("我说的不只是换图标啊，是把整体卡片样式也向Write对齐").
Edit/MultiEdit now render `EditFileCard`: the Write card's `.file-card
.tool-card` anatomy (34px tile glyph + basename + subtitle) with ONE
difference — the main row is an AnimatedDetails SUMMARY that folds the
diff, not a preview link (the eye in the tail `.tool-card-actions`
cluster keeps the preview job; the cluster stops click propagation so
copy/eye never toggle the fold). The subtitle carries the ±stats,
the MultiEdit count and the view-changes hint (the old
`.edit-diff-stats` strip is gone; `.diff-stat-del/-add` inks survive).
Below the fold: `.edit-diff-scroll` (the old `.tool-card-diff
.tool-card-body` contract on its own wrapper) rides
`useOverlayScrollbar({ orientation: 'horizontal' })` — the user flagged
the OS bar as foreign; every code surface uses the app thumb. The
shared reopen row + `ToolResultSection` keep the result-ownership and
minimized-permission contracts unchanged. Search force-expands the fold
(same rule as before). The path-less fallback keeps the ToolCard chrome
with a raw-JSON body. NotebookEdit is untouched.

> Follow-up (2026-12-16): the compact two-line anatomy was rolled out to
> every transcript card, NotebookEdit included — see
> [Unified transcript card anatomy](2026-12-16-card-visual-unification.md).

Search-probe lockstep: `groupMayMatchSearch`'s basename-only `file_path`
rule now covers Edit/MultiEdit too (the dir text left the card with
FilePathTitle); their del/add strings keep matching — only Write skips
`content`. `extractToolUseDiffText` is unchanged (Edit diffs still
index). The tool-card-layout E2E's 4px diff-padding loop shrank to
NotebookEdit (Edit/Write have no tool-card-header; Write has no diff);
a new E2E pins the Edit compact card's fold, action isolation and the
overlay-scrollbar attach.

## Alternatives considered

- **Keep an expandable diff behind the compact header.** The default-collapsed
  card preserves everything, but the user explicitly chose "content goes
  through file preview" in the design dialogue: the preview is a richer
  viewer for the same bytes, and an in-card diff is a second, worse one.
- **Dynamic existence subtitle ("该文件已被删除" when the file is gone).**
  The reference mock showed a deleted-state subtitle, which would require a
  new batched stat-probe endpoint plus a per-card probe and refresh policy
  on every transcript. Rejected in favour of the static size line — the
  card describes the write, not the disk's current gossip.
- **Roll the compact card out to the whole file family.** Initially
  rejected: Edit cards would lose their ±diff — the one thing they exist
  to show. Superseded by the Edit-joins follow-up above, which keeps the
  diff behind a fold instead of dropping it; NotebookEdit still keeps
  the ToolCard chrome.
- **Index Write content anyway (search finds text inside created files).**
  Rejected after review: counted-but-unreachable matches break the offset-
  walk alignment the extractor's doc comment mandates. Silence in search is
  honest; a match that lights nothing is not.
- **devicon (MIT) brand logos for code files, DSH-style.** Offered and
  declined by the user in favour of all-self-drawn outlines: one visual
  register across every kind, no third-party artwork to attribute, and the
  theme tokens keep full control of the ink. Copying DSH's internal design
  export outright was flagged as a copyright risk and never on the table.
- **Per-language marks (TS vs PY vs GO…).** The DSH generic layer also
  collapses all code into one `</>` mark; per-language identity stays with
  the filename. A 40-logo table is the devicon trade above.

## Consequences

Given up knowingly:

- The transcript no longer shows what a Write wrote (the historical bytes).
  After the file is edited or deleted, no UI surface re-reads that content
  — it exists only in the provider transcript. This is the trade the
  preview-based design made.
- "Copy file content" is gone from the card (the preview offers its own
  copy path); Write drops out of the `.pill`/card-button render-site
  populations the anatomy tests scan.
- Content written by a Write tool_use is no longer searchable through
  message search (`/api/search` or the in-transcript bar). Searching for a
  phrase that exists only inside created files now needs the file itself.

Bought:

- A dense, glanceable transcript: created files read as one card row each
  instead of full-content diff towers.
- Search counts match what the screen can light up.
- Status affordance (running/done/failed) survives the restyle — review
  caught its loss mid-flight and the badge + its tests are pinned.

## Testing

`src/components/tool-views/WriteToolView.test.tsx` pins the card shape,
the static subtitle math (UTF-8) and its once-per-content memoisation,
the preview dispatch and its context gating, the status badges, the
in-card result rendering (error text visible, success section present),
the fallback's result ownership, and the reopen chip.
`src/utils/file-glyph.test.ts` pins the kind/family tables (whole-name
rules, media family, letter fallback) including the prototype-chain
defence. `tests/browser/file-glyph.spec.ts` (+ the `file-glyph` fixture)
renders the real WriteToolView gallery in a browser and pins drawn marks
vs letter tiles in both themes with zero page errors.
`src/search/__tests__/extract.test.ts` and
`shared/search/segments.test.ts` pin both sides of the conditional Write
exclusion (compact path → not indexed; path-less fallback → indexed);
`search-addressing.test.ts` pins the ordinal-space consequence, and
`tool-grouping.test.ts` pins the group-probe pair.
`radius-roles.test.ts` carries the `.file-card` (card) and `.file-glyph`
(tile) role rows.
