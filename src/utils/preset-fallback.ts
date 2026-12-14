import type { ApiError } from '../transport/types'
import type { NewSessionForm } from '../types'

/** True when a create POST failed because the body's `preset` (or the agent
 *  definition it named) no longer resolves. Only that narrow 400 may be
 *  retried without the preset — every other 400 (validation errors) must
 *  surface unchanged. */
export function isPresetResolutionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as Partial<ApiError>
  if (e.status !== 400) return false
  const message = typeof e.message === 'string' ? e.message : ''
  return /preset ".*" (not found|is invalid)/.test(message) || /agent ".*" is disabled/.test(message)
}

/** Create-form body with the dead preset reference removed. The session
 *  snapshot already carries the composition the source ran with, so the retry
 *  recreates it from those fields. An `agent` equal to the preset name was
 *  preset-owned (the create route fills it when omitted) and is cleared with
 *  it; a differing agent is an explicit mid-session switch and stays. */
export function withoutPreset(form: NewSessionForm): NewSessionForm {
  const { preset: _preset, ...rest } = form
  return form.agent && form.agent === form.preset ? { ...rest, agent: undefined } : rest
}