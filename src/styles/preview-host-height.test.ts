// @vitest-environment node
// Both static-message preview hosts embed the real MessageList, whose Virtuoso
// scroller is height:100% with no intrinsic height. Against a content-sized
// card the whole wrap/stage/messages chain resolves to 0 and only the preview
// header renders (the question-preview eye action shipped exactly that bug:
// a 44px card with a 0px body). Each host therefore needs a DEFINITE height
// while a preview is on screen — the search panel only in its has-preview
// state (short hit lists stay content-sized), the question-preview card always
// (it exists only to host a preview).

import { describe, expect, it } from 'vitest'
import { readCss, standaloneRuleBodies } from './contrast-test-utils'

const HOSTS = [
  { selector: '.search-overlay > .search-panel.has-preview', file: 'search-panel.css' },
  { selector: '.panel-overlay > .panel-overlay-card:has(> .search-preview)', file: 'overlays.css' },
] as const

describe('static preview hosts carry a definite height', () => {
  it.each(HOSTS)('$selector declares height: 100%', ({ selector, file }) => {
    const bodies = standaloneRuleBodies(readCss(file), selector)
    expect(bodies.length, `standalone "${selector} { … }" rule in ${file}`).toBeGreaterThan(0)
    for (const body of bodies) {
      // Anchored so max-height/min-height: 100% cannot satisfy it.
      expect(body).toMatch(/(?:^|\n)\s*height:\s*100%;/)
    }
  })
})
