// @vitest-environment node
// Task / agent resource pages in the side panel are flex-fill pages with their
// own transcript scroller. The guards below pin the two layout facts that keep
// them from growing redundant chrome: the pane body must not scroll (a second
// outer overlay thumb appeared beside the transcript's), and the fill
// transcript must drop the dialog-sized padding so message cards align with
// the page header's gutter.
import { describe, expect, it } from 'vitest'
import { parseBlocks, readCss } from './contrast-test-utils'

describe('side-panel task / agent resource page layout', () => {
  const blocks = parseBlocks(readCss('side-panel.css'))

  it('makes the pane body non-scrollable for task / agent resource pages', () => {
    const hiddenSelectors = blocks
      .filter((b) => b.decls.overflow === 'hidden')
      .flatMap((b) => b.sel.split(',').map((s) => s.trim()))
    expect(hiddenSelectors).toContain('.side-body:has(> .side-resource > .resource-task-body)')
    expect(hiddenSelectors).toContain('.side-body:has(> .side-resource > .resource-agent-body)')
  })

  it('drops the dialog transcript padding inside the side pane', () => {
    const rule = blocks.find((b) => b.sel === '.side-resource .subagent-transcript-body-fill')
    expect(rule?.decls.padding).toBe('0')
  })
})
