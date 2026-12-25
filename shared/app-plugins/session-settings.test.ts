import { describe, expect, it } from 'vitest'
import type { PluginSessionSettingsContribution } from './contributions.js'
import {
  applyPluginSessionSettingsPatch,
  effectivePluginSessionSettings,
  validatePluginSessionSettingsPatch,
} from './session-settings.js'

const sections: PluginSessionSettingsContribution[] = [{
  id: 'test.plugin.memory',
  title: 'Memory',
  properties: [
    { key: 'enabled', type: 'boolean', title: 'Enabled', default: true },
    { key: 'dir', type: 'string', title: 'Directory' },
    { key: 'mode', type: 'enum', title: 'Mode', enum: ['select', 'off'], default: 'select' },
  ],
}]

describe('validatePluginSessionSettingsPatch', () => {
  it('accepts declared keys with matching types and null clears', () => {
    const r = validatePluginSessionSettingsPatch(sections, {
      enabled: false,
      dir: '~/mem',
      mode: 'off',
      cleared: undefined,
    })
    // unknown key `cleared` is rejected — run the valid shape separately below
    expect(r.ok).toBe(false)
    const ok = validatePluginSessionSettingsPatch(sections, { enabled: false, dir: '~/mem', mode: 'off' })
    expect(ok).toEqual({ ok: true, patch: { enabled: false, dir: '~/mem', mode: 'off' } })
    const clears = validatePluginSessionSettingsPatch(sections, { enabled: null, dir: null })
    expect(clears).toEqual({ ok: true, patch: { enabled: null, dir: null } })
  })

  it('rejects non-objects, unknown keys, type mismatches, invalid enums and control chars', () => {
    for (const bad of [null, [], 'x', 3]) {
      expect(validatePluginSessionSettingsPatch(sections, bad)).toMatchObject({ ok: false })
    }
    expect(validatePluginSessionSettingsPatch(sections, { bogus: true })).toMatchObject({ ok: false })
    expect(validatePluginSessionSettingsPatch(sections, { enabled: 'yes' })).toMatchObject({ ok: false })
    expect(validatePluginSessionSettingsPatch(sections, { dir: true })).toMatchObject({ ok: false })
    expect(validatePluginSessionSettingsPatch(sections, { mode: 'other' })).toMatchObject({ ok: false })
    expect(validatePluginSessionSettingsPatch(sections, { dir: 'a\nb' })).toMatchObject({ ok: false })
    expect(validatePluginSessionSettingsPatch(sections, { dir: 'x'.repeat(5000) })).toMatchObject({ ok: false })
  })
})

describe('applyPluginSessionSettingsPatch', () => {
  it('merges, clears and collapses an empty map to undefined', () => {
    expect(applyPluginSessionSettingsPatch(undefined, { enabled: false })).toEqual({ enabled: false })
    expect(applyPluginSessionSettingsPatch({ enabled: false, dir: 'x' }, { dir: null })).toEqual({ enabled: false })
    expect(applyPluginSessionSettingsPatch({ enabled: false }, { enabled: null })).toBeUndefined()
  })
})

describe('effectivePluginSessionSettings', () => {
  it('overlays valid explicit values on schema defaults and ignores invalid persisted entries', () => {
    expect(effectivePluginSessionSettings(sections, undefined)).toEqual({ enabled: true, mode: 'select' })
    expect(effectivePluginSessionSettings(sections, { enabled: false, dir: '~/mem' })).toEqual({
      enabled: false,
      mode: 'select',
      dir: '~/mem',
    })
    expect(effectivePluginSessionSettings(sections, { enabled: 'nope', mode: 'other', bogus: 1 })).toEqual({
      enabled: true,
      mode: 'select',
    })
  })
})
