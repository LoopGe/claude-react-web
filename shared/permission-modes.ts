// Canonical permission-mode vocabulary shared by the server (session routes,
// agent-definition store) and the browser (forms, chips). Lives in shared/ so
// the client form and the server cannot drift apart — the historical
// agent-definition list hand-copied these values and invented a non-SDK
// `'disabled'` mode.
//
// `import type` is erased at compile time, so the SDK never enters the browser
// bundle. The `satisfies readonly PermissionMode[]` assertion gives compile-
// time lockstep with @anthropic-ai/claude-agent-sdk: if the SDK adds, removes,
// or renames a mode, tsc fails here instead of silently drifting.

import type { PermissionMode } from './sdk-shapes/index.js'

/** Every SDK permission mode this host accepts on the wire. `plan` is NOT
 *  here: planning is not a permission mode or a session state — the model
 *  submits individual plans for human review with SubmitPlan instead. Legacy
 *  values stay accepted for persisted sessions, old clients and agent
 *  definitions; they are no longer offered to users. */
export const SDK_PERMISSION_MODES = [
  'default',
  'acceptEdits',
  'bypassPermissions',
  'dontAsk',
  'auto',
] as const satisfies readonly PermissionMode[]

/** Union of all SDK permission modes this host accepts. */
export type SdkAgentPermissionMode = (typeof SDK_PERMISSION_MODES)[number]

/** User-facing presets. The picker is deliberately smaller than the SDK
 *  vocabulary: Ask / Auto / Bypass, ordered from least to most permissive. */
export type PermissionPresetId = 'ask' | 'auto' | 'bypass'

/** Dictionary keys for the preset label/description, spelled out here so
 *  `shared/` keeps no dependency on the dictionary tables. The `useT` call
 *  sites type-check this union against `common`, so the two lists cannot drift
 *  silently. */
export type PermissionPresetTextKey =
  | 'permissionMode.ask.label'
  | 'permissionMode.ask.description'
  | 'permissionMode.auto.label'
  | 'permissionMode.auto.description'
  | 'permissionMode.bypass.label'
  | 'permissionMode.bypass.description'

export interface PermissionPreset {
  id: PermissionPresetId
  mode: SdkAgentPermissionMode
  /** Dictionary key in `common`. */
  labelKey: PermissionPresetTextKey
  /** Dictionary key in `common`. */
  descriptionKey: PermissionPresetTextKey
}

export const PERMISSION_PRESETS: readonly PermissionPreset[] = [
  {
    id: 'ask',
    mode: 'default',
    labelKey: 'permissionMode.ask.label',
    descriptionKey: 'permissionMode.ask.description',
  },
  {
    id: 'auto',
    mode: 'auto',
    labelKey: 'permissionMode.auto.label',
    descriptionKey: 'permissionMode.auto.description',
  },
  {
    id: 'bypass',
    mode: 'bypassPermissions',
    labelKey: 'permissionMode.bypass.label',
    descriptionKey: 'permissionMode.bypass.description',
  },
] as const satisfies readonly PermissionPreset[]

/** New sessions start in Auto. This is only a creation default: legacy
 *  sessions that carry no permissionMode keep the broker's `default` fallback. */
export const DEFAULT_NEW_SESSION_PERMISSION_MODE = 'auto' as const satisfies SdkAgentPermissionMode

/** Project an accepted SDK mode onto the nearest user-facing preset. Legacy
 *  `acceptEdits` behaves closest to Auto; `dontAsk` is safest as Ask.
 *  Unknown runtime values fall back to Ask. */
export function presetForMode(mode: SdkAgentPermissionMode | string | undefined): PermissionPresetId {
  switch (mode) {
    case 'default':
    case 'dontAsk':
      return 'ask'
    case 'acceptEdits':
    case 'auto':
      return 'auto'
    case 'bypassPermissions':
      return 'bypass'
    default:
      return 'ask'
  }
}

/** The one SDK mode a preset writes. Kept as a switch so a new preset id
 *  fails type-checking until it is given a canonical mode. */
export function canonicalModeForPreset(id: PermissionPresetId): SdkAgentPermissionMode {
  switch (id) {
    case 'ask':
      return 'default'
    case 'auto':
      return 'auto'
    case 'bypass':
      return 'bypassPermissions'
  }
}

export function isAcceptedPermissionMode(value: unknown): value is SdkAgentPermissionMode {
  return typeof value === 'string' && (SDK_PERMISSION_MODES as readonly string[]).includes(value)
}

/** True only for the three canonical modes the UI may write. */
export function isPresetPermissionMode(value: unknown): value is SdkAgentPermissionMode {
  return typeof value === 'string' && (['default', 'auto', 'bypassPermissions'] as readonly string[]).includes(value)
}

/** Canonical error-message fragment listing the accepted modes. */
export function permissionModeList(modes: readonly PermissionMode[] = SDK_PERMISSION_MODES): string {
  return modes.join(', ')
}
