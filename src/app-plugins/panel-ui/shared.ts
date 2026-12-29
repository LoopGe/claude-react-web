// Shared helpers, icon mapping and render context for the plugin panel renderer.

import { createContext, createElement, useContext, type ComponentType } from 'react'
import type { PluginPanelIconName, PluginPanelNode, PluginPanelTone } from '../panel-ui-builders'
import {
  IconAlertCircle,
  IconArrowLeft,
  IconBrain,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconDownload,
  IconExternalLink,
  IconFileText,
  IconFolder,
  IconInfo,
  IconLayers,
  IconLock,
  IconMessageCircle,
  IconNotebook,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTrash,
  IconUser,
  IconX,
} from '../../components/icons/ToolIcons'

type IconComponent = ComponentType<{ size?: number }>

const ICONS: Record<PluginPanelIconName, IconComponent> = {
  book: IconNotebook,
  message: IconMessageCircle,
  brain: IconBrain,
  refresh: IconRefresh,
  copy: IconCopy,
  check: IconCheck,
  search: IconSearch,
  close: IconX,
  alert: IconAlertCircle,
  info: IconInfo,
  chevronLeft: IconChevronLeft,
  chevronRight: IconChevronRight,
  chevronDown: IconChevronDown,
  arrowLeft: IconArrowLeft,
  externalLink: IconExternalLink,
  file: IconFileText,
  folder: IconFolder,
  clock: IconClock,
  tag: IconLayers,
  lock: IconLock,
  layers: IconLayers,
  settings: IconSettings,
  trash: IconTrash,
  plus: IconPlus,
  download: IconDownload,
  edit: IconPencil,
  user: IconUser,
}

export function IconGlyph({ name, size = 14 }: { name: unknown; size?: number }) {
  const key = typeof name === 'string' && name in ICONS
    ? (name as PluginPanelIconName)
    : 'info'
  return createElement(ICONS[key], { size })
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export function tone(value: unknown): PluginPanelTone | undefined {
  return value === 'neutral' || value === 'accent' || value === 'ok'
    || value === 'warn' || value === 'danger' || value === 'alt'
    ? (value as PluginPanelTone)
    : undefined
}

export function fn(value: unknown): (() => void) | undefined {
  return typeof value === 'function' ? (value as () => void) : undefined
}

export function isNode(value: unknown): value is PluginPanelNode {
  return !!value && typeof value === 'object'
    && typeof (value as { type?: unknown }).type === 'string'
    && !!(value as { props?: unknown }).props
    && typeof (value as { props?: unknown }).props === 'object'
}

/** Stable React key for a child: explicit node `key`, then `focusId`, then
 *  array index. */
export function childKey(child: unknown, index: number): string {
  if (isNode(child)) {
    const key = str(child.props.key)
    if (key !== undefined) return key
    const focusId = str(child.props.focusId)
    if (focusId !== undefined) return focusId
  }
  return `i${index}`
}

export interface PanelRenderActions {
  recordFocus(focusId?: string): void
  recordScroll(top: number): void
}

export const PanelRenderContext = createContext<PanelRenderActions>({
  recordFocus: () => {},
  recordScroll: () => {},
})

export function usePanelRender(): PanelRenderActions {
  return useContext(PanelRenderContext)
}
