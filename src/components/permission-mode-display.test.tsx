import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import type { ReactElement } from 'react'
import {
  PERMISSION_MODE_SHORT_LABELS,
  PermissionModeIcon,
  permissionModeLabel,
  permissionModeShortLabel,
  permissionPresetDescription,
} from './permission-mode-display'
import { bindT } from '../../shared/i18n/runtime'
import { commonT } from '../test-utils/i18n'
import type { PermissionMode } from '../types'

const zhT = bindT('zh', 'common')

function svgHtml(ui: ReactElement): string {
  const { container } = render(ui)
  return container.innerHTML
}

describe('permission-mode-display', () => {
  it('labels only the three presets, projecting legacy modes onto them', () => {
    expect(permissionModeLabel('default', commonT)).toBe('Always ask')
    expect(permissionModeLabel('auto', commonT)).toBe('Ask when needed')
    expect(permissionModeLabel('bypassPermissions', commonT)).toBe('Allow everything')
    expect(permissionModeLabel('acceptEdits', commonT)).toBe('Ask when needed')
    expect(permissionModeLabel('dontAsk', commonT)).toBe('Always ask')
  })

  it('resolves preset copy from the active locale, not a baked English map', () => {
    expect(permissionModeLabel('default', zhT)).toBe('总是询问')
    expect(permissionModeLabel('bypassPermissions', zhT)).toBe('允许一切')
    expect(permissionPresetDescription('default', zhT)).toBe('每次需要授权的工具调用都先确认。')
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
    expect(permissionModeLabel(undefined, commonT)).toBe('Always ask')
    expect(permissionModeLabel('nope' as PermissionMode, commonT)).toBe('nope')
  })

  it('permissionModeShortLabel falls back to the raw mode rather than rendering empty', () => {
    expect(permissionModeShortLabel('dontAsk')).toBe('ask')
    expect(permissionModeShortLabel('nope' as PermissionMode)).toBe('nope')
  })

  it('describes the consequence of the projected preset', () => {
    expect(permissionPresetDescription('default', commonT)).toMatch(/Confirm each tool call/)
    expect(permissionPresetDescription('acceptEdits', commonT)).toMatch(/Only risky actions/)
    expect(permissionPresetDescription('dontAsk', commonT)).toMatch(/Confirm each tool call/)
    expect(permissionPresetDescription('bypassPermissions', commonT)).toMatch(/Unrestricted internet access/)
  })
})
