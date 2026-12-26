import { describe, expect, it } from 'vitest'
import { HOST_PLUGIN_API_VERSION } from './manifest.js'
import { PLUGIN_API_VERSION } from '../../packages/plugin-api/src/types.js'

describe('plugin API version', () => {
  it('pins the published SDK version to the host API version', () => {
    expect(PLUGIN_API_VERSION).toBe(HOST_PLUGIN_API_VERSION)
  })

  it('carries the current 2.11 binary panel-media contract', () => {
    expect(HOST_PLUGIN_API_VERSION).toBe('2.11.0')
  })
})
