// Browser-only host API types.
//
// Kept out of `types.ts` on purpose: the shared manifest module is typechecked
// by the host's DOM-free Node program, and `HTMLElement` would drag lib.dom
// into it. The package entry re-exports these, so the public SDK surface is
// unchanged.

import type {
  PluginCommandContext,
  PluginCommandResult,
  PluginEffectHost,
  PluginSessionSettingValue,
} from './types.js'
import type { RpcClient, RpcClientOptions, RpcContract } from './rpc.js'

export interface PluginPanelStateUpdate {
  /** Host-assigned monotonic revision for this panel/session. */
  revision: number
  state: unknown
}

/** One validated, bounded RPC contract event delivered to a panel. */
export interface PluginPanelRpcEvent {
  rpcId: string
  event: string
  sessionId?: string
  data: unknown
}

/** One decoded binary media frame pushed by the plugin service through
 *  `PluginCtx.panelMedia.publish` (plugin API 2.11). `bytes` is a Uint8Array
 *  view of the encoded payload (e.g. JPEG bytes for `image/jpeg`); frames are
 *  latest-wins — there is no history replay. */
export interface PluginPanelMediaUpdate {
  streamId: string
  seq: number
  mimeType: string
  width: number
  height: number
  capturedAt: number
  bytes: Uint8Array
}

/** Host services a panel may use. Each entry is optional so a plugin keeps
 *  working against an older host with its own fallback. */
export interface PluginPanelServices {
  notify?(level: 'info' | 'success' | 'error', message: string): void
  /** Pushed Git snapshots. `@claude-react-web/plugin-client` provides the
   *  typed `watchGitSnapshots` wrapper and frame type. */
  watchGitSnapshot?(listener: (frame: unknown) => void): () => void
  /** Subscribe to plugin-published panel state for this panel + session
   *  (see `PluginCtx.panelState.publish`). Absent on older hosts → poll RPC. */
  watchPanelState?(
    pluginId: string,
    panelId: string,
    listener: (update: PluginPanelStateUpdate) => void,
  ): () => void
  /** Subscribe to binary media frames the plugin service published for this
   *  plugin + declared panel + session through `PluginCtx.panelMedia.publish`
   *  (plugin API 2.11). Frames are latest-wins (no history), ≤256 KiB,
   *  `image/jpeg` only, ≤12 fps / ≤4 MiB/s. Absent on older hosts → fall back
   *  (e.g. polling). Returns an unsubscribe fn. */
  watchPanelMedia?(
    pluginId: string,
    panelId: string,
    listener: (update: PluginPanelMediaUpdate) => void,
  ): () => void
  /** Subscribe to RPC contract events (plugin API 2.13). Optional; absent on
   *  older hosts. Prefer `host.rpc(contract, options).events.on(...)` when the
   *  client half has the host API in scope. */
  watchRpcEvent?(
    pluginId: string,
    rpcId: string,
    listener: (event: PluginPanelRpcEvent) => void,
  ): () => void
  /** Resolve a key in the host's shared plugin-panel namespace; pass an
   *  English fallback for hosts without a translator. */
  translate?(key: string, params?: Record<string, string | number>): string
  translatePlural?(base: string, count: number, params?: Record<string, string | number>): string
  /** Active app locale id (e.g. `en` / `zh`). Live in panel views and
   *  settings-page mounts; absent on older hosts — fall back to the host
   *  translator or `navigator.language`. */
  locale?: string
}

/** Context handed to a panel's mount function. */
export interface PluginPanelContext {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  /** Close the host surface that owns this panel. */
  close(): void
  services?: PluginPanelServices
}

/** Mount the panel's DOM into `container`; return a cleanup function. */
export type PluginPanelMount = (
  container: HTMLElement,
  context: PluginPanelContext,
) => void | (() => void) | Promise<void | (() => void)>

// ── Host-rendered panel tree (plugin API 2.10) ─────────────────────────

