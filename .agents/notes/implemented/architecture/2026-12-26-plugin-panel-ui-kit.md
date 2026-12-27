# Agent Note: Host-rendered panel UI kit for plugin client surfaces

Status: implemented

## Problem

Runtime-v2 client panels (`contributes.panels`, including `session.side` pages)
mounted raw DOM through `host.registerPanel(panelId, (container, ctx) => …)`.
The host provided theme variables and a CSS kit for settings pages, but no UI
kit for panels. Every panel therefore hand-rolled its DOM, styles and icon
SVGs — the bundled memory audit panel was a stack of inline-styled `div`s with
raw paths, plain rows, an inline `<pre>` preview and no grouping, states or
detail view.

Reimplementing a polished panel as bespoke CSS inside the plugin would only
produce better hand-rolled UI: it would duplicate the host design language
(tokens, radii, spacing, row density, focus rings, light/dark/skin behaviour)
and drift whenever the host design changes.

The documented "Shared scope" claimed React/ReactDOM were provided by the
host, but the client loader (`src/app-plugins/runtime/client-loader.ts`) fetches
a plugin bundle and imports it from a blob URL; there is no import map or
global that supplies `react`, and no plugin bundle imports it. A React
component import could not be consumed without new module plumbing.

The user-facing requirement was explicit: plugin panels must not be
hand-rolled UI. Plugins own data, RPC and interaction state; the host owns
rendering, visual primitives, focus, icons, Markdown and clipboard behaviour.

## Decision

Plugin API 2.10 adds a **host-rendered panel tree API**:

- A plugin registers a *view* (`host.registerPanelView(panelId, { create(ctx) })`)
  that returns a plain JavaScript UI tree built by pure `host.ui.*` node
  builders, plus callbacks. The plugin creates, mutates and styles no DOM.
- The host renders the tree with its own React components in
  `src/app-plugins/panel-ui.tsx`. Re-renders are requested with
  `ctx.invalidate()`; React reconciliation preserves input focus, selection,
  IME and scroll.
- The host component kit composes existing host systems instead of cloning
  them: `Markdown` inside `ResourceLinkProvider`, `ToolIcons` (lucide) icons,
  `useCopy`/`writeClipboard`, the `.side-page` / `.side-card` / `.btn` /
  `.btn-icon` / `.md` / `.input` primitives, and host i18n. New CSS is limited
  to missing panel-list/search/chip/state rules and appends to
  `src/styles/app-plugins.css`.
- Existing `registerPanel(panelId, mount)` (raw DOM) is unchanged for custom
  panels; `host.ui` is **panel-only** in 2.10 — settings pages keep the
  settings-page CSS kit and `registerSettingsPage`.
- The bundled memory audit panel (`plugins/memory/src/client.ts`) is the first
  consumer. `computer-use` migration and its extra primitives (image/progress/
  diagnostics) are deferred; `claude-plugins` is a settings page, not a panel.

### Why a host-rendered tree (not plugin React, not DOM factories)

- **No plugin React import.** The plugin returns plain objects with data and
  callbacks; the host renders them through its own React tree in the same
  realm (trusted plugin; calls are direct JS calls, not serialized).
- **No imperative DOM in plugins.** Controlled inputs stay stable across
  re-renders (no `replaceChildren` killing focus/IME), and view transitions,
  scroll and focus restoration are host-managed.
- **One host system per concern.** Markdown is the real host `Markdown`
  component (full GFM/math/code highlighting, host link gate and raw-HTML
  safety); icons come from the existing icon surface; copy uses the host
  clipboard helper with its LAN-HTTP fallback and local feedback; styling
  reuses host tokens and classes instead of a parallel CSS vocabulary.
- **Additive API.** Existing DOM panels are untouched; the tree renderer can
  change its internals without breaking plugin node contracts.

An earlier proposal variant used `host.ui` **DOM factories** instead of a
tree. Team review rejected it: plugins would still imperatively compose and
replace DOM, own focus/IME/scroll and could not later become a React component
API without a breaking change.

### Registration and lifecycle

