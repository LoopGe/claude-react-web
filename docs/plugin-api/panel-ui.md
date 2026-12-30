# Host-rendered panel UI (`host.ui`, plugin API 2.10)

A client panel has two registration surfaces:

| Surface | What the plugin provides | Host renders | When to use |
| --- | --- | --- | --- |
| `host.registerPanelView(panelId, definition)` | a pure UI tree plus callbacks | host React components | **preferred** for new panels |
| `host.registerPanel(panelId, mount)` | raw DOM mounted into a container | nothing (plugin owns DOM/CSS) | legacy/exotic panels only |

The tree API removes DOM, CSS, SVG, focus/IME, clipboard and Markdown
ownership from the plugin: the plugin owns data, RPC and interaction state;
the host owns rendering with its own design tokens, icons, Markdown pipeline,
clipboard helper, focus/scroll management and localization of host chrome.
Plain objects and callback functions cross the boundary in the same realm —
this is not a sandbox.

`host.ui` and `registerPanelView` are **panel-only**. Settings pages
(`contributes.settingsPages`) keep `registerSettingsPage` and the
[settings page CSS kit](client-ui.md#settings-page-ui-kit). No settings-page
tree API exists in 2.10.

## Registration and lifecycle

```ts
import type { PluginClientHostApi, PluginPanelNode } from '@claude-react-web/plugin-api'
import { defineRpc, rpcEmptyInput, rpcPassthroughOutput } from '@claude-react-web/plugin-api/rpc'

const MemoryRpc = defineRpc({
  id: 'memory',
  methods: {
    audit: {
      scope: 'session',
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput<unknown>(),
    },
  },
})

export default {
  activate(host: PluginClientHostApi) {
    return host.registerPanelView('memory', {
      create(ctx) {
        let loading = true
        let data: unknown = null
        ctx.services?.notify?.('info', 'Loading memory…')
        const audit = host.rpc(MemoryRpc, { sessionId: ctx.sessionId })

        const load = () => {
          void audit.audit()
            .then((result) => { data = result; loading = false; ctx.invalidate() })
            .catch(() => { loading = false; ctx.invalidate() })
        }
        if (!data) load()

        return {
          render(): PluginPanelNode {
            if (loading) return host.ui.page({ viewKey: 'memory', children: host.ui.skeleton({ variant: 'list' }) })
            return host.ui.page({
              viewKey: 'memory',
              children: [
                host.ui.header({ title: 'Memory', actions: [
                  host.ui.iconButton({ icon: 'refresh', label: 'Refresh', onClick: load }),
                ] }),
                host.ui.markdown({ text: String(data ?? '') }),
              ],
            })
          },
          dispose() {
            // optional: clear timers / guards; host effects also abort at deactivation
          },
        }
      },
    })
  },
}
```

```ts
interface PluginPanelViewContext {
  readonly pluginId: string
  readonly panelId: string
  readonly sessionId: string
  /** Live session cwd (getter); follows relocation without recreating the view. */
  readonly cwd: string | undefined
  /** Live host services (getter); locale / translate / toast updates are visible. */
  readonly services: PluginPanelServices | undefined
  /** Plugin API 2.12 live getters — declared per-session settings, see
   *  "Session settings" below. */
  readonly sessionSettings?: Readonly<Record<string, boolean | string>>
  readonly explicitSessionSettings?: Readonly<Record<string, boolean | string>>
  readonly sessionSettingsEditable?: boolean
  /** Coalesced re-render request: the host calls view.render() again. */
  invalidate(): void
  /** Close the host overlay/page. */
  close(): void
}

interface PluginPanelView {
  /** Pure, synchronous: read plugin state and return the current tree. */
  render(): PluginPanelNode
  /** Optional teardown after the host unmounts the tree. */
  dispose?(): void
}

interface PluginPanelViewDefinition {
  /** Called once per view lifetime. Synchronous; async work starts from an
   *  effect and calls `context.invalidate()` when state changes. */
  create(context: PluginPanelViewContext): PluginPanelView
}
```

Lifecycle rules:

- **One view per `(pluginId, panelId, sessionId)`.** The host creates it once
  per mounted panel surface and keeps it across side-panel keep-alive while
  another page shows; a session switch unmounts and recreates it.
- **`cwd`, `services`, `locale` and the session-settings getters are live.**
  A locale switch, a session relocation or a session-settings update
  (plugin API 2.12: `sessionSettings` / `explicitSessionSettings` /
  `sessionSettingsEditable`) updates the context and re-renders the retained
  view — it does not recreate it, so query/filter/detail state and fetched
  data survive.
- **`render()` is pure and cheap.** It runs on mount and after each
  `invalidate()`. Do not mutate state, start requests or create DOM inside
  it. `invalidate()` coalesces to one follow-up render (including when called
  during render or before mount completes); it is a no-op after teardown or
  while unmounted.
- **Async work** lives in plugin closures/effects. Guard stale responses with
  a sequence number and call `invalidate()` when state changes.
- **Errors.** `create()` and `render()` errors — including a malformed root
  node — are caught by the panel view mount and shown as the localized panel
  error; a later successful `render()` (for example after an invalidate)
  recovers. There is no auto-retry timer — keep views fail-soft with
  empty/error nodes. `PluginSurfaceBoundary` still isolates unexpected React
  render errors from host components inside the tree. `dispose()` errors are
  logged and never block teardown. Callback/async rejections are the plugin's
  responsibility.
- **Teardown order:** host unmounts the tree → `view.dispose()` → activation
  effects (`host.effect` / `host.signal`) as usual.
- **One surface per panel id.** Re-registering the same kind replaces the
  previous entry (like DOM panels). Cross-kind registration is first-kind
  wins: registering a view when a DOM `registerPanel` mount already holds that
  panel id — or registering a mount when a view does — is ignored with a
  warning and returns a no-op disposer (register the preferred surface first,
  or dispose the existing one before registering the other kind). A late
  registration after teardown is a no-op and logs a warning, like
  `registerPanel`.
- **Panel declaration.** As with `registerPanel`, the manifest's
  `contributes.panels` declares the panel (`id`, `title`, `location`, …); the
  client registers the local id. The host owns overlay mutual exclusion, the
  shortcut registry and side-panel pages (`location: "session.side"`).

### Versioning and feature detection

`host.ui` and `registerPanelView` are required in the 2.10 client types and
the host always provides them. Declare `"pluginApi": "^2.10.0"` in the
manifest: the host refuses a 2.10 plugin on a 2.9 host (incompatible) instead
of failing at activation. A plugin that declares a wider range (so it can
load on 2.9) must `Object.prototype.hasOwnProperty.call(host, 'ui')` /
check `typeof host.registerPanelView === 'function'` before using the tree
API, and keep a DOM fallback.

Plugin API 2.12 adds the settings primitives (`settingsGroup`,
`settingsRow`, `switch`, `textField`, `linkButton`), the session-settings
context getters and `host.updateSessionSettings`. Declare
`"pluginApi": "^2.12.0"` when using them; a 2.11 host reports the plugin
incompatible instead of providing partial settings controls.

## Tree model

```ts
type PluginPanelTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'alt'

type PluginPanelChild =
  | PluginPanelNode
  | string
  | null
  | false
  | undefined
  | readonly PluginPanelChild[]

interface PluginPanelNode {
  readonly type: string
  readonly props: Readonly<Record<string, unknown>>
  readonly children?: PluginPanelChild
}
```

- **Nodes are opaque.** Always build them with `host.ui.*`; do not construct
  `{ type, props }` objects by hand (internal `type`/prop names are not a
  public contract — only the builders below are).
- **Children.** Strings render as plain text; `null` / `false` / `undefined`
  are dropped (conditional rendering); arrays flatten in order. Text props
  render as React text — HTML in a title/note/description is never parsed.
- **`key`.** Every builder accepts an optional `key` for stable reconciliation
  — pass it for rows and repeated cards so inputs and focus survive list
  updates.
- **`focusId`.** Interactive/focusable nodes accept `focusId`; the host
  remembers the focused id per `page.viewKey` and restores focus when the view
  returns (missing target → page root).
- **`tone`.** Closed set — `neutral | accent | ok | warn | danger | alt` —
  mapped to host status tokens; text/tints use the host `--*-text` ink
  variants. `alt` is the alternate accent ink (violet) for a secondary
  distinction such as a reference type next to the brand accent.

### Icons

`icon` props and `ui.icon({ name })` take a name from a closed host roster
(unknown names fall back to a neutral glyph; plugins never draw SVG):

| Name | Used for |
| --- | --- |
| `book`, `brain`, `message`, `user` | memory/content type glyphs, identity |
| `file`, `folder`, `layers`, `tag`, `clock` | files, directories, groups, metadata |
| `refresh`, `search`, `copy`, `check`, `close`, `plus`, `trash`, `download`, `edit`, `lock` | actions / read-only markers |
| `chevronLeft`, `chevronRight`, `chevronDown`, `arrowLeft`, `externalLink` | navigation / disclosure |
| `alert`, `info`, `settings` | callouts, configuration |

## Node builders (`host.ui`)

Every method is a pure host function returning a `PluginPanelNode`. All
accept `key?: string` (omitted in the table for brevity); interactive and
focusable builders also accept `focusId?: string`.

| Builder | Props | Semantics |
| --- | --- | --- |
| `ui.page` | `{ viewKey?, label?, children }` | Root scroll column (side-panel page grammar). The host remembers scroll per `viewKey`, restores focus to the previous `focusId` on return, centres the overlay scrollbar and fills the panel slot. `label` is the accessible region name. |
| `ui.header` | `{ title, count?, subtitle?, actions? }` | Page header with optional count pill, subtitle and trailing icon actions. |
| `ui.iconButton` | `{ icon, label, onClick, pressed?, disabled?, focusId? }` | Host icon-only ghost action. `label` is the accessible name + tooltip; `pressed` maps to `aria-pressed` for toggles. |
| `ui.button` | `{ label, variant?, icon?, onClick, disabled?, focusId? }` | Text action; `variant`: `default` \| `primary` \| `danger`. |
| `ui.copyButton` | `{ value, label, copiedLabel?, icon?, focusId? }` | Host clipboard copy (`writeClipboard` with LAN-HTTP fallback + transient copied feedback). `value` may be a `() => string` getter read at click time; `label` is the accessible name. |
| `ui.card` | `{ children, label? }` | Paper card surface (host `.side-card` vocabulary). |
| `ui.cardHead` | `{ icon?, tone?, title, titleVariant?, titleAs?, meta?, badges?, actions? }` | Card header row: icon tile, title, metadata, badges and trailing actions. `titleVariant: 'mono'` for index/path-like titles; `titleAs` picks heading level (`h2`–`h6`, default `h3`). |
| `ui.badge` | `{ text, tone?, icon? }` | Pill badge. |
| `ui.dot` | `(tone?)` | Status indicator dot. |
| `ui.note` | `{ tone?, icon?, text }` | Inline callout: description quote, safety note, warning or error. |
| `ui.caption` | `{ icon?, text }` | Muted caption / footer line. |
| `ui.divider` | — | Hairline separator. |
| `ui.searchField` | `{ value, placeholder, ariaLabel, onInput, focusId? }` | Controlled search input; `onInput(nextValue)` receives the next string. Host keeps element identity, focus, selection and IME across re-renders. |
| `ui.settingsGroup` | `{ title, description?, children }` | Bordered settings section with a head (title + optional description); children are `settingsRow` nodes. Host `.settings-group` vocabulary (2.12). |
| `ui.settingsRow` | `{ title, hint?, stack?, children }` | Settings row: title + hint on the left, `children` control on the right; `stack: true` stacks the control under the text for wide inputs. `hint` accepts inline nodes (e.g. a `linkButton`). (2.12) |
| `ui.switch` | `{ checked, label, onChange, disabled?, focusId? }` | Accessible on/off switch (`role="switch"`, `aria-checked`). `label` is the accessible name; the visible title lives in `settingsRow`. (2.12) |
| `ui.textField` | `{ value, label, placeholder?, onCommit, disabled?, focusId? }` | Controlled text input that commits on blur / Enter and cancels on Escape; the host keeps the draft while focused and syncs to `value` when unfocused. (2.12) |
| `ui.linkButton` | `{ label, onClick, disabled?, focusId? }` | Inline text-link action (host reset-link styling), e.g. a reset-to-default affordance inside a row hint. (2.12) |
| `ui.chips` | `{ ariaLabel, items: [{ id, label, count?, tone?, pressed?, onClick, focusId? }] }` | Filter chips in an accessible toggle group; host keys each chip by `id` so `pressed` updates in place. |
| `ui.list` | `{ title, count?, label?, children }` | Card-shaped list surface with header. |
| `ui.group` | `{ title, count?, tone?, children }` | List group header + row container. |
| `ui.row` | `{ icon?, tone?, title, titleVariant?, description?, meta?, badges?, trailing?, chevron?, onClick?, selected?, disabled?, focusId? }` | List row. With `onClick` the primary region is one button and `chevron` renders the trailing affordance; `trailing` actions are rendered only on non-clickable rows (never nested buttons). `selected` → `aria-current` on clickable rows, `data-selected` otherwise. `meta` is a short string list (e.g. source, size, time). |
| `ui.distribution` | `{ segments: [{ key?, label, count, tone? }], ariaLabel? }` | Stacked distribution bar + legend with counts and an accessible text alternative. |
| `ui.copyField` | `{ label, value, badges?, copyable?, focusId? }` | Labelled mono path/URL with host copy button + transient check feedback; wraps/stacks below narrow widths. `copyable: false` hides the copy button. |
| `ui.detailHeader` | `{ backLabel, onBack, actions?, focusId? }` | Detail-view top row with a back button (default focus target) and trailing actions. |
| `ui.markdown` | `{ text }` | Host `<Markdown>` renderer: full host pipeline (GFM, code highlighting, math), host link gate, raw HTML shown as inert text. The plugin passes the file body (strip frontmatter in plugin data logic). |
| `ui.emptyState` | `{ icon?, title, description?, action? }` | Empty state with an optional action node (e.g. `ui.button({ label: 'Retry', onClick })`). |
| `ui.skeleton` | `{ variant?: 'list' \| 'detail', label? }` | Host-owned `aria-busy` loading skeleton; `input` itself is optional. `label` announces what is loading. |
| `ui.icon` | `{ name, label? }` | Host icon glyph for custom placements. `label` renders an accessible label; omitted = decorative (`aria-hidden`). |

### Session settings

Plugin API 2.12 adds the read side of declared per-session settings to
`PluginPanelViewContext` (live getters, like `cwd` / `services`):

```ts
interface PluginPanelViewContext {
  /** Effective values (schema defaults + explicit overrides); undefined when
   *  this plugin declares no active sessionSettings section. */
  readonly sessionSettings?: Readonly<Record<string, boolean | string>>
  /** Explicit non-default overrides only (decides reset-link visibility). */
  readonly explicitSessionSettings?: Readonly<Record<string, boolean | string>>
  /** False while the session cannot accept writes (dormant / terminated). */
  readonly sessionSettingsEditable?: boolean
}
```

- `sessionSettings` is absent when the plugin is disabled/incompatible, when
  its `sessionSettings` contribution is suppressed (e.g. a shadowed memory
  provider), or when it declares none — hide the settings group in that case.
- Writes go through `host.updateSessionSettings(sessionId, patch)` (see
  [client-ui.md](client-ui.md#session-settings-plugin-api-212)); the host
  validates against the same manifest schema and broadcasts the updated
  session, which re-renders the view with fresh values. Maintain a local busy
  flag while the write is in flight and surface errors with
  `services.notify('error', …)`.
- `settingsGroup` / `settingsRow` / `switch` / `textField` / `linkButton`
  render the same rows as Session Settings. Drive titles, descriptions,
  placeholders, defaults and keys from the plugin's own manifest
  `contributes.sessionSettings` section so there is one schema source.
- Enum settings have no panel primitive yet (no consumer); the host Settings
  page still renders them.

## Focus, scroll, IME and accessibility

- **View transitions.** `page.viewKey` is the host's scroll/focus key. Changing
  the key (e.g. list → detail) saves the old view's scroll and focuses the new
  view's default target (`detailHeader`'s back button or the first `focusId`);
  returning restores scroll and focuses the row whose `focusId` matches the
  remembered id. A missing target focuses the page root.
- **Search input.** `ui.searchField` is controlled: the host keeps the same
  input element across re-renders, so typing, selection and IME composition
  survive an `invalidate()` per keystroke.
- **Keyboard.** Buttons, rows (`onClick`), chips and the detail back button
  use native button semantics (Enter/Space activation, focus ring, disabled
  state). Use `onClick` rows for navigable list items; put extra actions in
  `trailing` on a non-clickable row instead of nesting buttons.
- **Focus restore.** Give the originating row a `focusId` and the detail
  header / back button its own; the host handles the round trip.
- **State semantics.** `pressed` → `aria-pressed`; `selected` on a clickable
  row → `aria-current`; `skeleton` → `aria-busy`; `distribution` exposes its
  legend as text; `chips` is a labelled toggle group; icons with no `label`
  are `aria-hidden`.

## Internationalization

- **Host chrome** (copy/copied/loading, aria labels, unknown-node fallback)
  uses the host `pluginUi` dictionary — the plugin passes no English strings
  for host behavior.
- **Plugin domain copy** stays in the plugin's own `pluginPanels` dictionary
  and is resolved through `context.services.translate` /
  `translatePlural` with an English fallback. `services.locale` gives the
  active app locale id for locale-sensitive formatting (relative times, store
  titles); it is a live getter — read it during `render()` rather than
  caching it in `create()`.
- **Locale switches** update `services`/`locale` and the host re-renders the
  retained view; read `services.locale`/`translate` during `render()` (do not
  cache them in `create()`, and do not call `invalidate()` for a locale switch
  — the host already re-renders on the services change).
- Relative times should be formatted from `services.locale` (tests inject
  deterministic locale/time instead of relying on the machine).

## Security and rendering rules

- The host maps **known node types and a whitelisted prop set explicitly**; it
  never spreads arbitrary node props onto DOM elements and never uses
  `dangerouslySetInnerHTML`.
- Text props/title/description/note/caption render as React text. Markdown is
  rendered through the host `<Markdown>` pipeline inside the app's
  `ResourceLinkProvider` (with the session cwd), so relative file links
  resolve and http(s) links open through the host link gate; raw HTML in
  Markdown is shown as inert text.
- Copy actions use the host clipboard helper (including its fallback for
  non-secure origins) and host feedback state.
- Internal CSS class names used by the renderer are not a public contract.
  Plugins that need a custom layout compose host nodes; they do not add
  stylesheets or inline styles.

## Relation to raw DOM panels

`registerPanel` stays unchanged: the host calls the mount with a container
and context and the plugin owns the DOM, cleanup and styling (see
[client-ui.md](client-ui.md)). Both registration kinds share:

- the same panel manifest declaration (`contributes.panels`),
- the same overlay/side-panel hosts and `close()` behavior,
- the same `PluginPanelServices` (`notify`, `watchGitSnapshot`,
  `watchPanelState`, `watchPanelMedia`, `translate`, `translatePlural`,
  `locale`),
- the same activation lifetime (unregistered on disable/uninstall/teardown).

A new panel should use `registerPanelView`; migrate a DOM panel when it needs
host design-language parity, Markdown, icons, host focus/IME or the copy
helper, or when its hand-rolled DOM is drifting from the host UI.

## Testing the tree

Use `createTestPanelUiKit()` from `@claude-react-web/plugin-testkit` to get a
DOM-free typed `host.ui` whose builders return plain nodes, and
`createTestClientHostApi()` to record `registerPanelView` registrations. See
[testing.md](testing.md#panel-ui-kit).
