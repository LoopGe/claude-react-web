// Pure builders for the host-rendered plugin panel tree (plugin API 2.10).
//
// These mirror the public `PluginPanelUiKit` / node types in
// `packages/plugin-api/src/client.ts` and are pure: no DOM, no React, no
// plugin state. The host renderer (`panel-ui.tsx`) interprets the returned
// plain objects with its own components. Plugins never create or mutate DOM.

import type { PluginSessionSettingValue } from '../../shared/app-plugins/session-settings.js'
import type { PluginPanelServices } from './panel-registry'

export type PluginPanelTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'alt'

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
  | 'lock'
  | 'trash'
  | 'plus'
  | 'download'
  | 'edit'
  | 'user'

export type PluginPanelChild =
  | PluginPanelNode
  | string
  | null
  | false
  | undefined
  | readonly PluginPanelChild[]

export interface PluginPanelNode {
  readonly type: string
  readonly props: Readonly<Record<string, unknown>>
  readonly children?: PluginPanelChild
}

export interface PluginPanelChipItem {
  id: string
  label: string
  count?: number
  tone?: PluginPanelTone
  pressed?: boolean
  onClick: () => void
  focusId?: string
}

export interface PluginPanelDistributionSegment {
  key?: string
  label: string
  count: number
  tone?: PluginPanelTone
}