```ts
interface PluginClientHostApi {
  readonly ui: PluginPanelUiKit
  registerPanelView(panelId: string, definition: PluginPanelViewDefinition): () => void
  // existing registerPanel / registerSettingsPage stay
}

interface PluginPanelViewContext {
  readonly pluginId: string
  readonly panelId: string
  readonly sessionId: string
  readonly cwd: string | undefined      // live getter
  readonly services: PluginPanelServices | undefined // live getter
  invalidate(): void
  close(): void
}

interface PluginPanelView {
  render(): PluginPanelNode
  dispose?(): void
}

interface PluginPanelViewDefinition {
  create(context: PluginPanelViewContext): PluginPanelView
}
```

- A view is created once per `(pluginId, panelId, sessionId)` and retained
  across side-panel keep-alive. `services`, `cwd` and `locale` are **live
  getters** backed by a host ref, not mount-time snapshots and not part of the
  remount key: a locale/services/cwd change re-renders the retained view
  without losing query/filter/detail state or re-fetching. Existing DOM
  `registerPanel` keeps its previous remount behaviour.
- `render()` is pure and synchronous; it runs on mount and after each
  coalesced `invalidate()` (including invalidates during render or before
  mount completion, which schedule one follow-up render). Async work lives in
  plugin closures/effects and invalidates when state changes; stale async
  responses are the plugin's responsibility.
- `create()` and `render()` errors (including a malformed root node) are
  caught by the panel view mount and rendered as the localized panel error; a
  later successful `render()` (for example after an invalidate) recovers.
  There is no auto-retry timer. `PluginSurfaceBoundary` still isolates
  unexpected React render errors from host components inside the tree.
  `dispose()` errors are logged and never block teardown. Async callback
  rejections are the plugin's responsibility.
- Teardown order: host unmounts tree → `view.dispose()` → activation effects
  (`host.effect` / `host.signal`). A session switch unmounts and recreates.
- One registration per `pluginId` + panel id in `pluginPanelRegistry`:
  same-kind re-registration replaces the previous entry (the old disposer
  becomes a no-op); a cross-kind collision (`registerPanel` DOM
  mount vs `registerPanelView` tree view) keeps the first-registered surface
  and ignores the later registration with a warning/no-op disposer; late
  registration after teardown is a no-op.
- The view renderer wraps the tree in `ResourceLinkProvider` with the session
  cwd, so Markdown relative file links resolve and http(s) links open in the
  side-panel browser like transcript markdown.

### Tree node builders (`host.ui`)

`panel-ui-builders.ts` exports pure builders and a host mirror of the public
types in `packages/plugin-api/src/client.ts`. Nodes are
`{ type, props, children? }`; children are
`PluginPanelNode | string | null | false | undefined | PluginPanelNode[]`.
Every node accepts `key`; interactive/focusable nodes accept `focusId`. Tone
is a closed set (`neutral | accent | ok | warn | danger | alt`) mapped to host
tokens; text tones use `--*-text` variants (`alt` uses the theme `--fast`
violet).

