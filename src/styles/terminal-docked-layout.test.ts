// @vitest-environment node
// The docked terminal panel is portaled into `.side-page-slot`, so the
// overlay-card rule `.terminal-overlay > .terminal-panel` — the only place
// that declares `display: flex; flex-direction: column; overflow: hidden` —
// never matches it. Without those declarations `.terminal-body` (flex: 1,
// min-height: 0) falls back to content height, and content height is
// self-amplifying: FitAddon measures the parent's computed height and adds a
// row every observer tick. The body and the local xterm then grow without
// bound; the server rejects the >200-row resize, leaving the browser screen
// far larger than the panel (clipped output, persistent terminal-error).
//
// Pure file reading, same pattern as preview-host-height.test.ts.

import { describe, expect, it } from 'vitest'
import { readCss, standaloneRuleBodies } from './contrast-test-utils'

describe('docked terminal panel bounds its xterm body', () => {
  it('.side-page-slot > .terminal-panel is a clipping flex column', () => {
    const bodies = standaloneRuleBodies(readCss('side-panel.css'), '.side-page-slot > .terminal-panel')
    expect(bodies.length, 'standalone ".side-page-slot > .terminal-panel { … }" rule').toBeGreaterThan(0)
    for (const body of bodies) {
      expect(body).toMatch(/display:\s*flex/)
      expect(body).toMatch(/flex-direction:\s*column/)
      expect(body).toMatch(/overflow:\s*hidden/)
      expect(body).toMatch(/(?:^|\n)\s*min-height:\s*0;/)
    }
  })

  it('.terminal-body stays the bounded flex child', () => {
    const bodies = standaloneRuleBodies(readCss('terminal.css'), '.terminal-body')
    expect(bodies.length, 'standalone ".terminal-body { … }" rule').toBeGreaterThan(0)
    for (const body of bodies) {
      expect(body).toMatch(/flex:\s*1/)
      expect(body).toMatch(/(?:^|\n)\s*min-height:\s*0;/)
      // A height would re-introduce the content-sized chain.
      expect(body).not.toMatch(/(?:^|\n)\s*height:\s*[^;]+;/)
    }
  })
})