export interface PluginPanelUiKit {
  page(input: {
    key?: string
    viewKey?: string
    label?: string
    children: PluginPanelChild
  }): PluginPanelNode
  header(input: {
    key?: string
    title: string
    count?: number
    subtitle?: string
    actions?: PluginPanelChild
  }): PluginPanelNode
  iconButton(input: {
    key?: string
    icon: PluginPanelIconName
    label: string
    onClick: () => void
    pressed?: boolean
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode
  button(input: {
    key?: string
    label: string
    variant?: 'default' | 'primary' | 'danger'
    icon?: PluginPanelIconName
    onClick: () => void
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode
  copyButton(input: {
    key?: string
    value: string | (() => string)
    label: string
    copiedLabel?: string
    icon?: PluginPanelIconName
    focusId?: string
  }): PluginPanelNode
  card(input: {
    key?: string
    label?: string
    children: PluginPanelChild
  }): PluginPanelNode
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
  badge(input: {
    key?: string
    text: string
    tone?: PluginPanelTone
    icon?: PluginPanelIconName
  }): PluginPanelNode
  dot(tone?: PluginPanelTone): PluginPanelNode
  note(input: {
    key?: string
    tone?: PluginPanelTone
    icon?: PluginPanelIconName
    text: string
  }): PluginPanelNode
  caption(input: {
    key?: string
    icon?: PluginPanelIconName
    text: string
  }): PluginPanelNode
  divider(): PluginPanelNode
  searchField(input: {
    key?: string
    value: string
    placeholder: string
    ariaLabel: string
    onInput: (value: string) => void
    focusId?: string
  }): PluginPanelNode
  settingsGroup(input: {
    key?: string
    title: string
    description?: string
    children: PluginPanelChild
  }): PluginPanelNode
  settingsRow(input: {
    key?: string
    title: string
    hint?: PluginPanelChild
    stack?: boolean
    children: PluginPanelChild
  }): PluginPanelNode
  switch(input: {
    key?: string
    checked: boolean
    label: string
    onChange: (next: boolean) => void
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode
  textField(input: {
    key?: string
    value: string
    label: string
    placeholder?: string
    onCommit: (next: string) => void
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode
  linkButton(input: {
    key?: string
    label: string
    onClick: () => void
    disabled?: boolean
    focusId?: string
  }): PluginPanelNode
  chips(input: {
    key?: string
    ariaLabel: string
    items: readonly PluginPanelChipItem[]
  }): PluginPanelNode
  list(input: {
    key?: string
    title: string
    count?: number
    label?: string
    children: PluginPanelChild
  }): PluginPanelNode
  group(input: {
    key?: string
    title: string
    count?: number
    tone?: PluginPanelTone
    children: PluginPanelChild
  }): PluginPanelNode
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
  distribution(input: {
    key?: string
    segments: readonly PluginPanelDistributionSegment[]
    ariaLabel?: string
  }): PluginPanelNode
  copyField(input: {
    key?: string
    label: string
    value: string
    badges?: PluginPanelChild
    copyable?: boolean
    focusId?: string
  }): PluginPanelNode
  detailHeader(input: {
    key?: string
    backLabel: string
    onBack: () => void
    actions?: PluginPanelChild
    focusId?: string
  }): PluginPanelNode
  markdown(input: {
    key?: string
    text: string
  }): PluginPanelNode
  emptyState(input: {
    key?: string
    icon?: PluginPanelIconName
    title: string
    description?: string
    action?: PluginPanelNode
  }): PluginPanelNode
  skeleton(input?: {
    key?: string
    variant?: 'list' | 'detail'
    label?: string
  }): PluginPanelNode
  icon(input: {
    key?: string
    name: PluginPanelIconName
    label?: string
  }): PluginPanelNode
}

export interface PluginPanelViewContext {
  readonly pluginId: string
  readonly panelId: string
  readonly sessionId: string
  readonly cwd: string | undefined
  readonly services: PluginPanelServices | undefined
  readonly sessionSettings?: Readonly<Record<string, PluginSessionSettingValue>>
  readonly explicitSessionSettings?: Readonly<Record<string, PluginSessionSettingValue>>
  readonly sessionSettingsEditable?: boolean
  invalidate(): void
  close(): void
}

export interface PluginPanelView {
  render(): PluginPanelNode
  dispose?(): void
}

export interface PluginPanelViewDefinition {
  create(context: PluginPanelViewContext): PluginPanelView
}

function node(type: string, props: Record<string, unknown>, children?: PluginPanelChild): PluginPanelNode {
  return children === undefined ? { type, props } : { type, props, children }
}

/** Pure builders returned as `host.ui`. Keep this signature set in lockstep
 *  with `PluginPanelUiKit` in `packages/plugin-api/src/client.ts`. */
export const panelUi: PluginPanelUiKit = {
  page({ children, ...props }) {
    return node('page', props, children)
  },
  header(props) {
    return node('header', { ...props })
  },
  iconButton(props) {
    return node('iconButton', { ...props })
  },
  button(props) {
    return node('button', { ...props })
  },
  copyButton(props) {
    return node('copyButton', { ...props })
  },
  card({ children, ...props }) {
    return node('card', props, children)
  },
  cardHead(props) {
    return node('cardHead', { ...props })
  },
  badge(props) {
    return node('badge', { ...props })
  },
  dot(tone = 'neutral') {
    return node('dot', { tone })
  },
  note(props) {
    return node('note', { ...props })
  },
  caption(props) {
    return node('caption', { ...props })
  },
  divider() {
    return node('divider', {})
  },
  searchField(props) {
    return node('searchField', { ...props })
  },
  settingsGroup({ children, ...props }) {
    return node('settingsGroup', props, children)
  },
  settingsRow({ children, ...props }) {
    return node('settingsRow', props, children)
  },
  switch(props) {
    return node('switch', { ...props })
  },
  textField(props) {
    return node('textField', { ...props })
  },
  linkButton(props) {
    return node('linkButton', { ...props })
  },
  chips(props) {
    return node('chips', { ...props })
  },
  list({ children, ...props }) {
    return node('list', props, children)
  },
  group({ children, ...props }) {
    return node('group', props, children)
  },
  row(props) {
    return node('row', { ...props })
  },
  distribution(props) {
    return node('distribution', { ...props })
  },
  copyField(props) {
    return node('copyField', { ...props })
  },
  detailHeader(props) {
    return node('detailHeader', { ...props })
  },
  markdown(props) {
    return node('markdown', { ...props })
  },
  emptyState(props) {
    return node('emptyState', { ...props })
  },
  skeleton(input) {
    return node('skeleton', { ...(input ?? {}) })
  },
  icon(props) {
    return node('icon', { ...props })
  },
}