| Builder | Purpose |
| --- | --- |
| `ui.page({ viewKey?, label?, children })` | Root scroll column (`side-page` grammar); host remembers scroll per `viewKey`, restores focus to the previous `focusId`, uses the overlay scrollbar and fills the side-panel slot |
| `ui.header({ title, count?, subtitle?, actions? })` | Page header with count pill, subtitle and icon action slot |
| `ui.iconButton({ icon, label, onClick, pressed?, disabled?, focusId? })` | Host icon-only ghost action |
| `ui.button({ label, variant?, icon?, onClick, disabled?, focusId? })` | Text action (`default` / `primary` / `danger`) |
| `ui.copyButton({ value, label, copiedLabel?, icon?, focusId? })` | Host clipboard copy button (string or getter value) with transient check feedback |
| `ui.card({ children, label? })` / `ui.cardHead({ icon?, tone?, title, titleVariant?, titleAs?, meta?, badges?, actions? })` | Paper card (reuses `.side-card`) and header row; `titleVariant: 'mono'` and `titleAs` cover index/detail headings |
| `ui.badge({ text, tone?, icon? })` / `ui.dot(tone?)` | Pill badge / indicator |
| `ui.note({ tone?, icon?, text })` | Inline callout for descriptions, safety notes, warnings and errors |
| `ui.caption({ icon?, text })` / `ui.divider()` | Muted caption/footer line; hairline separator |
| `ui.searchField({ value, placeholder, ariaLabel, onInput, focusId? })` | Controlled search input (stable element identity/focus/IME) |
| `ui.chips({ ariaLabel, items })` | Filter chips keyed by `id` with in-place `aria-pressed` updates |
| `ui.list({ title, count?, children, label? })` / `ui.group({ key?, title, count?, tone?, children })` | Card-shaped list surface and grouped row sections |
| `ui.row({ key?, focusId?, icon?, tone?, title, titleVariant?, description?, meta?, badges?, trailing?, chevron?, onClick?, selected?, disabled? })` | List row; with `onClick` the primary region is one button and `trailing` is only rendered for non-clickable rows (no nested buttons); `selected` → `aria-current` on clickable rows, `data-selected` otherwise |
| `ui.distribution({ segments, ariaLabel? })` | Stacked distribution bar + legend with an accessible text alternative |
| `ui.copyField({ label, value, badges?, copyable?, focusId? })` | Labelled mono path/URL with host copy button; stacks below 340px via container query |
| `ui.detailHeader({ backLabel, onBack, actions?, focusId? })` | Detail-view back row and actions (default focus target) |
| `ui.markdown({ text })` | Host `<Markdown>` renderer (frontmatter is stripped by the memory plugin before this call) |
| `ui.emptyState({ icon?, title, description?, action? })` / `ui.skeleton({ variant?, label? })` | Empty state with optional action; `aria-busy` loading skeleton |
| `ui.icon({ name, label? })` | Named host icon for custom placements |

Icons are named host icons mapped to `ToolIcons` (lucide); unknown names fall
back to an info glyph. The icon name table overlaps with `PluginHostIconId`
where ids match (`lock` maps to `IconLock`, `book` to `IconNotebook`, `message`
to `IconMessageCircle`, `brain` to `IconBrain`, etc.).

### Renderer, security and host styling

- The renderer maps known node types and props explicitly; it never spreads
  arbitrary `node.props` onto DOM elements and never uses
  `dangerouslySetInnerHTML`. Text props render as React text.
- Host chrome labels use the new `pluginUi` i18n namespace (copy/copied/aria,
  loading, render error, panel label). `PluginPanelServices.locale?` is wired
  through `usePluginTranslateServices`/`usePluginPanelServices` so plugin
  domain copy and dates (`pluginPanels`) follow the active app locale; memory
  no longer uses `navigator.language` for store titles or relative times.
- CSS lives in `src/styles/app-plugins.css`: reuse `.side-page`, `.side-card`,
  `.btn`/`.btn-icon`, `.md`, `.input` and status tokens; new host-internal
  `.plugin-panel-*` rules cover header, cards, groups, rows, search, chips,
  distribution, notes, captions, skeleton and `copyField` narrow stacking.
  Tokens only (`--*-text` inks, `--v2-selected-*`, `--motion-*`), no
  `backdrop-filter` on paper, reduced-motion respected. Class names are not a
  public plugin contract; only node builders are public.
- `.side-page-slot > .plugin-panel-host` now flex-fills
  (`display:flex; flex-direction:column; width:100%; flex:1; min-height:0;
  overflow:hidden`); the page scroller uses `useOverlayScrollbar` and is
  classified in `scrollbar-coverage.test.ts`. No new registered surface or
  stylesheet was added (`design-language.test.ts` and
  `focus-indicator.test.ts` stay green).
- Focus/scroll: `page.viewKey` swap saves/restores scroll, moves focus to the
  new view (back button / first `focusId`), and restores focus to the
  remembered `focusId` on return; a missing target falls back to the page
  root. Controlled search keeps focus/selection/IME across re-renders.

### Versioning and docs

- Plugin API `2.10.0`: `packages/plugin-api` (types in browser-only
  `src/client.ts`, `PLUGIN_API_VERSION`, `package.json`, SDK tests),
  `plugin-testkit` package + peer + DOM-free `createTestPanelUiKit()` /
  `createTestClientHostApi()`, `HOST_PLUGIN_API_VERSION` and manifest tests
  (2.9 rejects `^2.10.0`, 2.10 accepts), `manifest.test.ts` pin.
