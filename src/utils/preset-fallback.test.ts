import { describe, it, expect } from 'vitest'
import { isPresetResolutionError, withoutPreset } from './preset-fallback'
import type { ApiError } from '../transport/types'
import type { NewSessionForm } from '../types'

const apiError = (status: number, message: string): ApiError => {
  const err = new Error(message) as ApiError
  err.status = status
  return err
}

describe('isPresetResolutionError', () => {
  it('detects a 400 preset not-found', () => {
    expect(isPresetResolutionError(apiError(400, 'preset "gone" not found'))).toBe(true)
  })

  it('detects a 400 preset invalid', () => {
    expect(isPresetResolutionError(apiError(400, 'preset "broken" is invalid'))).toBe(true)
  })

  it('detects a 400 disabled agent', () => {
    expect(isPresetResolutionError(apiError(400, 'agent "off" is disabled'))).toBe(true)
  })

  it('ignores other 400s (validation errors must not be masked)', () => {
    expect(isPresetResolutionError(apiError(400, "thinking must be {type:'adaptive'}"))).toBe(false)
    expect(isPresetResolutionError(apiError(400, 'permissionMode must be one of plan, default'))).toBe(false)
    expect(isPresetResolutionError(apiError(400, 'maxTurns must be a positive integer'))).toBe(false)
  })

  it('ignores non-400 statuses with a preset-shaped message', () => {
    expect(isPresetResolutionError(apiError(500, 'preset "gone" not found'))).toBe(false)
    expect(isPresetResolutionError(apiError(404, 'preset "gone" not found'))).toBe(false)
  })

  it('ignores non-object errors', () => {
    expect(isPresetResolutionError(undefined)).toBe(false)
    expect(isPresetResolutionError(null)).toBe(false)
    expect(isPresetResolutionError('preset "gone" not found')).toBe(false)
  })
})

describe('withoutPreset', () => {
  it('strips the preset name', () => {
    const form: NewSessionForm = { preset: 'gone', model: 'claude-sonnet-4-6', agent: 'helper' }
    const stripped = withoutPreset(form)
    expect(stripped).not.toHaveProperty('preset')
    expect(stripped).toEqual({ model: 'claude-sonnet-4-6', agent: 'helper' })
  })

  it('clears agent when it equals the preset (preset-owned persona)', () => {
    const stripped = withoutPreset({ preset: 'gone', agent: 'gone' })
    expect(stripped).not.toHaveProperty('preset')
    expect(stripped.agent).toBeUndefined()
  })

  it('keeps a differing agent (mid-session persona switch)', () => {
    const stripped = withoutPreset({ preset: 'gone', agent: 'helper' })
    expect(stripped.agent).toBe('helper')
  })

  it('does not mutate the source form', () => {
    const form: NewSessionForm = { preset: 'gone', agent: 'gone' }
    withoutPreset(form)
    expect(form).toEqual({ preset: 'gone', agent: 'gone' })
  })
})