/** Closed tone set shared by badges, dots, notes, distribution segments and
 *  tone-tinted row/card-head icons. The host maps each value to its existing
 *  status tokens (`neutral` = quiet/neutral ink, `accent` = brand accent,
 *  `ok` / `warn` / `danger` = status inks, `alt` = the alternate accent ink
 *  used for reference/secondary distinction). */
export type PluginPanelTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'alt'

/** Named host icons accepted by the tree builders (`ui.row`, `ui.badge`,
 *  `ui.iconButton`, …). Names come from the host's own icon surface; the
 *  published table is documented in `docs/plugin-api/panel-ui.md`. Unknown
 *  names at runtime fall back to a neutral glyph (never hand-drawn SVG). */
export type PluginPanelIconName =
  | 'book'
  | 'message'
  | 'brain'
  | 'refresh'
  | 'copy'
  | 'check'
  | 'search'
  | 'close'
  | 'alert'
  | 'info'
  | 'chevronLeft'
  | 'chevronRight'
  | 'chevronDown'
  | 'arrowLeft'
  | 'externalLink'
  | 'file'
  | 'folder'
  | 'clock'
  | 'tag'
  | 'layers'
  | 'settings'
  | 'trash'
  | 'plus'
  | 'download'
  | 'edit'
  | 'lock'
  | 'user'

/** Any child accepted by a tree node: a node, a plain text string, a
 *  conditional falsy value (filtered out), or a (nested) array. */
export type PluginPanelChild =
  | PluginPanelNode
  | string
  | null
  | false
  | undefined
  | readonly PluginPanelChild[]

/** A plain tree node returned by a `host.ui` builder. The host renders it
 *  with its own React components; plugins never create or mutate DOM. `props`
 *  is host-interpreted per node `type` — do not construct nodes by hand. */
export interface PluginPanelNode {
  readonly type: string
  readonly props: Readonly<Record<string, unknown>>
  readonly children?: PluginPanelChild
}

/** One filter chip in `ui.chips({ items })`. The host keys the element by
 *  `id`, so `pressed` updates in place without losing focus. */
export interface PluginPanelChipItem {
  id: string
  label: string
  count?: number
  tone?: PluginPanelTone
  pressed?: boolean
  onClick: () => void
  focusId?: string
}

/** One segment of `ui.distribution({ segments })`. `count` is the absolute
 *  count for the segment's legend label; the host scales the bar widths. */
export interface PluginPanelDistributionSegment {
  key?: string
  label: string
  count: number
  tone?: PluginPanelTone
}

/** Host-rendered UI primitives for plugin panels (plugin API 2.10).
 *
 *  Every builder is a pure host function returning a plain `PluginPanelNode`;
 *  the host renders the tree with its own components, design tokens, focus
 *  management, icons, Markdown pipeline and clipboard helper. Plugins own
 *  data, RPC and interaction state only — never DOM, CSS or SVG.
 *
 *  `host.ui` is **panel-only**: settings pages keep the DOM mount plus the
 *  settings-page CSS kit (`docs/plugin-api/client-ui.md`). Every builder
 *  accepts an optional `key` for stable React reconciliation; interactive /
 *  focusable builders accept `focusId` for host-managed focus restore. */
export interface PluginPanelUiKit {
  /** Root scroll column (side-panel page grammar). The host remembers scroll
   *  position per `viewKey`, restores focus to the previous `focusId` on
   *  return, and fills the panel slot. */
  page(input: {
    key?: string
    viewKey?: string
    label?: string
    children: PluginPanelChild
  }): PluginPanelNode

  /** Page header: title, optional count pill, subtitle and icon actions. */
  header(input: {
    key?: string
    title: string
    count?: number
    subtitle?: string
    actions?: PluginPanelChild
  }): PluginPanelNode

