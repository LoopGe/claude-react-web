import { describe, expect, it, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const post = vi.fn()

vi.mock('../../hooks/useApi', () => ({
  api: { get: vi.fn(), post: (...args: unknown[]) => post(...args) },
  apiRequest: vi.fn(),
}))
vi.mock('../DirectoryPicker', () => ({
  DirectoryPicker: () => <div>directory-picker</div>,
}))

import { PluginInstallDialog } from './PluginInstallDialog'

const inspection = {
  ok: true,
  errors: [],
  warnings: [],
  dir: 'D:\\plugins\\sample',
  permissions: [{ permission: 'storage', params: {} }, { permission: 'network.fetch', params: { hosts: ['api.example.com'] } }],
  manifest: {
    manifestVersion: 2,
    id: 'sample.plugin',
    name: 'Sample plugin',
    description: 'Adds a footer action.',
    version: '1.2.0',
    engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.0.0', node: '>=20' },
    runtime: { client: 'dist/client.js' },
    permissions: [],
    contributes: { actions: [{ id: 'sample.footer', title: 'Sample', location: 'sidebar.footer', commandId: 'sample.run' }] },
  },
}

describe('PluginInstallDialog', () => {
  beforeEach(() => {
    post.mockReset()
  })

  it('inspects before installing and sends explicit trust consent', async () => {
    post
      .mockResolvedValueOnce({ inspection })
      .mockResolvedValueOnce({ result: { id: 'sample.plugin', version: '1.2.0' } })
      .mockResolvedValueOnce({ ok: true })
    const onInstalled = vi.fn()

    render(<PluginInstallDialog open onClose={() => {}} onInstalled={onInstalled} />)

    fireEvent.change(screen.getByLabelText('Plugin source path'), { target: { value: 'D:\\plugins\\sample' } })
    // Nothing is installable before inspection.
    expect((screen.getByRole('button', { name: 'Install plugin' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
    await waitFor(() => expect(screen.getByTestId('plugin-inspection')).toBeTruthy())
    expect(screen.getByText('Sample plugin')).toBeTruthy()
    expect(screen.getByText('storage')).toBeTruthy()
    expect(screen.getByText('network.fetch (hosts: api.example.com)')).toBeTruthy()
    expect(screen.getByText(/without a sandbox/)).toBeTruthy()
    expect(screen.getByText(/Footer actions: 1/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Install plugin' }))
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3))
    expect(post.mock.calls[1][0]).toBe('/app-plugins/install')
    expect(post.mock.calls[1][1]).toEqual({
      source: { type: 'local', path: 'D:\\plugins\\sample' },
      consent: { acceptTrust: true },
    })
    expect(post.mock.calls[2][0]).toBe('/app-plugins/sample.plugin/enable')
    expect(onInstalled).toHaveBeenCalled()
  })

  it('keeps install disabled when the manifest is invalid', async () => {
    post.mockResolvedValueOnce({
      inspection: { ...inspection, ok: false, errors: ['unsupported manifestVersion 1'], permissions: [] },
    })

    render(<PluginInstallDialog open onClose={() => {}} />)

    fireEvent.change(screen.getByLabelText('Plugin source path'), { target: { value: 'D:\\plugins\\old' } })
    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
    await waitFor(() => expect(screen.getAllByText(/unsupported manifestVersion 1/).length).toBeGreaterThan(0))
    expect((screen.getByRole('button', { name: 'Install plugin' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
