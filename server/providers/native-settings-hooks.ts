// Settings-file hooks bridge loader — the opt-in compatibility bridge for
// Claude Code settings-file hooks (native-only plan Phase 3a, the DSH
// hooks-claude-code contract). An EXPLICIT user-configured path
// (config.claudeHooksPath), read ONCE at spawn: no auto-discovery of
// ~/.claude/settings.json, no user/project merge, no live reload. Command
// handlers only, on the events with a real native dispatch seam; one invalid
// matcher regex refuses the WHOLE file; an unreadable/invalid file refuses
// loudly but never blocks the session (the caller starts hookless).
//
// Host-side (reads a user path, logs through the host logger); the neutral
// core consumes the snapshot through NativeSettingsHooksPort.

import { readFileSync } from 'node:fs'
import {
  validateSessionHooksConfig,
  SUPPORTED_HOOK_EVENTS,
  NATIVE_NO_TRIGGER_HOOK_EVENTS,
  type HookEvent,
  type SessionHooksConfig,
} from '../../shared/hooks.js'
import { isPlainObject } from '../../shared/type-guards.js'
import { createLogger } from '../log.js'

const log = createLogger('native-settings-hooks')

/** The events with a real native dispatch seam — DERIVED from the shared
 *  no-trigger list (the same source the HooksPanel note reads), never a
 *  hand-copied table: the engine's trigger set grows, and a stale copy would
 *  silently drop live hooks. Settings-file events outside this set are
 *  skipped with a warning — bridging them would be a lie. */
export const BRIDGE_HOOK_EVENTS: ReadonlySet<HookEvent> = new Set(
  SUPPORTED_HOOK_EVENTS.filter((e) => !NATIVE_NO_TRIGGER_HOOK_EVENTS.includes(e)),
)

/** The known non-command hook types — the only types the bridge skips with a
 *  warning. Any other type value is the validator's refusal territory. */
const NON_COMMAND_HOOK_TYPES: ReadonlySet<string> = new Set(['http', 'prompt', 'agent'])

export interface SettingsFileHooksResult {
  /** The spawn-time snapshot (empty on any refusal). */
  config: SessionHooksConfig
  /** Per-item skips (non-command types, non-trigger events, empty groups). */
  warnings: string[]
  /** Whole-file refusal (unreadable, invalid JSON, invalid matcher regex,
   *  validation failure). The session still starts — without these hooks. */
  error?: string
}

/** Load one settings-file hooks config. Accepts a settings object's `hooks`
 *  key or a bare hooks.json map. Never throws. */
export function loadSettingsFileHooks(path: string): SettingsFileHooksResult {
  const warnings: string[] = []
  const refuse = (error: string): SettingsFileHooksResult => {
    for (const w of warnings) log.warn(w)
    log.warn(error)
    return { config: {}, warnings, error }
  }

  let doc: unknown
  try {
    let raw = readFileSync(path, 'utf8')
    // Windows editors write a UTF-8 BOM; JSON.parse throws on it (the
    // mcp-routes / claude/contributions.ts sibling-reader idiom).
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
    doc = JSON.parse(raw)
  } catch (e) {
    return refuse(`settings-file hooks: cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`)
  }
  let hooksDoc: unknown
  if (isPlainObject(doc) && 'hooks' in doc) {
    hooksDoc = doc.hooks
  } else if (isPlainObject(doc) && (Object.keys(doc).length === 0 || Object.keys(doc).some((k) => SUPPORTED_HOOK_EVENTS.includes(k as HookEvent)))) {
    // A bare hooks.json map, classified by KEY VOCABULARY (known event names),
    // never by value shape: a settings doc with a top-level array
    // (additionalDirectories…) is not a hooks map, and a malformed map with
    // known event keys rides through to the validator's structural refusal.
    hooksDoc = doc
  } else {
    // A settings document with no hooks key (model/permissions/env/…) —
    // nothing to bridge, one clear warning instead of per-key noise.
    warnings.push(`settings-file hooks: ${path} has no hooks key — nothing bridged`)
    log.warn(warnings[0])
    return { config: {}, warnings }
  }
  if (!isPlainObject(hooksDoc)) {
    return refuse(`settings-file hooks: ${path} has no hooks object`)
  }

  // Filter to bridge events + command handlers. Structural oddities pass
  // through to the shared validator (one source of validation truth); an
  // invalid matcher regex refuses the whole file HERE (the DSH contract —
  // the engine's per-matcher degrade is not the bridge's semantics).
  const filtered: Record<string, unknown> = {}
  for (const [event, matchers] of Object.entries(hooksDoc)) {
    if (!SUPPORTED_HOOK_EVENTS.includes(event as HookEvent)) {
      // An UNKNOWN event (a typo) is the validator's wholesale refusal, not
      // a no-trigger skip — the diagnostic must not misdirect at a seam.
      filtered[event] = matchers
      continue
    }
    if (!BRIDGE_HOOK_EVENTS.has(event as HookEvent)) {
      warnings.push(`settings-file hooks: event ${event} has no native trigger — ignored`)
      continue
    }
    if (!Array.isArray(matchers)) {
      filtered[event] = matchers
      continue
    }
    const groups: unknown[] = []
    for (const m of matchers) {
      if (!isPlainObject(m)) {
        groups.push(m)
        continue
      }
      if (typeof m.matcher === 'string') {
        try {
          new RegExp(m.matcher)
        } catch {
          return refuse(`settings-file hooks: invalid matcher regex ${JSON.stringify(m.matcher)} on ${event} — whole file refused`)
        }
      }
      if (!Array.isArray(m.hooks)) {
        groups.push(m)
        continue
      }
      const kept: unknown[] = []
      for (const h of m.hooks) {
        // Only the KNOWN non-command types are skips; a missing, non-string
        // or typo'd type is a structural error the shared validator must
        // refuse wholesale (silently dropping it would no-op a hook the user
        // believes is active).
        if (isPlainObject(h) && typeof h.type === 'string' && NON_COMMAND_HOOK_TYPES.has(h.type)) {
          warnings.push(`settings-file hooks: ${event} hook type ${h.type} is not bridged (command only) — skipped`)
          continue
        }
        kept.push(h)
      }
      if (kept.length === 0 && m.hooks.length > 0) {
        warnings.push(`settings-file hooks: ${event} matcher group left empty after filtering — dropped`)
        continue
      }
      groups.push({ ...m, hooks: kept })
    }
    filtered[event] = groups
  }

  const validated = validateSessionHooksConfig(filtered)
  if (!validated.ok) {
    return refuse(`settings-file hooks: ${path} refused: ${validated.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`)
  }
  for (const w of warnings) log.warn(w)
  return { config: validated.value, warnings }
}