- Docs: new `docs/plugin-api/panel-ui.md`; `docs/plugin-api/README.md`,
  `manifest.md` history, `client-ui.md` (Host API, `registerPanelView` vs
  `registerPanel`, corrected Shared-scope wording that React is not currently
  importable from a plugin bundle), `testing.md`, `packages/plugin-api/README.md`,
  `docs/plugin-api/effects.md` teardown rows.
- No manifest contribution or JSON schema field changes; `plugins/memory` sets
  `engines.pluginApi: ^2.10.0`.

### Memory panel migration

`plugins/memory/src/client.ts` registers a view with RPC (`audit` / `file`),
snapshot state, search/type filtering, grouping, detail selection, error/
loading state and request sequence guards. Visual output is a `host.ui` tree;
the file contains no `<style>`, inline styles, `document.createElement` /
`replaceChildren` or bespoke SVG.

- Header (title, total count, subtitle/updated, refresh); index card
  (`MEMORY.md` mono head, lines/bytes/updated badge, distribution by type,
  own + external store paths via `copyField`); `searchField` + `chips` (all +
  type counts); grouped `list`/`group`/`row` (project/feedback/reference/user/
  other, type icons and tones, mono filenames, description, size + relative
  time, external source badge + lock, chevron); footer caption.
- Row click opens a detail view (`viewKey` per file) with `detailHeader` back
  action, card head badges/meta, description note, truncated note, host
  Markdown of the frontmatter-stripped body and `copyButton` copying the raw
  file content. List state (query/filter/scroll) survives detail navigation.
- `viewKey` picks list vs detail scroll; rows carry `focusId` for focus
  restore; top-level nodes carry stable keys so refresh/error insertions do
  not remount the search input.
- Empty store, missing index, loading skeleton, audit error + retry, file-load
  error + retry and missing-file states are rendered through host nodes.
- `shared/i18n/dictionaries/{en,zh}/pluginPanels.ts` adds 30 `memory.*` keys
  (type labels, header/subtitle, paths, search/chips, empty/no-match, footer,
  copy/retry/error, truncated note, relative-time "just now").
- The approved visual reference was a local interactive HTML mock; the repo
  git-ignores `docs/*.html` design previews, so it is not committed. The
  shipped panel was verified live against it in the scratch-state preview
  (light/dark, list/search/filter/detail/back).

## Alternatives considered

**Host `host.ui` DOM factories (earlier proposal variant).** Removed CSS/SVG
ownership but left plugins composing and replacing DOM imperatively, owning
focus/IME/scroll and each panel's render loop; could not later become React
components behind the same names without a breaking change. Rejected after
team review in favor of host rendering.

**Expose React/ReactDOM to plugin bundles (import map/global or externals +
version lock).** Would let plugins import `react` directly, but is a separate
runtime/loader project with version-lock risk; the tree API gives host-owned
rendering without touching the blob-import loader. Can be revisited if plugins
ever need arbitrary React trees.

**A public `plugin-ui-*` CSS kit only.** Cheaper than DOM factories and useful
for the raw-DOM escape hatch, but leaves markup, focus and accessibility to
each plugin and duplicates host components (settings pages already have their
own CSS kit). Not added.

**Host-owned `MemoryPage` in `src/side-panel/`.** Fastest path to native
visuals for this page, but reverses the decision that the memory plugin owns
its audit surface (disabled/uninstalled plugin must show no panel) and puts
memory-specific UI back in core; other plugin panels stay hand-rolled.

**Declarative schema/JSON form panels.** Too rigid for interactive panels
(search, filter, detail navigation, RPC-driven lists). The tree API is
declarative but carries plain JS callbacks, which makes it expressive without
serializing UI schemas.

## Verification

