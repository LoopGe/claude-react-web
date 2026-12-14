import { describe, expect, it } from 'vitest'
import { shouldConfirmQuit } from './quit-confirmation.js'

describe('shouldConfirmQuit', () => {
  it('asks when the inspection reports active work', () => {
    expect(shouldConfirmQuit({ activeTasks: true })).toBe(true)
  })

  it('does not ask for an idle host', () => {
    expect(shouldConfirmQuit({ activeTasks: false })).toBe(false)
  })

  it('treats a failed or missing inspection as active work', () => {
    expect(shouldConfirmQuit('unknown')).toBe(true)
  })
})