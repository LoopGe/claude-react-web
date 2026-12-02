import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import type { ReactElement } from 'react'
import {
  PERMISSION_MODE_LABELS,
  PERMISSION_MODE_SHORT_LABELS,
  PermissionModeIcon,
  permissionModeLabel,
  permissionModeShortLabel,
  permissionPresetDescription,
} from './permission-mode-display'
import type { PermissionMode } from '../types'

function svgHtml(ui: ReactElement): string {
  const { container } = render(ui)
  return container.innerHTML
}

describe('permission-mode-display', () => {
  it('labels only the three presets, projecting legacy modes onto them', () => {
    expect(PERMISSION_MODE_LABELS.default).toBe('Always ask')
    expect(PERMISSION_MODE_LABELS.auto).toBe('Ask when needed')
    expect(PERMISSION_MODE_LABELS.bypassPermissions).toBe('Allow everything')
    expect(PERMISSION_MODE_LABELS.acceptEdits).toBe('Ask when needed')
    expect(PERMISSION_MODE_LABELS.dontAsk).toBe('Always ask')
    expect(Object.values(PERMISSION_MODE_LABELS)).not.toContain('Lockdown')
  })

  it('exposes short labels that are the preset ids, not raw SDK enums', () => {
    expect(PERMISSION_MODE_SHORT_LABELS.default).toBe('ask')
    expect(PERMISSION_MODE_SHORT_LABELS.auto).toBe('auto')
    expect(PERMISSION_MODE_SHORT_LABELS.bypassPermissions).toBe('bypass')
    expect(PERMISSION_MODE_SHORT_LABELS.acceptEdits).toBe('auto')
    expect(PERMISSION_MODE_SHORT_LABELS.dontAsk).toBe('ask')
  })

  it('renders a distinct glyph per preset and projects legacy modes', () => {
    const ask = svgHtml(<PermissionModeIcon mode="default" />)
    const auto = svgHtml(<PermissionModeIcon mode="auto" />)
    const bypass = svgHtml(<PermissionModeIcon mode="bypassPermissions" />)
    expect(ask).toContain('lucide-hand')
    expect(auto).toContain('lucide-circle-check')
    expect(bypass).toContain('lucide-octagon-alert')
    expect(new Set([ask, auto, bypass]).size).toBe(3)
    expect(svgHtml(<PermissionModeIcon mode="acceptEdits" />)).toBe(auto)
    expect(svgHtml(<PermissionModeIcon mode="dontAsk" />)).toBe(ask)
  })

  it('renders a neutral shield for an unknown runtime mode', () => {
    expect(svgHtml(<PermissionModeIcon mode={'nope' as PermissionMode} />)).toContain('lucide-shield')
  })

  it('permissionModeLabel falls back to the Ask label for missing, raw for unknown', () => {
    expect(permissionModeLabel(undefined)).toBe('Always ask')
    expect(permissionModeLabel('nope' as PermissionMode)).toBe('nope')
  })

  it('permissionModeShortLabel falls back to the raw mode rather than rendering empty', () => {
    expect(permissionModeShortLabel('dontAsk')).toBe('ask')
    expect(permissionModeShortLabel('nope' as PermissionMode)).toBe('nope')
  })

  it('describes the consequence of the projected preset', () => {
    expect(permissionPresetDescription('default')).toMatch(/Confirm each tool call/)
    expect(permissionPresetDescription('acceptEdits')).toMatch(/Only risky actions/)
    expect(permissionPresetDescription('dontAsk')).toMatch(/Confirm each tool call/)
    expect(permissionPresetDescription('bypassPermissions')).toMatch(/Unrestricted internet access/)
  })
})
