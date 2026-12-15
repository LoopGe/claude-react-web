import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, waitFor, screen } from '@testing-library/react'
import { NewSessionDialog } from './NewSessionDialog'
import type { NewSessionForm } from '../../types'

vi.mock('../../hooks/useApi', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}))

import { api } from '../../hooks/useApi'

// jsdom lacks matchMedia; useExitPresence probes it for reduced motion.
vi.stubGlobal('matchMedia', () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
}))

const baseProps = {
  open: true,
  defaults: { cwd: '/tmp', model: 'claude-sonnet-4-20250514' },
  onSubmit: vi.fn(),
  onCancel: vi.fn(),
  groups: [],
  serverModels: [],
  maxGroupSize: 10,
}

const presetSummaries = [
  {
    name: 'reviewer',
    description: 'Reviews',
    enabled: true,
    source: 'custom',
    diagnostics: [],
  },
]

describe('NewSessionDialog without a preset', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url === '/presets') return Promise.resolve({ presets: presetSummaries })
      if (url === '/mcp-config') return Promise.resolve({ servers: [] })
      if (url === '/contribution-sources') return Promise.resolve({ sources: [] })
      return Promise.resolve({})
    })
  })

  it('renders the preset picker on None and submits neither preset nor agent', async () => {
    const onSubmit = vi.fn()
    render(<NewSessionDialog {...baseProps} onSubmit={onSubmit} />)

    await waitFor(() => expect(screen.getByLabelText('Agent')).toBeTruthy())
    expect((screen.getByLabelText('Agent') as HTMLElement).textContent).toContain('None')

    // The preset list is available for selection…
    fireEvent.click(screen.getByLabelText('Agent'))
    await waitFor(() =>
      expect(
        Array.from(document.querySelectorAll('.field-picker-item')).some((el) =>
          el.textContent?.includes('reviewer'),
        ),
      ).toBe(true),
    )

    const createBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Create',
    )!
    fireEvent.click(createBtn)
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())

    const form = onSubmit.mock.calls[0][0] as NewSessionForm
    expect(form.preset).toBeUndefined()
    expect(form.agent).toBeUndefined()
    expect(form.model).toBe(baseProps.defaults.model)
  })
})