- Host tests: `src/app-plugins/panel-ui.test.tsx` (builders, full render
  semantics/actions/tones, escaping + unknown node, Markdown XSS +
  `ResourceLinkContext` links, controlled search identity/focus, keyed chips,
  row nested-button/selection semantics, raw-prop/innerHTML rejection, copy
  success + timer cleanup + fallback, create/render errors, invalidate
  coalescing + live services/cwd getters + dispose, scroll/focus restore across
  viewKey), `PluginPanelHost.test.tsx` (view lifecycle, services/cwd keep the
  instance, session remount, locale services), `panel-registry.test.ts`
  (replacement/cross-kind collision/dispose), `plugin-api.test.ts` (ui
  builders/registerPanelView/closed scope), and `memory-panel.render.test.tsx`
  (host-side smoke mounting the real memory plugin through
  `PluginPanelViewMount`: list, search/chip filter, Markdown detail, back,
  loading/empty/error/detail-error).
- Memory client tests (`plugins/memory/src/client.test.ts`, 14 cases) import
  the real pure builders and fake only registration/RPC/invalidation.
- Package/manifest tests: SDK/testkit 2.10, manifest pin, validator accepts
  `^2.10.0` and rejects `^2.11.0`, 2.9 rejects `^2.10.0`.
- Gates run after visual approval: full typecheck (incl. `plugins/memory`),
  lint (`0 errors` excluding untracked `.tmp` scratch), build,
  `verify:i18n-copy`, `verify:agent-notes`, full vitest and plugin dist
  deterministic rebuild. The first full vitest run had 18757 passed / 4
  failed: two failures were in this change (non-scale icon sizes in
  `panel-ui.tsx` and an accent-tile contrast of 4.46:1) and were fixed and
  re-verified with targeted runs; the remaining failures are pre-existing
  main-baseline failures (`windows-zero-shellout.test.ts` launcher-script
  assertion, `AutomationsPage.tsx` `size={18}` in `size-scale.test.ts`) and a
  `bash.test.ts` win32 tree-kill timeout flake that passed in isolation.
  Visual check was performed on a scratch-state web preview at 1680×1000
  (panel ~416px) in light and dark themes, including search/filter/detail/back
  interactions; the approved local mock is not committed because the repo
  git-ignores `docs/*.html` design previews.

## Consequences

- The plugin panel tree is a new public contract (24 builders + view
  lifecycle). It must stay generic; additions should wait for a real consumer,
  and prop changes are semver-significant.
- Callbacks cross the host boundary in the same realm; the API is not a
  sandbox against a malicious plugin, though escaping is host-owned by
  construction (no `innerHTML`/prop spreading).
- `render()` runs on each invalidate and returns plain objects; memory's ~90
  rows are fine, but very large lists will need stable keys or a future
  virtualization primitive.
- The `alt` tone reuses the existing `--fast` violet token (no separate
  `--alt-text` contrast pair was added); a future theme-token audit may
  introduce one.
- DOM `registerPanel` still remounts on `services`/locale identity changes;
  only the tree view path is decoupled. Existing DOM panels are unaffected.
- `host.ui` is panel-only; settings pages keep the settings kit and
  `host.ui` on settings mounts has no renderer (`registerSettingsPageView` is
  out of scope).
- The memory plugin requires a 2.10 host (`^2.10.0`), so an older host reports
  it incompatible rather than silently falling back; reverting the memory
  panel to its previous DOM client is independent because the tree API is
  additive.
- `computer-use` migration and extra primitives (image/progress/diagnostics)
  remain follow-ups.

## Related

- [Auto-memory as a bundled App Plugin](2026-12-18-auto-memory-as-plugin.md)
  — first consumer; its audit panel moved onto the tree API.
- [Panel settings primitives](2026-12-27-panel-settings-primitives.md) —
  plugin API 2.12 extension of `host.ui` with settings controls, live
  session-settings context and a plugin-scoped write entry.
- [Built-in Git side page](2026-12-08-builtin-git-page.md) — the side-panel
  page host (`session.side`) the renderer mounts into.
- [i18n for plugin panels](../feature/2026-12-04-i18n-git-panel-plugin.md) —
  panel `translate`/`translatePlural` services and dictionary namespace.
- [Plugin panel state stream](2026-12-26-plugin-panel-state-stream.md) —
  sibling `PluginPanelServices` contribution; this decision is its
  presentation counterpart.
- [App plugins](../../../docs/plugins.md) and
  [Client UI contract](../../../../docs/plugin-api/client-ui.md) — plugin
  lifecycle, host API and the settings-page CSS kit precedent.
