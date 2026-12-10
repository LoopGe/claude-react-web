// The native-only usage panel: a per-model token table (no cost/thinking
// columns) plus the server's auxiliary-call aggregate. These tests pin the
// columns, the totals rows, and the zero-call hiding rule.
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render } from '@testing-library/react'
import { UsagePanel } from './UsagePanel'
import type { SessionUsageData } from '../../shared/usage'

function renderPanel(data: SessionUsageData, opts?: { available?: boolean }) {
  return render(
    <UsagePanel
      sessionId="s1"
      data={data}
      loading={false}
      error={null}
      onRefresh={vi.fn()}
      available={opts?.available}
    />,
  )
}

function dataWith(models: Record<string, Record<string, unknown>>, auxiliary?: SessionUsageData['auxiliary']): SessionUsageData {
  return {
    session: { model_usage: models },
    ...(auxiliary ? { auxiliary } : {}),
  }
}

/** Hover the cell long enough for HoverHint's dwell and return the card text. */
function tooltipText(cell: Element): string {
  vi.useFakeTimers()
  try {
    fireEvent.pointerEnter(cell)
    act(() => {
      vi.advanceTimersByTime(200)
    })
    return document.querySelector('.hover-pop')?.textContent ?? ''
  } finally {
    vi.useRealTimers()
  }
}

describe('UsagePanel main table', () => {
  it('renders model/in/out/cache only — no cost or thinking columns', () => {
    const { container } = renderPanel(
      dataWith({
        'vendor/model-x': {
          inputTokens: 1000,
          outputTokens: 2000,
          cacheReadInputTokens: 40000,
          cacheCreationInputTokens: 6000,
        },
      }),
    )
    const headers = [...container.querySelectorAll('table.usage-model-table th')].map((th) => th.textContent)
    expect(headers).toEqual(['model', 'in', 'out', 'cache'])
    expect(container.querySelector('.usage-cost')).toBeNull()
    expect(container.textContent).not.toContain('$')
    expect(container.textContent).toContain('vendor/model-x')
  })

  it('breaks the cache cell into read vs write on hover', () => {
    const { container } = renderPanel(
      dataWith({ m: { inputTokens: 1000, outputTokens: 2000, cacheReadInputTokens: 40000, cacheCreationInputTokens: 6000 } }),
    )
    const cells = container.querySelectorAll('table.usage-model-table tbody tr td')
    expect(cells.length).toBe(4)
    // Combined read 40000 + write 6000 = 46000.
    expect(cells[3].textContent).toMatch(/46/)
    const title = tooltipText(cells[3])
    expect(title).toContain('read')
    expect(title).toContain('write')
    expect(title).toContain('40k')
    expect(title).toContain('6.0k')
  })

  it('adds a total row', () => {
    const single = renderPanel(dataWith({ a: { inputTokens: 1, outputTokens: 2 } }))
    expect(single.container.querySelector('.usage-total-row')?.textContent).toContain('total')

    const multi = renderPanel(
      dataWith({
        a: { inputTokens: 1000, outputTokens: 2000, cacheReadInputTokens: 500 },
        b: { inputTokens: 3000, outputTokens: 4000 },
      }),
    )
    const total = multi.container.querySelector('.usage-total-row')
    expect(total).not.toBeNull()
    expect(total?.textContent).toContain('total')
    expect(total?.textContent).toContain('4.0k')
    expect(total?.textContent).toContain('6.0k')
  })

  it('shows the only-live note when the session cannot serve usage', () => {
    const { container } = render(
      <UsagePanel
        sessionId="s1"
        data={null}
        loading={false}
        error={null}
        onRefresh={vi.fn()}
        available={false}
      />,
    )
    expect(container.textContent).toContain('Usage data is only available for live sessions.')
  })
})

describe('UsagePanel auxiliary table', () => {
  const aux: SessionUsageData['auxiliary'] = {
    recap: { calls: 2, inputTokens: 8400, outputTokens: 1200, models: ['recap-model'] },
    promptSuggestion: {
      calls: 3,
      inputTokens: 1900,
      outputTokens: 700,
      cacheReadInputTokens: 320_000,
      models: ['session-model'],
    },
  }

  it('renders one row per caller with calls and tokens', () => {
    const { container } = renderPanel(dataWith({}, aux))
    const rows = [...container.querySelectorAll('.usage-aux-table tbody tr')]
    expect(rows).toHaveLength(2)
    expect(container.textContent).toContain('Session recap')
    expect(container.textContent).toContain('Prompt suggestions')
    expect(rows[0].textContent).toContain('2')
    expect(rows[1].textContent).toContain('3')
    // Cache read appears as a combined cache cell.
    expect(rows[1].textContent).toContain('320k')
    expect(container.textContent).toContain('Auxiliary calls')
  })

  it('adds a total row across callers', () => {
    const { container } = renderPanel(dataWith({}, aux))
    const total = container.querySelector('.usage-aux-table .usage-total-row')
    expect(total).not.toBeNull()
    expect(total?.textContent).toContain('5')
  })

  it('hides zero-call callers and the section when none ran', () => {
    const { container, rerender } = render(
      <UsagePanel
        sessionId="s1"
        data={dataWith({}, { ...aux, webFetch: { calls: 0, inputTokens: 0, outputTokens: 0 } })}
        loading={false}
        error={null}
        onRefresh={vi.fn()}
      />,
    )
    expect(container.textContent).not.toContain('Web fetch')

    rerender(
      <UsagePanel
        sessionId="s1"
        data={dataWith({ m: { inputTokens: 1, outputTokens: 2 } })}
        loading={false}
        error={null}
        onRefresh={vi.fn()}
      />,
    )
    expect(container.querySelector('.usage-aux-table')).toBeNull()
    expect(container.textContent).not.toContain('Auxiliary calls')
  })

  it('exposes the models a caller used on hover', () => {
    const { container } = renderPanel(dataWith({}, aux))
    const nameCell = container.querySelector('.usage-aux-table tbody tr td')!
    expect(tooltipText(nameCell)).toContain('recap-model')
  })
})