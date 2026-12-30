# Agent Note: Client storage registry and on-demand side-panel / overlay chunks

Status: implemented

## Problem

Two client-side growth seams accumulated without a single owner:

- **Storage keys were declared at their owning modules.** `useResetConfig.ts`
  re-imported key constants from seven modules and kept a hand-written
  `APPEARANCE_KEYS` list plus an inline retired literal
  (`claude-react-web:session-colors`). Adding a new persisted key meant
  remembering to touch the reset list separately; key strings also mixed two
  prefixes (`claude-react-web:*` and `crw.*`) with no inventory to inspect.
- **The startup chunk eagerly imported surfaces that most sessions never
  open.** `SidePanel.tsx` statically imported `TeamPage` / `ContextPage` /
  `FilesPage` / `OverviewPage` / `BrowserBody`, and `Chat.tsx` statically
  imported `GitPanel` / `WorktreeChanges` / `SessionSearchPanel` /
  `SubagentOverlay` / `WorkflowOverlay` / `RecapWindow` / `ContextOrb`.
  The built entry graph was ~3.4 MB raw / ~940 KB gzip before the split.

## Decision

**Storage registry.** `src/storage/registry.ts` is the single inventory of
every localStorage / sessionStorage key: literal key or prefix, area, reset
group (`appearance` / `drafts`), and `legacy` flag for retired keys kept only
so reset / sweeps still see them. Existing key strings are intentionally NOT
renamed (persisted user data and many tests address them directly); new keys
use `crw.`. Owner modules re-export their established named constants from
the registry so call sites and tests keep their import path.

`src/storage/access.ts` provides safe `read/write/remove` helpers for local
and session storage (swallowing unavailable-storage errors) plus
`removeSessionByPrefixes`. `useResetConfig.ts` derives its appearance keys
and draft prefixes from the registry groups; the legacy
`claude-react-web:session-colors` entry is now the registry's `sessionColors`
entry rather than an inline literal. `src/storage/registry.test.ts` pins the
entry shape, the derived reset sets, and guards that raw Storage access stays
inside an explicit allowlist (the storage helpers, `useLocalStorage`, the
injected-`StorageLike` stores, quota-diagnostic and boot-sweep owners, the
ContextPage getter-throw fallback, and the separate update-dialog window).

**On-demand chunks.** Side-panel page bodies live behind
`src/side-panel/lazy-pages.ts` (`React.lazy`) and Chat overlays behind
`src/components/lazy-overlays.ts`, each wrapped in `Suspense fallback={null}`
at the existing render site. Each factory caches one module promise shared
with a `prefetch*` helper; a rejected load clears the cache so the next open
retries. `SidePanelTabs` warms a tab's chunk on hover/focus and warms the
five dock pages when the `+` menu opens; `Chat` prefetches `ContextOrb` after
mount because the orb only appears once `contextUsage` arrives.
`ContextRawModal` is a nested lazy chunk inside `ContextPage`.

Deliberately kept eager: latency-sensitive permission / question /
plan-review / elicitation / user dialogs (an approval prompt must never wait
on a chunk), markdown-vendor / KaTeX / lowlight (existing measured
decisions), the `ContextTabRing` and `TeamAttentionBadge` tab-strip chrome,
and CSS (splitting feature CSS with lazy chunks remains a separate cascade
review).

## Alternatives considered

- **Renaming every key to one `crw.` prefix.** Rejected: it discards users'
  persisted appearance / drafts / resource-pane state without a migration
  and breaks the many tests that seed literals. Registering the existing
  strings with a `legacy` flag gives the inventory without the churn.
- **Centralising every parse/validate function in the registry.** Rejected:
  owners have bespoke coercion and quota diagnostics; the registry stays
  metadata-only and the access helpers stay raw-string.
- **Lazy-loading the permission / question dialogs too.** Rejected: they are
  small and appear on the interaction hot path; a chunk round-trip before an
  approval prompt is worse than the bytes saved.
- **Moving feature CSS into the lazy chunks in the same change.** Deferred:
  stylesheets are globally ordered in `styles.css` (including `@layer base`
  and skin overrides), so CSS code-splitting needs its own cascade and visual
  verification pass.

## Consequences

- A new storage key must be registered in `src/storage/registry.ts`; the
  guard test fails on unregistered raw access and the reset groups follow
  automatically. Existing keys and their tests are unchanged.
- The initial `index` chunk dropped from ~1,577 KB to ~1,409 KB raw (~167 KB
  / ~40 KB gzip) after the lazy split, with new chunks for TeamPage (75 KB),
  GitPanel (38 KB), ContextPage (25 KB), ContextRawModal (14 KB),
  BrowserBody (13 KB), ContextOrb (11 KB), WorktreeChanges (10 KB),
  OverviewPage (8 KB), SessionSearchPanel, WorkflowOverlay, FilesPage,
  SubagentOverlay and RecapWindow.
- First open of a lazy surface suspends until its chunk lands; prefetch on
  hover / `+` menu / mount hides this in normal use. Integration tests that
  assert lazy content synchronously need `findBy*` (updated for SidePanel,
  ContextPage and GitPage).