  /** Host icon-only ghost action (host button sizing, focus ring). `pressed`
   *  maps to `aria-pressed` for toggle actions; `label` is the accessible name
   *  and tooltip. */
  iconButton(input: {
    key?: string
    icon: PluginPanelIconName
    label: string
    onClick: () => void
    pressed?: boolean
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode

  /** Standard text action (`default` / `primary` / `danger`). */
  button(input: {
    key?: string
    label: string
    variant?: 'default' | 'primary' | 'danger'
    icon?: PluginPanelIconName
    onClick: () => void
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode

  /** Host clipboard copy button (host `writeClipboard` with its LAN-HTTP
   *  fallback and local copied feedback). `value` may be a getter read at
   *  click time. `label` is the accessible name; `copiedLabel` overrides the
   *  transient copied tooltip when provided. */
  copyButton(input: {
    key?: string
    value: string | (() => string)
    label: string
    copiedLabel?: string
    icon?: PluginPanelIconName
    focusId?: string
  }): PluginPanelNode

  /** Paper card surface (host `.side-card` vocabulary). */
  card(input: {
    key?: string
    label?: string
    children: PluginPanelChild
  }): PluginPanelNode

  /** Card header row: optional icon tile, title, metadata, badges and trailing
   *  actions. `titleVariant: 'mono'` renders index/path-like titles in the mono
   *  face; `titleAs` picks the heading level (default `h3`). */
  cardHead(input: {
    key?: string
    icon?: PluginPanelIconName
    tone?: PluginPanelTone
    title: string
    titleVariant?: 'default' | 'mono'
    titleAs?: 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
    meta?: string
    badges?: PluginPanelChild
    actions?: PluginPanelChild
  }): PluginPanelNode

  /** Pill badge. */
  badge(input: {
    key?: string
    text: string
    tone?: PluginPanelTone
    icon?: PluginPanelIconName
  }): PluginPanelNode

  /** Small status indicator dot. */
  dot(tone?: PluginPanelTone): PluginPanelNode

  /** Inline callout: description quote, safety note, warning or error. */
  note(input: {
    key?: string
    tone?: PluginPanelTone
    icon?: PluginPanelIconName
    text: string
  }): PluginPanelNode

  /** Muted caption / footer line. */
  caption(input: {
    key?: string
    icon?: PluginPanelIconName
    text: string
  }): PluginPanelNode

  /** Hairline separator. */
  divider(): PluginPanelNode

  /** Controlled search input. The host keeps the element identity, focus,
   *  selection and IME state across re-renders; `onInput` receives the next
   *  value. */
  searchField(input: {
    key?: string
    value: string
    placeholder: string
    ariaLabel: string
    onInput: (value: string) => void
    focusId?: string
  }): PluginPanelNode

  /** Bordered settings section with a head (title + optional description) and
   *  `settingsRow` children. Host `.settings-group` vocabulary. */
  settingsGroup(input: {
    key?: string
    title: string
    description?: string
    children: PluginPanelChild
  }): PluginPanelNode

  /** Settings row: title + optional hint on the left, `children` control on
   *  the right (`stack: true` stacks the control under the text for wide
   *  inputs). `hint` accepts inline nodes (e.g. a `linkButton`). */
  settingsRow(input: {
    key?: string
    title: string
    hint?: PluginPanelChild
    stack?: boolean
    children: PluginPanelChild
  }): PluginPanelNode

  /** Accessible on/off switch (`role="switch"`, `aria-checked`). `label` is
   *  the accessible name; the visible row title lives in `settingsRow`. */
  switch(input: {
    key?: string
    checked: boolean
    label: string
    onChange: (next: boolean) => void
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode

  /** Controlled text input that commits on blur / Enter and cancels on
   *  Escape. The host keeps the draft while focused and syncs it to `value`
   *  when unfocused, so a host refresh cannot overwrite typing. */
  textField(input: {
    key?: string
    value: string
    label: string
    placeholder?: string
    onCommit: (next: string) => void
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode

  /** Inline text-link action (host `.settings-reset-link` styling), e.g. a
   *  "reset to default" affordance inside a settings row hint. */
  linkButton(input: {
    key?: string
    label: string
    onClick: () => void
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode

  /** Filter chips in an accessible toggle group; host keys each chip by `id`
   *  so `pressed` updates in place. */
  chips(input: {
    key?: string
    ariaLabel: string
    items: readonly PluginPanelChipItem[]
  }): PluginPanelNode

  /** Card-shaped list surface with a header (title + optional count). */
  list(input: {
    key?: string
    title: string
    count?: number
    label?: string
    children: PluginPanelChild
  }): PluginPanelNode

  /** List group: a group header (title, count, tone) followed by a row
   *  container. */
  group(input: {
    key?: string
    title: string
    count?: number
    tone?: PluginPanelTone
    children: PluginPanelChild
  }): PluginPanelNode

  /** List row. With `onClick` the primary region is a single button and
   *  `chevron` renders the trailing affordance; `trailing` actions are only
   *  rendered for non-clickable rows (never nested buttons). `selected` maps
   *  to `aria-current` on clickable rows and `data-selected` otherwise. */
  row(input: {
    key?: string
    focusId?: string
    icon?: PluginPanelIconName
    tone?: PluginPanelTone
    title: string
    titleVariant?: 'default' | 'mono'
    description?: string
    meta?: readonly string[]
    badges?: PluginPanelChild
    trailing?: PluginPanelChild
    chevron?: boolean
    onClick?: () => void
    selected?: boolean
    disabled?: boolean
  }): PluginPanelNode

  /** Stacked distribution bar + legend with counts and an accessible text
   *  alternative. */
  distribution(input: {
    key?: string
    segments: readonly PluginPanelDistributionSegment[]
    ariaLabel?: string
  }): PluginPanelNode

  /** Labelled mono path/URL with a host copy button and transient feedback;
   *  wraps/stacks below narrow widths. `badges` renders beside the label. */
  copyField(input: {
    key?: string
    label: string
    value: string
    badges?: PluginPanelChild
    copyable?: boolean
    focusId?: string
  }): PluginPanelNode

  /** Detail-view top row with a back button (the default focus target) and
   *  trailing actions. */
  detailHeader(input: {
    key?: string
    backLabel: string
    onBack: () => void
    actions?: PluginPanelChild
    focusId?: string
  }): PluginPanelNode

  /** Host `<Markdown>` renderer: full host pipeline, host link gate, raw HTML
   *  shown as inert text, fenced code highlighting. */
  markdown(input: {
    key?: string
    text: string
  }): PluginPanelNode

  /** Empty state with an optional action node. */
  emptyState(input: {
    key?: string
    icon?: PluginPanelIconName
    title: string
    description?: string
    action?: PluginPanelNode
  }): PluginPanelNode

  /** Host-owned `aria-busy` loading skeleton. */
  skeleton(input?: {
    key?: string
    variant?: 'list' | 'detail'
    label?: string
  }): PluginPanelNode

  /** Host icon glyph for custom placements. `label` renders as an accessible
   *  label; omitted = decorative (`aria-hidden`). */
  icon(input: {
    key?: string
    name: PluginPanelIconName
    label?: string
  }): PluginPanelNode
}

/** Context handed to a tree view's `create()`. `cwd`, `services` and the
 *  session-settings getters are LIVE (they follow session updates / locale
 *  changes without recreating the view); `locale` is read from
 *  `services.locale`. */
export interface PluginPanelViewContext {
  readonly pluginId: string
  readonly panelId: string
  readonly sessionId: string
  /** Live session cwd (getter); follows relocation without recreating the view. */
  readonly cwd: string | undefined
  /** Live host services (getter); locale / translate / toast updates are visible. */
  readonly services: PluginPanelServices | undefined
  /** Effective values of this plugin's declared `contributes.sessionSettings`
   *  (schema defaults overlaid with the session's explicit overrides). Absent
   *  when the plugin declares none, is not enabled/compatible, or its settings
   *  are suppressed (e.g. a shadowed memory provider). Plugin API 2.12. */
  readonly sessionSettings?: Readonly<Record<string, PluginSessionSettingValue>>
  /** Explicit non-default overrides only (`{}` when none are set; absent when
   *  the plugin has no active settings section). Use to decide whether a
   *  "reset to default" action applies. Plugin API 2.12. */
  readonly explicitSessionSettings?: Readonly<Record<string, PluginSessionSettingValue>>
  /** False while the session cannot accept settings writes (dormant or
   *  terminated), matching Session Settings' own control gate. Plugin API 2.12. */
  readonly sessionSettingsEditable?: boolean
  /** Coalesced re-render request: the host calls `view.render()` again. No-op
   *  after teardown or when the panel is not mounted. */
  invalidate(): void
  /** Close the host overlay/page. */
  close(): void
}

/** A live panel view returned by `PluginPanelViewDefinition.create()`. */
export interface PluginPanelView {
  /** Pure, synchronous: read plugin state and return the current tree. Called
   *  on mount and after each `invalidate()`. */
  render(): PluginPanelNode
  /** Optional teardown after the host unmounts the tree. */
  dispose?(): void
}

/** Preferred panel registration (plugin API 2.10): the host creates one view
 *  per `(pluginId, panelId, sessionId)` and renders the returned tree with its
 *  own React components. */
export interface PluginPanelViewDefinition {
  /** Called once per view lifetime. Synchronous; must not do async work
   *  inline (start it from an effect and call `context.invalidate()` when the
   *  state changes). */
  create(context: PluginPanelViewContext): PluginPanelView
}

/** The error `sessionRpc` throws. The host's class carries the same `code`
 *  and `status`; this published interface lets a plugin type its catch
 *  branches without importing host internals. */
export interface SessionRpcError extends Error {
  readonly code: string
  readonly status?: number
}

export interface PluginClientHostApi extends PluginEffectHost {
  readonly pluginId: string
  readonly version: string
  executeCommand(commandId: string, context?: Partial<PluginCommandContext>): Promise<PluginCommandResult>
  /** Read this plugin's session-scoped data through the client-safe session
   *  RPC route. Only the plugin's declared `clientData` command is reachable;
   *  the result is data, never a host-rendered command result. Throws a
   *  `SessionRpcError` on failure.
   *  @deprecated since plugin API 2.13 — use `host.rpc(contract, options)`. */
  sessionRpc(sessionId: string, op: string, params?: unknown): Promise<unknown>
  /** Call a typed RPC contract registered by this plugin's service half via
   *  `ctx.rpc.register(contract, handlers)` (plugin API 2.13). Method names,
   *  inputs, outputs, and declared errors are typed from the contract;
   *  failures throw an `RpcCallError` (see `isRpcCallError`). `options.sessionId`
   *  is used by session-scoped methods/events. */
  rpc<C extends RpcContract>(contract: C, options?: RpcClientOptions): RpcClient<C>
  /** Write a partial patch to THIS plugin's per-session settings (`null`
   *  clears one key back to the schema default). The host validates against
   *  the plugin's declared `contributes.sessionSettings` schema (and the
   *  active memory provider's `resolve`) before persisting; rejects on
   *  failure. Scoped to the calling plugin's id; the updated values arrive
   *  through `PluginPanelViewContext.sessionSettings`. Plugin API 2.12. */
  updateSessionSettings(
    sessionId: string,
    patch: Record<string, PluginSessionSettingValue | null>,
  ): Promise<void>
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
  registerPanel(panelId: string, mount: PluginPanelMount): () => void
  /** Register the DOM surface for a page declared in `contributes.settingsPages` inside Plugin Center. */
  registerSettingsPage(pageId: string, mount: PluginPanelMount): () => void
  /** Host-rendered panel tree builders (plain objects; the host renders React).
   *  Panel-only — see `docs/plugin-api/panel-ui.md`. */
  readonly ui: PluginPanelUiKit
  /** Preferred panel registration (plugin API 2.10): host renders the UI tree
   *  returned by `definition.create(ctx).render()`. One surface per panel id:
   *  re-registering a view replaces the previous view, but a DOM
   *  `registerPanel` mount already registered for the same panel id wins — the
   *  view registration is ignored with a warning and returns a no-op disposer. */
  registerPanelView(panelId: string, definition: PluginPanelViewDefinition): () => void
}