import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PluginErrorNotice } from './PluginErrorNotice'

describe('PluginErrorNotice', () => {
  it('renders an alert with an optional title and message', () => {
    render(
      <PluginErrorNotice title="Something went wrong">
        HTTP 500
      </PluginErrorNotice>,
    )

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Something went wrong')
    expect(alert.textContent).toContain('HTTP 500')
  })

  it('wires retry and dismiss actions', () => {
    const onRetry = vi.fn()
    const onDismiss = vi.fn()
    render(
      <PluginErrorNotice onRetry={onRetry} onDismiss={onDismiss}>
        Could not load
      </PluginErrorNotice>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})
