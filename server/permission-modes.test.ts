import { describe, expect, it } from 'vitest'
import {
  ACCEPTED_PERMISSION_MODES,
  isAcceptedPermissionMode,
} from './permission-modes.js'
import {
  DEFAULT_NEW_SESSION_PERMISSION_MODE,
  PERMISSION_PRESETS,
  canonicalModeForPreset,
  isPresetPermissionMode,
  presetForMode,
} from '../shared/permission-modes.js'

describe('permission mode allowlists', () => {
  it('accepts every SDK execution mode — planning is not a permission mode', () => {
    expect(ACCEPTED_PERMISSION_MODES).toEqual([
      'default',
      'acceptEdits',
      'bypassPermissions',
      'dontAsk',
      'auto',
    ])
    expect(isAcceptedPermissionMode('auto')).toBe(true)
    expect(isAcceptedPermissionMode('default')).toBe(true)
    expect(isAcceptedPermissionMode('plan')).toBe(false)
  })

  it('offers three ordered presets and defaults new sessions to Auto', () => {
    expect(PERMISSION_PRESETS.map((p) => p.id)).toEqual(['ask', 'auto', 'bypass'])
    expect(PERMISSION_PRESETS.map((p) => p.mode)).toEqual([
      'default',
      'auto',
      'bypassPermissions',
    ])
    expect(DEFAULT_NEW_SESSION_PERMISSION_MODE).toBe('auto')
    expect(isPresetPermissionMode('auto')).toBe(true)
    expect(isPresetPermissionMode('acceptEdits')).toBe(false)
  })

  it('projects every legacy mode onto its nearest preset', () => {
    expect(presetForMode('default')).toBe('ask')
    expect(presetForMode('dontAsk')).toBe('ask')
    expect(presetForMode('acceptEdits')).toBe('auto')
    expect(presetForMode('auto')).toBe('auto')
    expect(presetForMode('bypassPermissions')).toBe('bypass')
    expect(presetForMode('nope')).toBe('ask')
  })

  it('maps each preset back to exactly one canonical SDK mode', () => {
    expect(canonicalModeForPreset('ask')).toBe('default')
    expect(canonicalModeForPreset('auto')).toBe('auto')
    expect(canonicalModeForPreset('bypass')).toBe('bypassPermissions')
  })
})
