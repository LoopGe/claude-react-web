// server/providers/native/prompt/behavior.test.ts
import { describe, expect, it } from 'vitest'
import { BEHAVIOR_SECTIONS } from './behavior.js'

describe('BEHAVIOR_SECTIONS', () => {
  it('is intentionally empty', () => {
    expect(BEHAVIOR_SECTIONS).toEqual([])
  })
})
