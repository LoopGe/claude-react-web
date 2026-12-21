import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LocaleContext } from '../../i18n/useT'
import type { AgentPresetDocument } from '../../../shared/agent-preset'
import { api } from '../../hooks/useApi'
import { AgentPresetConfig } from './AgentPresetConfig'

vi.mock('../../hooks/useApi', () => ({
  api: { get: vi.fn(() => Promise.resolve({})) },
}))

const doc: AgentPresetDocument = {
  version: 1,
  name: 'reviewer',
  enabled: true,
  description: 'Reviews code',
  prompt: 'Review it',
}

function renderConfig(nextDoc: Partial<AgentPresetDocument> = {}) {
  const onChange = vi.fn()
  render(
    <LocaleContext.Provider value="en">
      <AgentPresetConfig
        doc={{ ...doc, ...nextDoc }}
        readOnly={false}
        models={[]}
        onChange={onChange}
        onCompositionChange={() => {}}
      />
    </LocaleContext.Provider>,
  )
  return onChange
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('AgentPresetConfig effort', () => {
  it('accepts an arbitrary effort id and offers canonical display-named suggestions', () => {
    const onChange = renderConfig()
    const input = screen.getByLabelText('Effort') as HTMLInputElement
    expect(input.tagName).toBe('INPUT')
    fireEvent.change(input, { target: { value: 'minimal' } })
    expect(onChange).toHaveBeenCalledWith({ effort: 'minimal' })
    expect(document.querySelector('datalist')?.textContent).toContain('Low')
    expect(api.get).toHaveBeenCalled()
  })

  it('clears the effort back to inherit', () => {
    const onChange = renderConfig({ effort: 'minimal' })
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: '' } })
    expect(onChange).toHaveBeenLastCalledWith({ effort: undefined })
  })

  it('keeps a numeric effort on the number control', () => {
    renderConfig({ effort: 4096 })
    expect((screen.getByLabelText('Effort') as HTMLInputElement).type).toBe('number')
  })
})
