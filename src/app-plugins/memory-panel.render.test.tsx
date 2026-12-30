// Host-side smoke for the bundled memory audit panel: mounts the REAL plugin
// client definition through the host tree renderer (not the plugin's own tree
// assertions) and exercises list → search/filter → detail Markdown → back plus
// loading/empty/error states with a mocked RPC.

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import memoryClient from '../../plugins/memory/src/client.js'
import manifest from '../../plugins/memory/crw-plugin.json'
import { PluginPanelViewMount } from './panel-ui'
import { panelUi } from './panel-ui-builders'
import type { PluginPanelViewDefinition } from './panel-ui-builders'
import { PluginRegistryContext, type PluginRegistryApi } from './plugin-registry-context'
import type { PluginClientHostApi } from '../../packages/plugin-api/src/client.js'
import type { AppPluginClientInfo } from '../../shared/app-plugins/runtime-state.js'
import type { PluginSessionSettingsMap } from '../../shared/app-plugins/session-settings.js'

interface RpcPayload {
  ownDir: string
  externalStores: Array<{ id: string; title: unknown; dir: string }>
  index: { path: string; bytes: number; lines: number; truncated: boolean; mtimeMs: number } | null
  files: Array<{
    filename: string
    path: string
    source: string
    bytes: number
    mtimeMs: number
    description: string | null
    memoryType: string | null
  }>
}

function snapshot(overrides: Partial<RpcPayload> = {}): RpcPayload {
  const now = Date.now()
  return {
    ownDir: '/mem',
    externalStores: [{ id: 'claude', title: { en: 'Claude Code · read-only' }, dir: '/claude-mem' }],
    index: { path: '/mem/MEMORY.md', bytes: 15000, lines: 71, truncated: false, mtimeMs: now - 7200_000 },
    files: [
      {
        filename: 'deploy.md',
        path: '/mem/deploy.md',
        source: 'own',
        bytes: 3174,
        mtimeMs: now - 7200_000,
        description: 'Deploy notes',
        memoryType: 'project',
      },
      {
        filename: 'beta.md',
        path: '/mem/beta.md',
        source: 'own',
        bytes: 900,
        mtimeMs: now - 86_400_000,
        description: 'Beta feedback',
        memoryType: 'feedback',
      },
      {
        filename: 'ref.md',
        path: '/claude-mem/ref.md',
        source: 'claude',
        bytes: 100,
        mtimeMs: now - 172_800_000,
        description: 'External reference',
        memoryType: 'reference',
      },
    ],
    ...overrides,
  }
}

function registerMemory(
  rpc: (op: string, params?: unknown) => Promise<unknown>,
  opts: {
    updateSessionSettings?: (
      sessionId: string,
      patch: Record<string, boolean | string | null>,
    ) => Promise<void>
  } = {},
): PluginPanelViewDefinition {
  let definition: PluginPanelViewDefinition | undefined
  const host = {
    pluginId: 'memory.claude-react-web',
    version: '1.1.0',
    ui: panelUi,
    rpc: (contract: { methods: Record<string, unknown> }, rpcOptions?: { sessionId?: string }) => {
      void rpcOptions
      const client: Record<string, unknown> = {}
      for (const op of Object.keys(contract.methods)) {
        client[op] = async (params?: unknown) => rpc(op, params)
      }
      client.events = { on: () => () => {} }
      return client
    },
    sessionRpc: (_sessionId: string, op: string, params?: unknown) => rpc(op, params),
    updateSessionSettings: (_sessionId: string, patch: Record<string, boolean | string | null>) =>
      opts.updateSessionSettings ? opts.updateSessionSettings(_sessionId, patch) : Promise.resolve(),
    registerPanelView: (_panelId: string, def: PluginPanelViewDefinition) => {
      definition = def
      return () => {}
    },
    log: () => {},
  } as unknown as PluginClientHostApi
  memoryClient.activate(host)
  if (!definition) throw new Error('memory plugin did not register a view')
  return definition
}

function memoryRegistry(): PluginRegistryApi {
  const info = {
    id: 'memory.claude-react-web',
    enabled: true,
    compatible: true,
    contributions: {
      sessionSettings: manifest.contributes.sessionSettings,
    },
  } as unknown as AppPluginClientInfo
  return {
    plugins: [info],
    refresh: async () => {},
    get: (id) => (id === info.id ? info : undefined),
  }
}

