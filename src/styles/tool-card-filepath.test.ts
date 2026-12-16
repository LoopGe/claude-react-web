// Pins the shared two-line card-heading contract (used by every unified card
// and by the click-to-copy file-path heading on Read / NotebookEdit). The
// heading is a flex column with min-width: 0 so long titles / subtitles
// truncate INSIDE the heading instead of painting across the actions cluster.
import { describe, expect, it } from 'vitest'
import { readCss, standaloneRuleBodies } from './contrast-test-utils'

const utilities = readCss('./utilities.css')
const chat = readCss('./chat.css')

function ruleBody(css: string, selector: string): string {
  const bodies = standaloneRuleBodies(css, selector)
  expect(bodies, `exactly one standalone rule: ${selector}`).toHaveLength(1)
  return bodies[0]!
}

describe('file-path card heading (two-line title block)', () => {
  it('lets the heading shrink and ellipsize inside the row', () => {
    const text = ruleBody(chat, '.file-card-text')
    expect(text).toContain('min-width: 64px')
    expect(text).toContain('flex: 1 1 0')
    const name = ruleBody(chat, '.file-card-name')
    expect(name).toContain('overflow: hidden')
    expect(name).toContain('text-overflow: ellipsis')
    expect(name).toContain('white-space: nowrap')
    const sub = ruleBody(chat, '.file-card-sub')
    expect(sub).toContain('overflow: hidden')
    expect(sub).toContain('text-overflow: ellipsis')
    expect(sub).toContain('white-space: nowrap')
  })

  it('keeps the click-to-copy heading reset to plain text with a hover cue', () => {
    const btn = ruleBody(utilities, '.file-card-heading-btn')
    expect(btn).toContain('border: 0')
    expect(btn).toContain('background: none')
    expect(btn).toContain('padding: 0')
    expect(btn).toContain('cursor: pointer')
    expect(btn).toContain('min-width: 0')
    expect(btn).toContain('text-align: left')
    expect(ruleBody(utilities, '.file-card-heading-btn:hover')).toContain('var(--btn-hover-bg)')
    expect(ruleBody(utilities, '.file-card-heading-btn:focus-visible')).toContain('outline: 1px solid var(--accent)')
    expect(ruleBody(utilities, '.tool-card-filepath.copied .file-card-name')).toContain('var(--ok-text)')
  })

  it('keeps the actions cluster (and the eye inside it) unshrinkable', () => {
    expect(ruleBody(utilities, '.tool-card-actions')).toContain('flex-shrink: 0')
    const controls = readCss('./controls.css')
    expect(standaloneRuleBodies(controls, '.icon-btn')[0]).toContain('flex-shrink: 0')
  })

  it('status badges are icon-only dots at every width — no dense collapse tier left', () => {
    expect(ruleBody(utilities, '.tool-status-slot')).toContain('width: var(--size-26px)')
    expect(ruleBody(utilities, '.tool-status-slot')).toContain('height: var(--size-26px)')
    const pill = ruleBody(utilities, '.tool-status')
    expect(pill).toContain('width: var(--size-18px)')
    expect(pill).toContain('height: var(--size-18px)')
    expect(pill).toContain('padding: 0')
    expect(pill).toContain('justify-content: center')
    expect(utilities).not.toContain('@container (max-width: 479px)')
  })
})