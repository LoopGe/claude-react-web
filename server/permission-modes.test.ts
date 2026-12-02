import { describe, expect, it } from 'vitest'
import {
  isUserSelectablePermissionMode,
  USER_SELECTABLE_PERMISSION_MODES,
} from './permission-modes.js'

describe('permission mode allowlists', () => {
  it('lists only execution modes — planning is not a permission mode', () => {
    expect(USER_SELECTABLE_PERMISSION_MODES).toEqual([
      'default',
      'acceptEdits',
      'bypassPermissions',
      'dontAsk',
      'auto',
    ])
    expect(isUserSelectablePermissionMode('auto')).toBe(true)
    expect(isUserSelectablePermissionMode('default')).toBe(true)
    expect(isUserSelectablePermissionMode('plan')).toBe(false)
  })
})
