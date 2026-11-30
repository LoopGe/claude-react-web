// No per-file afterEach(cleanup) — src/test-setup.ts registers it globally;
// re-adding it here is a CLAUDE.md rule violation (see test-setup.ts header
// for the CI teardown race that motivated centralizing it).
import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { RecapCard } from './frame-views'
import type { SdkMessage } from '../../../types'

function boundary(extra: Record<string, unknown>): SdkMessage {
  return {
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'manual', pre_tokens: 150000 },
    ...extra,
  } as unknown as SdkMessage
}

function texts(msg: SdkMessage, summaryText?: string) {
  const { container } = render(<RecapCard msg={msg} summaryText={summaryText} />)
  return {
    container,
    title: container.querySelector('.tool-card-title')?.textContent ?? '',
    chips: Array.from(container.querySelectorAll('.pill.tool-chip')).map((c) => c.textContent ?? ''),
  }
}

describe('RecapCard — fused recap card', () => {
  it("keeps the 'Recap (manual)' title for non-handoff boundaries", () => {
    const { title, chips } = texts(boundary({}))
    expect(title).toContain('Recap (manual)')
    // pre_tokens without post_tokens → no token chip pair, no savings claim.
    expect(chips.join(' ')).not.toContain('saved')
  })

  it("renders 'Handoff' with the carried-tokens chip when the handoff flag is set", () => {
    const { title, chips } = texts(boundary({ handoff: true }))
    expect(title).toContain('Handoff')
    expect(title).not.toContain('Recap')
    expect(chips.join(' ')).toContain('150k carried')
  })

  it("still renders 'Handoff' when trigger is manual and tokens are absent", () => {
    const { title, chips } = texts(
      boundary({ handoff: true, compact_metadata: { trigger: 'manual' } }),
    )
    expect(title).toContain('Handoff')
    expect(chips).toHaveLength(0)
  })

  it('does not claim "0 tokens carried" when no context snapshot was ever reported', () => {
    const { chips } = texts(boundary({ handoff: true, compact_metadata: { trigger: 'manual', pre_tokens: 0 } }))
    expect(chips.join(' ')).not.toContain('carried')
  })

  it('renders the token pair + savings + duration chips when both counts exist', () => {
    const { chips } = texts(boundary({
      compact_metadata: { trigger: 'auto', pre_tokens: 150000, post_tokens: 24000, duration_ms: 3200 },
    }))
    const joined = chips.join(' ')
    expect(joined).toContain('150k → 24k')
    expect(joined).toContain('saved 84%')
    expect(joined).toContain('3200ms')
  })

  it('folds the summary body behind the tool-result-style details affordance', () => {
    const { container } = texts(boundary({}), 'Summary: the conversation so far.')
    const details = container.querySelector('.recap-details')
    expect(details).toBeTruthy()
    expect(details!.getAttribute('data-state')).toBe('closed')
    expect(container.querySelector('.tool-result-summary')?.textContent).toContain('Summary: the conversation so far.')
    // No bespoke Show/Hide button — the fold IS the affordance.
    expect(container.querySelector('.compact-summary-toggle')).toBeNull()
  })

  it('renders a stats-only card (no body) when no summary is attached', () => {
    const { container } = texts(boundary({}))
    expect(container.querySelector('.recap-details')).toBeNull()
    expect(container.querySelector('.tool-card-body')).toBeNull()
  })

  it('reads metadata from the paired boundary frame when the summary renders the card', () => {
    const summaryFrame = { type: 'user', isCompactSummary: true } as unknown as SdkMessage
    const { container } = render(
      <RecapCard
        msg={summaryFrame}
        boundary={boundary({ compact_metadata: { trigger: 'auto', pre_tokens: 150000, post_tokens: 24000 } })}
        summaryText="Summary: paired."
      />,
    )
    expect(container.querySelector('.tool-card-title')?.textContent).toContain('Recap (auto)')
    expect(container.textContent).toContain('150k → 24k')
    expect(container.querySelector('.tool-result-summary')?.textContent).toContain('Summary: paired.')
  })
})