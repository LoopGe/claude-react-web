// Helpers for the generic per-session plugin settings surface
// (`contributes.sessionSettings`). Pure and shared by the server (route,
// session record persistence, command context) and the client renderer.

import type {
  PluginSessionSettingsContribution,
  PluginSessionSettingsProperty,
} from './contributions.js'

export type PluginSessionSettingValue = boolean | string
/** Explicit per-session overrides keyed by plugin id, then property key. */
export type PluginSessionSettingsMap = Record<string, Record<string, PluginSessionSettingValue>>

/** Max length of one string setting value (guards the session record). */
export const SESSION_SETTING_STRING_MAX = 4096

/** True when the string contains an ASCII control character (C0 range) or DEL/C1. */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function propsOf(
  sections: readonly PluginSessionSettingsContribution[],
): Map<string, PluginSessionSettingsProperty> {
  const props = new Map<string, PluginSessionSettingsProperty>()
  for (const section of sections) {
    for (const prop of section.properties) props.set(prop.key, prop)
  }
  return props
}

function valueMatchesProperty(prop: PluginSessionSettingsProperty, value: unknown): value is PluginSessionSettingValue {
  if (prop.type === 'boolean') return typeof value === 'boolean'
  if (typeof value !== 'string') return false
  if (prop.type === 'enum') return prop.enum?.includes(value) === true
  return true
}

export type PluginSessionSettingsPatchResult =
  | { ok: true; patch: Record<string, PluginSessionSettingValue | null> }
  | { ok: false; error: string }

/** Validate an untrusted patch body against the declared session-settings
 *  sections. `null` clears a key back to the schema default. Only declared
 *  keys are accepted; types (including enum membership) must match. */
export function validatePluginSessionSettingsPatch(
  sections: readonly PluginSessionSettingsContribution[],
  raw: unknown,
): PluginSessionSettingsPatchResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'settings patch must be an object' }
  }
  const props = propsOf(sections)
  const patch: Record<string, PluginSessionSettingValue | null> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const prop = props.get(key)
    if (!prop) return { ok: false, error: `unknown session setting '${key}'` }
    if (value === null) {
      patch[key] = null
      continue
    }
    if (prop.type === 'boolean') {
      if (typeof value !== 'boolean') return { ok: false, error: `session setting '${key}' must be a boolean` }
      patch[key] = value
      continue
    }
    if (typeof value !== 'string') {
      return { ok: false, error: `session setting '${key}' must be a string` }
    }
    if (hasControlChars(value)) {
      return { ok: false, error: `session setting '${key}' contains invalid characters` }
    }
    if (value.length > SESSION_SETTING_STRING_MAX) {
      return { ok: false, error: `session setting '${key}' is too long` }
    }
    if (prop.type === 'enum') {
      if (!prop.enum?.includes(value)) {
        return { ok: false, error: `session setting '${key}' must be one of: ${(prop.enum ?? []).join(', ')}` }
      }
    }
    patch[key] = value
  }
  return { ok: true, patch }
}

/** Apply a validated patch to one plugin's explicit settings map. Returns
 *  undefined when no explicit value remains (delete the plugin entry). */
export function applyPluginSessionSettingsPatch(
  current: Record<string, PluginSessionSettingValue> | undefined,
  patch: Record<string, PluginSessionSettingValue | null>,
): Record<string, PluginSessionSettingValue> | undefined {
  const next: Record<string, PluginSessionSettingValue> = { ...(current ?? {}) }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key]
    else next[key] = value
  }
  return Object.keys(next).length > 0 ? next : undefined
}

/** Effective settings for a session: schema defaults overlaid with validated
 *  explicit values (only declared keys / matching types survive). */
export function effectivePluginSessionSettings(
  sections: readonly PluginSessionSettingsContribution[],
  explicit: Record<string, unknown> | undefined,
): Record<string, PluginSessionSettingValue> {
  const out: Record<string, PluginSessionSettingValue> = {}
  const props = propsOf(sections)
  for (const [key, prop] of props) {
    if (prop.default !== undefined) out[key] = prop.default
  }
  if (explicit) {
    for (const [key, value] of Object.entries(explicit)) {
      const prop = props.get(key)
      if (prop && valueMatchesProperty(prop, value)) out[key] = value
    }
  }
  return out
}

/** Whether a session currently accepts per-session plugin-settings writes.
 *  Session Settings disables its controls and panel views report
 *  `sessionSettingsEditable: false` when this is false. */
export function isPluginSessionSettingsEditable(
  session: { running: boolean; terminated: boolean },
): boolean {
  return session.running && !session.terminated
}
