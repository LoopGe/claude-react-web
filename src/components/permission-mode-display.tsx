// Shared presentation for permission modes — icon + human-readable label.
//
// The user-facing surface is three presets (Ask / Auto / Bypass), but the
// wire still accepts the full SDK vocabulary for persisted sessions, old
// clients and agent definitions. Every legacy value is projected onto its
// nearest preset here, so labels, icons and descriptions have exactly one
// source: PERMISSION_PRESETS (text keys) + the `common` dictionary they name.

import type { ReactElement } from 'react'
import type { PermissionMode } from '../types'
import {
  PERMISSION_PRESETS,
  SDK_PERMISSION_MODES,
  isAcceptedPermissionMode,
  presetForMode,
  type PermissionPreset,
  type PermissionPresetId,
  type PermissionPresetTextKey,
} from '../../shared/permission-modes'
import {
  IconCheckCircle,
  IconHand,
  IconOctagonAlert,
  IconShield,
} from './icons/ToolIcons'

function presetById(id: PermissionPresetId): PermissionPreset {
  return PERMISSION_PRESETS.find((preset) => preset.id === id)!
}

/** Minimal translator contract: any bound `t` from `useT` satisfies it,
 *  because `common` keys are in every namespace's accepted key union. */
type PresetText = (key: PermissionPresetTextKey) => string

function labelsByMode(pick: (preset: PermissionPreset) => string): Record<PermissionMode, string> {
  return Object.fromEntries(
    SDK_PERMISSION_MODES.map((mode) => [mode, pick(presetById(presetForMode(mode)))]),
  ) as Record<PermissionMode, string>
}

/** Compact label for chip bodies, context menus and selects. The preset id is
 *  a stable identifier, not translated copy. */
// eslint-disable-next-line react-refresh/only-export-components -- shared constants tightly coupled with this file's components
export const PERMISSION_MODE_SHORT_LABELS: Record<PermissionMode, string> = labelsByMode((preset) => preset.id)

/** Long label for aria-label / tooltips. Legacy modes render the preset they
 *  project onto, never the old SDK wording; an unknown runtime string stays
 *  raw instead of rendering an empty chip. */
// eslint-disable-next-line react-refresh/only-export-components -- shared helper tightly coupled with this file's components
export function permissionModeLabel(mode: PermissionMode | undefined, t: PresetText): string {
  if (!mode) return t(presetById('ask').labelKey)
  if (!isAcceptedPermissionMode(mode)) return mode
  return t(presetById(presetForMode(mode)).labelKey)
}

/** Short label with a raw-enum fallback, mirroring `permissionModeLabel` so
 *  an unexpected runtime mode string never renders an empty chip body. */
// eslint-disable-next-line react-refresh/only-export-components -- shared helper tightly coupled with this file's components
export function permissionModeShortLabel(mode: PermissionMode): string {
  return PERMISSION_MODE_SHORT_LABELS[mode] ?? mode
}

/** One-line consequence summary for the preset a mode projects onto. */
// eslint-disable-next-line react-refresh/only-export-components -- shared helper tightly coupled with this file's components
export function permissionPresetDescription(mode: PermissionMode | undefined, t: PresetText): string {
  return t(presetById(presetForMode(mode)).descriptionKey)
}

/** Small SVG glyph for a permission mode. Unknown runtime values render a
 *  neutral shield so icon-only chips never become blank. */
export function PermissionModeIcon({
  mode,
  size = 13,
}: {
  mode: PermissionMode
  size?: number
}): ReactElement {
  if (!isAcceptedPermissionMode(mode)) return <IconShield size={size} aria-hidden />

  switch (presetForMode(mode)) {
    case 'ask':
      return <IconHand size={size} aria-hidden />
    case 'auto':
      return <IconCheckCircle size={size} aria-hidden />
    case 'bypass':
      return <IconOctagonAlert size={size} aria-hidden />
    default:
      return <IconShield size={size} aria-hidden />
  }
}
