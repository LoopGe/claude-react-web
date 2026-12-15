// @vitest-environment node
// Pins the turn minimap rail's centering box to the FULL message stage.
// The header floats over the stage, so its band must be reserved on BOTH
// vertical edges; a one-sided top inset centered the rail half a header too
// low (reported twice from screenshots). A single `inset-block` is what makes
// the symmetry structural instead of two declarations that can drift.

import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'

describe('turn minimap centering box', () => {
  it('reserves the floating header band symmetrically', () => {
    const rule = parseBlocks(readCss('turn-minimap.css'))
      .filter((b) => b.sel === '.turn-minimap')
      .pop()
    expect(rule, '.turn-minimap must exist').toBeTruthy()
    expect(rule!.decls.top).toBeUndefined()
    expect(rule!.decls.bottom).toBeUndefined()
    expect(rule!.decls['inset-block']).toBe('calc(var(--chat-header-h, 0px) + 16px)')
  })
})