function mountPanel(
  definition: PluginPanelViewDefinition,
  opts: { pluginSettings?: PluginSessionSettingsMap; settingsEditable?: boolean } = {},
) {
  const view = (
    <PluginPanelViewMount
      pluginId="memory.claude-react-web"
      panelId="memory"
      sessionId="s1"
      cwd="/repo"
      pluginSettings={opts.pluginSettings}
      settingsEditable={opts.settingsEditable}
      close={() => {}}
      definition={definition}
    />
  )
  return render(
    opts.pluginSettings !== undefined || opts.settingsEditable !== undefined
      ? <PluginRegistryContext.Provider value={memoryRegistry()}>{view}</PluginRegistryContext.Provider>
      : view,
  )
}

describe('memory panel through the host tree renderer', () => {
  it('renders the list, filters by search/chip, and opens a Markdown detail', async () => {
    const definition = registerMemory(async (op) => {
      if (op === 'audit') return snapshot()
      if (op === 'file') {
        return {
          source: 'own',
          name: 'deploy.md',
          bytes: 120,
          truncated: false,
          content: '---\nname: deploy\ndescription: Deploy notes\n---\n# Deploy runbook\n\nRelease checklist body.',
        }
      }
      throw new Error(`unknown op ${op}`)
    })
    mountPanel(definition)

    await waitFor(() => expect(screen.getByText('deploy.md')).toBeTruthy())
    expect(screen.getByText('MEMORY.md')).toBeTruthy()
    expect(screen.getByText(/71 lines/)).toBeTruthy()
    expect(screen.getByText('beta.md')).toBeTruthy()
    expect(screen.getByText('ref.md')).toBeTruthy()
    expect(screen.getAllByText('Claude Code · read-only').length).toBeGreaterThan(0)

    const search = screen.getByPlaceholderText('Search file names or descriptions…')
    fireEvent.change(search, { target: { value: 'deploy' } })
    await waitFor(() => expect(screen.queryByText('beta.md')).toBeNull())
    expect(screen.getByText('deploy.md')).toBeTruthy()
    fireEvent.change(search, { target: { value: '' } })

    fireEvent.click(screen.getByRole('button', { name: /Feedback/ }))
    await waitFor(() => expect(screen.queryByText('deploy.md')).toBeNull())
    expect(screen.getByText('beta.md')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /All/ }))

    fireEvent.click(await screen.findByText('deploy.md'))
    await waitFor(() => expect(screen.getByText('Deploy runbook')).toBeTruthy())
    expect(screen.getByText('Release checklist body.')).toBeTruthy()
    expect(screen.queryByText(/^name: deploy$/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /All memories/ }))
    await waitFor(() => expect(screen.getByText('deploy.md')).toBeTruthy())
  })

  it('renders loading, empty and error states through the host renderer', async () => {
    let resolveAudit: ((value: RpcPayload) => void) | undefined
    const pending = registerMemory(() => new Promise((resolve) => { resolveAudit = resolve as (v: RpcPayload) => void }))
    const { unmount } = mountPanel(pending)
    expect(screen.getByRole('status')).toBeTruthy()
    resolveAudit?.(snapshot({ files: [], index: null }))
    await waitFor(() => expect(screen.getByText('No memories yet')).toBeTruthy())
    unmount()

    const failing = registerMemory(async () => {
      throw new Error('audit exploded')
    })
    mountPanel(failing)
    await waitFor(() => expect(screen.getByText(/Could not load the memory store/)).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('shows an error note when the detail file RPC rejects', async () => {
    const definition = registerMemory(async (op) => {
      if (op === 'audit') return snapshot()
      throw new Error('file unreadable')
    })
    mountPanel(definition)
    fireEvent.click(await screen.findByText('deploy.md'))
    await waitFor(() => expect(screen.getByText(/Could not load this memory file/)).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('renders the settings group in the panel and writes through the host', async () => {
    const update = vi.fn(async () => {})
    const definition = registerMemory(
      async (op) => {
        if (op === 'audit') return snapshot()
        throw new Error(`unknown op ${op}`)
      },
      { updateSessionSettings: update },
    )
    mountPanel(definition, {
      pluginSettings: { 'memory.claude-react-web': { autoMemoryDirectory: '/mem' } },
      settingsEditable: true,
    })
    await waitFor(() => expect(screen.getByText('Auto-memory')).toBeTruthy())
    expect(screen.getByText('Background memory consolidation')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reset (use default)' })).toBeTruthy()
    const directory = screen.getByRole('textbox', { name: 'Memory directory' }) as HTMLInputElement
    expect(directory.value).toBe('/mem')

    fireEvent.click(screen.getByRole('switch', { name: 'Auto-memory' }))
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('s1', { autoMemoryEnabled: false }),
    )

    fireEvent.change(directory, { target: { value: '/custom/mem' } })
    fireEvent.blur(directory)
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('s1', { autoMemoryDirectory: '/custom/mem' }),
    )
  })
})
