import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '../types'
import { useT } from '../i18n/useT'

vi.mock('../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}))

import { api } from '../hooks/useApi'
import { useSettingsMcp } from './useSettingsMcp'

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1',
    running: true,
    terminated: false,
    mcpServerNames: ['global-a', 'missing'],
    ...overrides,
  } as SessionInfo
}

function setup(s = session()) {
  const setBusy = vi.fn()
  const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() }
  const view = renderHook(() => {
    const tRuntime = useT('runtime')
    return useSettingsMcp({
      session: s,
      setBusy,
      toast: toast as never,
      tRuntime,
    })
  })
  return { ...view, setBusy, toast }
}

function stubInitialReads() {
  vi.mocked(api.get).mockImplementation((url: string) => {
    if (url === '/mcp-config') {
      return Promise.resolve({
        servers: [
          { name: 'global-a' },
          { name: 'global-b' },
          { name: 'disabled-global', enabled: false },
        ],
      })
    }
    if (url === '/sessions/s1/mcp-status') {
      return Promise.resolve({
        mcp: [
          { name: 'global-a', status: 'connected' },
          { name: 'inline-a', status: 'connected', config: { type: 'http', url: 'https://example.test' } },
          { name: 'git-tools', status: 'connected' },
        ],
      })
    }
    if (url === '/sessions/s1/tools') {
      return Promise.resolve({ tools: [{ name: 'git-tools' }] })
    }
    return Promise.resolve({})
  })
}

describe('useSettingsMcp', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubInitialReads()
  })

  it('loads global names and status, filters first-party tools, and groups servers by provenance', async () => {
    const { result } = setup()
    await waitFor(() => expect(result.current.globalNamesSettled).toBe(true))
    await waitFor(() => expect(result.current.mcpStatusLoading).toBe(false))

    expect(result.current.globalMcpServers.map((s) => s.name)).toEqual(['global-a'])
    expect(result.current.sessionMcpServers.map((s) => [s.name, s.status])).toEqual([
      ['missing', 'pending'],
      ['inline-a', 'connected'],
    ])
    // Enabled global servers only: disabled-global is never offered.
    expect(result.current.availableMcpNames).toEqual(['global-b'])
  })

  it('adds a global server while preserving inline session server configurations', async () => {
    const { result, setBusy, toast } = setup()
    await waitFor(() => expect(result.current.globalNamesSettled).toBe(true))
    await waitFor(() => expect(result.current.mcpStatusLoading).toBe(false))

    vi.mocked(api.post).mockResolvedValue({ ok: true })
    await act(async () => {
      await result.current.addMcpServer('global-b')
    })

    expect(api.post).toHaveBeenCalledWith('/sessions/s1/mcp/servers', {
      enabledMcpServers: ['global-a', 'global-b'],
      servers: {
        'inline-a': { type: 'http', url: 'https://example.test' },
      },
    })
    expect(setBusy).toHaveBeenNthCalledWith(1, true)
    expect(setBusy).toHaveBeenLastCalledWith(false)
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  it('optimistically toggles a server and clears the override after the confirm read', async () => {
    const { result } = setup()
    await waitFor(() => expect(result.current.mcpStatusLoading).toBe(false))

    let status: 'connected' | 'disabled' = 'connected'
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/sessions/s1/mcp-status') {
        return Promise.resolve({
          mcp: [
            { name: 'global-a', status },
            { name: 'inline-a', status: 'connected' },
          ],
        })
      }
      if (url === '/mcp-config') return Promise.resolve({ servers: [{ name: 'global-a' }] })
      if (url === '/sessions/s1/tools') return Promise.resolve({ tools: [] })
      return Promise.resolve({})
    })
    vi.mocked(api.post).mockImplementation(async () => {
      status = 'disabled'
      return { ok: true }
    })

    await act(async () => {
      await result.current.toggleMcp('global-a', false)
    })

    expect(api.post).toHaveBeenCalledWith('/sessions/s1/mcp/global-a/toggle', { enabled: false })
    await waitFor(() => expect(result.current.pendingMcp.size).toBe(0))
    expect(result.current.globalMcpServers.find((s) => s.name === 'global-a')?.status).toBe('disabled')
  })
})
