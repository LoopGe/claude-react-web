import { useState } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ToastHost } from './ToastHost'
import { ToastProvider } from './ToastProvider'
import { SettingsPanel } from './SettingsPanel'
import type { SessionInfo, SlashCommand } from '../types'
import { DEFAULT_GLOBAL_PREFS } from '../types/config'
import { mkSkillRecord } from '../test-utils/skill-fixtures'

vi.mock('../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

// The Hooks tab mounts HooksPanel, which subscribes to the hub for hook-run
// frames. Same stub as HooksPanel.test — the gating tests only need the
// panel to mount (or NOT mount when locked), not live frames.
vi.mock('../hooks/useWsHub', () => ({
  useWsHub: () => ({
    subscribe: () => () => {},
    addSessionListener: () => () => {},
  }),
}))

import { api } from '../hooks/useApi'

// jsdom doesn't implement matchMedia; useExitPresence probes it when the
// nested MCP installer closes (reduced-motion check). Same stub as
// NewSessionDialog.test.
vi.stubGlobal('matchMedia', () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
}))

const mkSession = (firstPartyTools?: Record<string, boolean>) =>
  ({ id: 's1', running: true, terminated: false, firstPartyTools }) as unknown as SessionInfo

// Live server status deliberately says "enabled" in every case below so the
// assertions can distinguish which source the display chain consulted.
const gitToolsStatus = {
  name: 'git-tools',
  description: 'First-party git tools bound to the session cwd',
  enabled: true,
  injected: true,
  requiresCwd: true,
  hasCwd: true,
  tools: [
    { name: 'git_status', description: 'Show git working-tree status.', readOnly: true },
    { name: 'git_stage', description: 'Stage files into the index.', readOnly: false },
  ],
}

function renderPanel(opts: {
  session?: SessionInfo
  globalPrefs?: Record<string, unknown>
  /** Tab to deep-link into. Defaults to 'mcp' (the historical callers). */
  tab?: 'general' | 'appearance' | 'mcp' | 'context' | 'skills' | 'plugins' | 'hooks' | 'usage'
  /** Plugin-tab tests feed a command so a plugin group renders. */
  commands?: SlashCommand[]
}) {
  return render(
    <ToastProvider>
      {/* The app renders the panel inside the settings overlay (Chat →
          Overlay variant="settings"); the measure contract depends on it. */}
      <div className="settings-overlay">
        <SettingsPanel
          session={opts.session ?? mkSession()}
          commands={opts.commands}
          globalPrefs={
            {
              ...DEFAULT_GLOBAL_PREFS,
              ...opts.globalPrefs,
            } as Parameters<typeof SettingsPanel>[0]['globalPrefs']
          }
          onClose={() => {}}
          onSessionUpdate={() => {}}
          tabRequest={{ tab: opts.tab ?? 'mcp', nonce: 1 }}
        />
      </div>
    </ToastProvider>,
  )
}

/** The action button (Enable/Disable) of the git-tools card, once the section
 *  renders. Mirrors the MCP server card, so the label is state-dependent. */
async function findApptoolsAction(container: HTMLElement) {
  await waitFor(() => expect(container.textContent).toContain('git-tools'))
  const card = container.querySelector('.settings-first-party-card')
  expect(card, 'first-party card').toBeDefined()
  const action = [...card!.querySelectorAll('button')].find(
    (b) => b.textContent === 'Enable' || b.textContent === 'Disable',
  )
  expect(action, 'first-party Enable/Disable action').toBeDefined()
  return action!.textContent
}

describe('SettingsPanel first-party card display chain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [gitToolsStatus] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
  })

  it('inherits from the global firstPartyTools map when no session override exists', async () => {
    // Global default OFF must win over the stale live status (enabled: true).
    const { container } = renderPanel({
      session: mkSession(),
      globalPrefs: { firstPartyTools: { 'git-tools': { enabled: false } } },
    })
    await expect(findApptoolsAction(container)).resolves.toBe('Enable')
  })

  it('prefers a session override over the global map', async () => {
    const { container } = renderPanel({
      session: mkSession({ 'git-tools': true }),
      globalPrefs: { firstPartyTools: { 'git-tools': { enabled: false } } },
    })
    await expect(findApptoolsAction(container)).resolves.toBe('Disable')
  })

  it('falls back to the live tool status when the global map lacks the name', async () => {
    const { container } = renderPanel({
      session: mkSession(),
      globalPrefs: { firstPartyTools: {} },
    })
    await expect(findApptoolsAction(container)).resolves.toBe('Disable')
  })

  it('expands the embedded tool listing inline on chevron (read-only badge on git_status)', async () => {
    const { container } = renderPanel({
      session: mkSession(),
      globalPrefs: { firstPartyTools: {} },
    })
    await waitFor(() => expect(container.textContent).toContain('git-tools'))
    expect(container.textContent).not.toContain('git_status')

    const card = container.querySelector('.settings-first-party-card')!
    const expand = card.querySelector('button[aria-label="Expand"]') as HTMLButtonElement | null
    expect(expand, 'expand chevron').toBeDefined()
    fireEvent.click(expand!)

    await waitFor(() => expect(container.textContent).toContain('git_status'))
    expect(container.textContent).toContain('git_stage')
    expect(card.querySelector('.settings-tag.readonly')).toBeDefined()
  })

  it('refreshes first-party status when the injection revision changes', async () => {
    const panel = (session: SessionInfo) => (
      <ToastProvider>
        <div className="settings-overlay">
          <SettingsPanel
            session={session}
            globalPrefs={{ ...DEFAULT_GLOBAL_PREFS, firstPartyTools: {} }}
            onClose={() => {}}
            onSessionUpdate={() => {}}
            tabRequest={{ tab: 'mcp', nonce: 1 }}
          />
        </div>
      </ToastProvider>
    )
    const { rerender } = render(panel({ ...mkSession(), firstPartyRevision: 'r1' }))
    await waitFor(() => expect((api.get as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).endsWith('/tools'))).toHaveLength(1))

    rerender(panel({ ...mkSession(), firstPartyRevision: 'r2' }))
    await waitFor(() => expect((api.get as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).endsWith('/tools'))).toHaveLength(2))
  })

  it('shows a registration failure even when the error message is empty', async () => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [{ ...gitToolsStatus, error: '' }] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
    const { container } = renderPanel({ session: mkSession(), globalPrefs: { firstPartyTools: {} } })
    await waitFor(() => expect(container.textContent).toContain('Registration failed'))
  })

  it('does not warn about a missing cwd for servers that do not require one', async () => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) {
        return Promise.resolve({
          tools: [{
            name: 'appdebug',
            description: 'Dev tools',
            enabled: true,
            injected: true,
            requiresCwd: false,
            hasCwd: false,
            tools: [],
          }],
        })
      }
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
    const { container } = renderPanel({ session: mkSession(), globalPrefs: { firstPartyTools: {} } })
    await waitFor(() => expect(container.textContent).toContain('appdebug'))
    expect(container.textContent).not.toContain('not injected')
  })

  it('shows a pending spinner while the toggle round-trip is in flight', async () => {
    let release!: (value: unknown) => void
    ;(api.post as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((res) => {
          release = res
        }),
    )
    // Stateful wrapper: applies onSessionUpdate responses so the card really
    // reconciles (renderPanel's no-op updater would hide a regression where
    // the toggle response is never reflected in the card state).
    const Harness = () => {
      const [session, setSession] = useState(mkSession())
      return (
        <ToastProvider>
          <div className="settings-overlay">
            <SettingsPanel
              session={session}
              globalPrefs={
                {
                  showPinnedUserMessage: true,
                  autoRecap: true,
                  toolGroupCards: true,
                  autoExpandRunningGroups: true,
                  firstPartyTools: {},
                } as Parameters<typeof SettingsPanel>[0]['globalPrefs']
              }
              onClose={() => {}}
              onSessionUpdate={setSession}
              tabRequest={{ tab: 'mcp', nonce: 1 }}
            />
          </div>
        </ToastProvider>
      )
    }
    const { container } = render(<Harness />)
    await waitFor(() => expect(container.textContent).toContain('git-tools'))
    const card = container.querySelector('.settings-first-party-card')!
    const disable = [...card.querySelectorAll('button')].find((b) => b.textContent === 'Disable')
    expect(disable, 'Disable action').toBeDefined()
    fireEvent.click(disable!)

    await waitFor(() => expect(card.querySelector('.settings-card-pending')).toBeDefined())

    // Release the round-trip inside act so the response is applied: the
    // returned session carries the override, so the card must flip to Enable
    // and expose the Reset (inherit global) link.
    await act(async () => {
      release({ session: mkSession({ 'git-tools': false }) })
    })
    expect(card.querySelector('.settings-card-pending')).toBeNull()
    expect([...card.querySelectorAll('button')].some((b) => b.textContent === 'Enable')).toBe(true)
    expect(card.textContent).toContain('Reset (inherit global)')
  })
})

describe('SettingsPanel MCP reconnect feedback', () => {
  const filesystemServer = {
    name: 'filesystem',
    status: 'connected',
    tools: [{ name: 'read_file', description: 'Read a file.' }],
  }

  const globalPrefs = {
    ...DEFAULT_GLOBAL_PREFS,
  } as Parameters<typeof SettingsPanel>[0]['globalPrefs']

  /** Render the session panel on its MCP tab with a ToastHost mounted under
   *  the same provider so success/error toasts are asserted via textContent. */
  function renderMcpPanel() {
    return render(
      <ToastProvider>
        <div className="settings-overlay">
          <SettingsPanel
            session={mkSession()}
            globalPrefs={globalPrefs}
            onClose={() => {}}
            onSessionUpdate={() => {}}
            tabRequest={{ tab: 'mcp', nonce: 1 }}
          />
        </div>
        <ToastHost />
      </ToastProvider>,
    )
  }

  function stubMcpStatus(server: { name: string; status: string; tools?: unknown[] }) {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [server] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url === '/mcp-config') return Promise.resolve({ servers: [] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
  }

  async function findFilesystemCard(container: HTMLElement) {
    await waitFor(() => expect(container.textContent).toContain('filesystem'))
    const card = [...container.querySelectorAll('.settings-card')].find((c) =>
      c.textContent?.includes('filesystem'),
    )!
    expect(card, 'filesystem card').toBeDefined()
    return card
  }

  function reconnectButton(card: Element) {
    return [...card.querySelectorAll('button')].find((b) => b.textContent === 'Reconnect')
  }

  beforeEach(() => {
    vi.clearAllMocks()
    stubMcpStatus(filesystemServer)
  })

  it('shows an in-flight spinner then a success toast when Reconnect lands', async () => {
    let release!: (value: unknown) => void
    ;(api.post as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((res) => {
          release = res
        }),
    )

    const { container } = renderMcpPanel()
    const card = await findFilesystemCard(container)
    const reconnect = reconnectButton(card)
    expect(reconnect, 'Reconnect button').toBeDefined()

    fireEvent.click(reconnect!)
    // The click actually hits the reconnect endpoint for this server.
    expect(api.post).toHaveBeenCalledWith('/sessions/s1/mcp/filesystem/reconnect')

    // In-flight: the card swaps the action buttons for a spinner and the
    // Reconnect button is disabled until the round-trip resolves.
    await waitFor(() => expect(card.querySelector('.settings-card-pending')).toBeDefined())
    expect((reconnectButton(card) as HTMLButtonElement | undefined)?.disabled).toBe(true)

    await act(async () => {
      release({ ok: true })
    })

    await waitFor(() => expect(card.querySelector('.settings-card-pending')).toBeNull())
    await waitFor(() =>
      expect(container.textContent).toContain('Reconnected MCP server "filesystem"'),
    )
    // A confirmed live connection is a genuine success toast.
    expect(container.querySelector('.toast-success')).not.toBeNull()
  })

  it('toasts the server error when the reconnect POST fails', async () => {
    ;(api.post as ReturnType<typeof vi.fn>).mockImplementationOnce(() =>
      Promise.reject(new Error('MCP reconnect failed: Connection closed')),
    )

    const { container } = renderMcpPanel()
    const card = await findFilesystemCard(container)
    const reconnect = reconnectButton(card)
    expect(reconnect, 'Reconnect button').toBeDefined()

    fireEvent.click(reconnect!)

    await waitFor(() =>
      expect(container.textContent).toContain('MCP reconnect failed: Connection closed'),
    )
    // The failure is an error toast, and the spinner is gone once it lands.
    expect(container.querySelector('.toast-error')).not.toBeNull()
    expect(card.querySelector('.settings-card-pending')).toBeNull()
  })

  it('errors rather than claims success when the server still reports failed', async () => {
    // A reconnect that lands back on 'failed' must not toast a green
    // success — report the failure and let the card's red state speak.
    stubMcpStatus({ ...filesystemServer, status: 'failed' })

    const { container } = renderMcpPanel()
    const card = await findFilesystemCard(container)
    const reconnect = reconnectButton(card)
    expect(reconnect, 'Reconnect button').toBeDefined()

    fireEvent.click(reconnect!)

    await waitFor(() =>
      expect(container.textContent).toContain('Reconnect did not restore MCP server "filesystem"'),
    )
    expect(container.querySelector('.toast-error')).not.toBeNull()
    expect(container.querySelector('.toast-success')).toBeNull()
    expect(card.querySelector('.settings-card-pending')).toBeNull()
  })

  it('acknowledges with an info toast when the follow-up status read does not land', async () => {
    // The mount reads already resolved, so make the post-reconnect mcp-status
    // read fail: refreshMcp swallows it and returns undefined (the documented
    // flaky-read branch), and the ack must not over-claim a live connection.
    const { container } = renderMcpPanel()
    const card = await findFilesystemCard(container)
    const reconnect = reconnectButton(card)
    expect(reconnect, 'Reconnect button').toBeDefined()

    ;(api.get as ReturnType<typeof vi.fn>).mockImplementationOnce((url: string) =>
      url.endsWith('/mcp-status')
        ? Promise.reject(new Error('Request timed out after 10s'))
        : Promise.resolve({}),
    )

    fireEvent.click(reconnect!)

    await waitFor(() =>
      expect(container.textContent).toContain('Reconnect requested for MCP server "filesystem"'),
    )
    expect(container.querySelector('.toast-info')).not.toBeNull()
    expect(container.querySelector('.toast-success')).toBeNull()
    expect(card.querySelector('.settings-card-pending')).toBeNull()
  })
})

describe('SettingsPanel Appearance tab', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url === '/mcp-config') return Promise.resolve({ servers: [] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
    vi.mocked(api.post).mockResolvedValue({ session: mkSession() })
  })

  // NOTE: scoped to the returned `container`, never document-wide `screen`.
  // Every test's render is torn down by the global hook in src/test-setup.ts,
  // so this is house style rather than a workaround — a `screen` query is just
  // less clear about which panel it means.
  const switchEl = (container: HTMLElement, label: string) =>
    container.querySelector(`button[aria-label="${label}"]`)

  /** Every per-session override row, paired with the pref key its switch must
   *  write. Labels here carry NO curly quotes (unlike the global modal's
   *  "Show pinned “current question” header"). */
  const OVERRIDES = [
    ['Show pinned current question header', 'showPinnedUserMessage'],
    ['Auto-generate session recap', 'autoRecap'],
    ['Use collapsible transcript cards', 'toolGroupCards'],
  ] as const

  it('renders every override row and posts each one under its own key', async () => {
    const { container } = renderPanel({ tab: 'appearance' })

    // Each switch reflects the inherited global default (globalPrefs are all
    // true) because the session carries no override.
    await waitFor(() => expect(switchEl(container, OVERRIDES[0][0])).not.toBeNull())
    for (const [label] of OVERRIDES) {
      expect(switchEl(container, label)!.getAttribute('aria-checked')).toBe('true')
    }

    // Toggling writes THAT row's key — a copy-paste handler that reports the
    // wrong pref fails here.
    for (const [label, key] of OVERRIDES) {
      fireEvent.click(switchEl(container, label)!)
      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith('/sessions/s1/prefs', { [key]: false }))
    }
  })

  it('no longer renders the display overrides on the General tab', async () => {
    const { container } = renderPanel({ tab: 'general' })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))

    // Moved, not duplicated.
    expect(switchEl(container, 'Auto-generate session recap')).toBeNull()
  })

  describe('auto-expand-running-groups sub-setting', () => {
    const SUB_LABEL = 'Auto-expand running groups'

    it('renders indented under its parent and posts its own key', async () => {
      const { container } = renderPanel({ tab: 'appearance' })
      await waitFor(() => expect(switchEl(container, SUB_LABEL)).not.toBeNull())

      const row = switchEl(container, SUB_LABEL)!.closest('.settings-row')!
      expect(row.classList.contains('settings-row-sub')).toBe(true)
      expect(switchEl(container, SUB_LABEL)!.getAttribute('aria-checked')).toBe('true')

      fireEvent.click(switchEl(container, SUB_LABEL)!)
      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith('/sessions/s1/prefs', { autoExpandRunningGroups: false }))
    })

    it('inherits the global default and reports it in the hint', async () => {
      const { container } = renderPanel({
        tab: 'appearance',
        globalPrefs: { autoExpandRunningGroups: false },
      })
      await waitFor(() => expect(switchEl(container, SUB_LABEL)).not.toBeNull())
      expect(switchEl(container, SUB_LABEL)!.getAttribute('aria-checked')).toBe('false')
      expect(container.textContent).toContain('Inheriting global (OFF).')
    })

    it('shows a session override with a reset link that clears it', async () => {
      const { container } = renderPanel({
        tab: 'appearance',
        session: { id: 's1', running: true, terminated: false, autoExpandRunningGroups: false } as unknown as SessionInfo,
      })
      await waitFor(() => expect(switchEl(container, SUB_LABEL)).not.toBeNull())
      expect(container.textContent).toContain('Session override.')

      const reset = [...container.querySelectorAll('.settings-reset-link')].find(
        (b) => b.textContent === 'Reset (inherit global)',
      )!
      fireEvent.click(reset)
      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith('/sessions/s1/prefs', { autoExpandRunningGroups: null }))
    })

    it('hides the sub-row while the effective parent is off', async () => {
      const { container } = renderPanel({ tab: 'appearance', globalPrefs: { toolGroupCards: false } })
      await waitFor(() => expect(switchEl(container, 'Use collapsible transcript cards')).not.toBeNull())
      expect(switchEl(container, SUB_LABEL)).toBeNull()
    })

    it('keeps the sub-row when a session override re-enables the parent', async () => {
      // The gate reads the EFFECTIVE parent, not the session field: a session
      // pinning toolGroupCards=true while the global default is off still has
      // collapsible cards, so the sub-setting must stay reachable.
      const { container } = renderPanel({
        tab: 'appearance',
        session: { id: 's1', running: true, terminated: false, toolGroupCards: true } as unknown as SessionInfo,
        globalPrefs: { toolGroupCards: false },
      })
      await waitFor(() => expect(switchEl(container, SUB_LABEL)).not.toBeNull())
    })
  })
})

describe('SettingsPanel MCP source grouping', () => {
  const globalPrefs = {
    ...DEFAULT_GLOBAL_PREFS,
  } as Parameters<typeof SettingsPanel>[0]['globalPrefs']

  const mkServer = (over: Record<string, unknown>) =>
    ({ status: 'connected', tools: [{ name: 'a_tool', description: 'A tool.' }], ...over })

  /** The three canonical provenances plus the dual one: global-server is in
   *  the global library, scoped-server reports a CLI config scope, and
   *  session-server has neither marker (inline / agent-definition injection). */
  const servers = [
    mkServer({ name: 'global-server' }),
    mkServer({ name: 'scoped-server', source: 'project' }),
    mkServer({ name: 'session-server' }),
    mkServer({ name: 'dual-server', source: 'user' }),
  ]

  /** Render the session panel on its MCP tab. `mcpServers` feeds the default
   *  /mcp-status stub; `urlOverrides` swaps any endpoint's payload — an Error
   *  value rejects, a Promise value is returned as-is (for held-pending
   *  assertions), anything else resolves — so each test pins only what
   *  differs from the default table. `session` overrides the default. */
  function renderGroupedPanel(
    mcpServers: Record<string, unknown>[],
    urlOverrides: Record<string, unknown> = {},
    session: SessionInfo = mkSession(),
  ) {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      for (const [match, payload] of Object.entries(urlOverrides)) {
        if (url === match || url.endsWith(match)) {
          if (payload instanceof Error) return Promise.reject(payload)
          if (payload instanceof Promise) return payload
          return Promise.resolve(payload)
        }
      }
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: mcpServers })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url === '/mcp-config')
        return Promise.resolve({ servers: [{ name: 'global-server' }, { name: 'dual-server' }] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
    return render(
      <ToastProvider>
        <div className="settings-overlay">
          <SettingsPanel
            session={session}
            globalPrefs={globalPrefs}
            onClose={() => {}}
            onSessionUpdate={() => {}}
            tabRequest={{ tab: 'mcp', nonce: 1 }}
          />
        </div>
      </ToastProvider>,
    )
  }

  /** The `.settings-group` box whose head title matches exactly, or null when
   *  the box is (correctly) not rendered. */
  const findGroup = (container: HTMLElement, title: string) =>
    [...container.querySelectorAll('.settings-group')].find(
      (g) => g.querySelector('.settings-group-head h4')?.textContent === title,
    )

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('boxes each provenance into its own group', async () => {
    const { container } = renderGroupedPanel(servers)

    await waitFor(() => expect(container.textContent).toContain('session-server'))

    const globalGroup = findGroup(container, 'Global config')
    const cliGroup = findGroup(container, 'CLI-discovered')
    const sessionGroup = findGroup(container, 'Session only')
    expect(globalGroup, 'Global config box').toBeDefined()
    expect(cliGroup, 'CLI-discovered box').toBeDefined()
    expect(sessionGroup, 'Session only box').toBeDefined()

    // Each card lands in exactly one box.
    expect(globalGroup!.textContent).toContain('global-server')
    expect(cliGroup!.textContent).toContain('scoped-server')
    expect(sessionGroup!.textContent).toContain('session-server')
    expect(globalGroup!.textContent).not.toContain('scoped-server')
    expect(globalGroup!.textContent).not.toContain('session-server')
    expect(cliGroup!.textContent).not.toContain('global-server')
  })

  it('keeps a dual-provenance server in the Global box with both badges', async () => {
    const { container } = renderGroupedPanel(servers)
    await waitFor(() => expect(container.textContent).toContain('dual-server'))

    const globalGroup = findGroup(container, 'Global config')!
    expect(globalGroup.textContent).toContain('dual-server')
    const card = [...globalGroup.querySelectorAll('.settings-card')].find((c) =>
      c.textContent?.includes('dual-server'),
    )!
    expect(card.querySelector('.settings-card-badge.global'), 'global badge').toBeDefined()
    expect(card.querySelector('.settings-card-badge.scope'), 'scope badge').toBeDefined()
    // dual-server must NOT have been partitioned into the CLI-discovered box.
    expect(findGroup(container, 'CLI-discovered')!.textContent).not.toContain('dual-server')
  })

  it('stamps source-tone badges per provenance', async () => {
    const { container } = renderGroupedPanel(servers)
    await waitFor(() => expect(container.textContent).toContain('session-server'))

    const sessionCard = [...container.querySelectorAll('.settings-card')].find((c) =>
      c.textContent?.includes('session-server'),
    )!
    expect(sessionCard.querySelector('.settings-card-badge.session'), 'session badge').toBeDefined()

    const scopedCard = [...container.querySelectorAll('.settings-card')].find((c) =>
      c.textContent?.includes('scoped-server'),
    )!
    expect(scopedCard.querySelector('.settings-card-badge.scope'), 'scope badge').toBeDefined()
    expect(scopedCard.querySelector('.settings-card-badge.global')).toBeNull()
  })

  it('renders no provenance boxes when nothing has a source marker', async () => {
    const { container } = renderGroupedPanel([mkServer({ name: 'session-server' })])
    await waitFor(() => expect(container.textContent).toContain('session-server'))

    expect(findGroup(container, 'Global config')).toBeUndefined()
    expect(findGroup(container, 'CLI-discovered')).toBeUndefined()
    // The one non-empty box still renders, and no "No MCP servers" empty state
    // (the effective list is not empty).
    expect(findGroup(container, 'Session only')).toBeDefined()
    expect(container.textContent).not.toContain('No MCP servers')
  })

  it('shows the empty state only when the whole external list is empty', async () => {
    const { container } = renderGroupedPanel([])
    await waitFor(() => expect(container.textContent).toContain('No MCP servers'))

    expect(findGroup(container, 'Global config')).toBeUndefined()
    expect(findGroup(container, 'CLI-discovered')).toBeUndefined()
    expect(findGroup(container, 'Session only')).toBeUndefined()
  })

  it('does not flash mislabeled boxes while the global-names fetch is in flight', async () => {
    // Hold /mcp-config pending forever: until global membership is known, a
    // source-less server must NOT be by-elimination labeled "Session only —
    // not persisted" (it may well be a global-library server). The tab shows
    // the skeleton instead, then the boxes appear once the names settle.
    let releaseGlobalNames!: (value: unknown) => void
    const pendingGlobalNames = new Promise((res) => {
      releaseGlobalNames = res
    })
    const { container } = renderGroupedPanel(
      [mkServer({ name: 'global-server' })],
      { '/mcp-config': pendingGlobalNames },
      { id: 's1', running: true, terminated: false, mcpServerNames: ['global-server'] } as unknown as SessionInfo,
    )

    // No boxes (and no cards) before the names settle — the skeleton holds.
    await waitFor(() => expect(container.querySelector('.skeleton-group')).not.toBeNull())
    expect(findGroup(container, 'Session only')).toBeUndefined()
    expect(findGroup(container, 'Global config')).toBeUndefined()
    expect(container.textContent).not.toContain('global-server')

    await act(async () => {
      releaseGlobalNames({ servers: [{ name: 'global-server' }] })
    })
    await waitFor(() => expect(container.textContent).toContain('global-server'))
    expect(findGroup(container, 'Global config')!.textContent).toContain('global-server')
    expect(findGroup(container, 'Session only')).toBeUndefined()
  })

  it('reaches the empty state on a dormant session instead of sticking on the skeleton', async () => {
    // Non-running sessions never fetch mcp-status (the server 410s it), so
    // loadingMeta must settle through the not-running branch — previously it
    // held the skeleton forever and "No MCP servers" was unreachable. The
    // store mock is deliberately NON-empty: the "Available from global
    // config" section must stay hidden by the session.running gate (without
    // it, the Add buttons would render on a dormant session and every click
    // would POST into a 410) — an empty store would pass for the wrong
    // reason.
    const { container } = renderGroupedPanel(
      [],
      { '/mcp-config': { servers: [{ name: 'global-server' }] } },
      { id: 's1', running: false, terminated: false } as unknown as SessionInfo,
    )
    await waitFor(() => expect(container.textContent).toContain('No MCP servers'))
    expect(container.querySelector('.skeleton-group')).toBeNull()
    // The Add list stays dormant-session territory: no buttons that would
    // only ever POST into a 410.
    expect(container.textContent).not.toContain('Available from global config')
  })

  it('keeps a globally-defined-but-disabled server in the Global box', async () => {
    // The session stays connected to a server that was later disabled in the
    // global library: the partition must consult the full defined-name set,
    // not the enabled-only one, or the card would be mislabeled "Session
    // only — not persisted". The enabled-only filter still governs the
    // Available list (no Add button for a disabled server).
    const { container } = renderGroupedPanel(
      [mkServer({ name: 'disabled-global' })],
      { '/mcp-config': { servers: [{ name: 'disabled-global', enabled: false }] } },
    )
    await waitFor(() => expect(container.textContent).toContain('disabled-global'))

    const globalGroup = findGroup(container, 'Global config')!
    expect(globalGroup, 'Global config box').toBeDefined()
    expect(globalGroup.textContent).toContain('disabled-global')
    expect(findGroup(container, 'Session only')).toBeUndefined()
    expect(container.textContent).not.toContain('Available from global config')
  })

  it('falls back to one neutral ungrouped box when the global store read fails', async () => {
    // Provenance must not be partitioned on empty name sets — that would
    // affirmatively mislabel every global-library server as "Session only —
    // not persisted". The fallback box groups everything and suppresses the
    // by-elimination session badge.
    const { container } = renderGroupedPanel(
      [mkServer({ name: 'mystery-server' }), mkServer({ name: 'scoped-server', source: 'project' })],
      { '/mcp-config': new Error('store unreadable') },
    )
    await waitFor(() => expect(container.textContent).toContain('mystery-server'))

    expect(findGroup(container, 'Global config')).toBeUndefined()
    expect(findGroup(container, 'CLI-discovered')).toBeUndefined()
    expect(findGroup(container, 'Session only')).toBeUndefined()
    const fallback = findGroup(container, 'All servers')!
    expect(fallback, 'fallback box').toBeDefined()
    expect(fallback.textContent).toContain('mystery-server')
    expect(fallback.textContent).toContain('scoped-server')
    const mysteryCard = [...fallback.querySelectorAll('.settings-card')].find((c) =>
      c.textContent?.includes('mystery-server'),
    )!
    expect(mysteryCard.querySelector('.settings-card-badge.session')).toBeNull()
  })

  it('keeps an sdk-source server out of the CLI-discovered box', async () => {
    // source==='sdk' marks a host-registered in-process server, not a CLI
    // config scope — the CLI-discovered head would contradict the card's
    // own in-process badge.
    const { container } = renderGroupedPanel([mkServer({ name: 'host-srv', source: 'sdk' })])
    await waitFor(() => expect(container.textContent).toContain('host-srv'))

    expect(findGroup(container, 'CLI-discovered')).toBeUndefined()
    const sessionGroup = findGroup(container, 'Session only')!
    expect(sessionGroup, 'Session only box').toBeDefined()
    const card = [...sessionGroup.querySelectorAll('.settings-card')].find((c) =>
      c.textContent?.includes('host-srv'),
    )!
    expect(card.querySelector('.settings-card-badge.built-in'), 'in-process badge').toBeDefined()
  })

  it('boxes the built-in tools under their own group header', async () => {
    const { container } = renderGroupedPanel([], { '/tools': { tools: [gitToolsStatus] } })
    await waitFor(() => expect(container.textContent).toContain('git-tools'))

    const builtIn = findGroup(container, 'Built-in tools')
    expect(builtIn, 'Built-in tools box').toBeDefined()
    expect(builtIn!.querySelector('.settings-first-party-card')).toBeDefined()
    // The old bare note header is gone — the box head is the only label.
    expect(container.querySelector('.settings-section > .settings-note')).toBeNull()
  })
})

describe('SettingsPanel Context / Skills tab split', () => {
  const detailedUsage = {
    totalTokens: 50000,
    maxTokens: 200000,
    rawMaxTokens: 200000,
    percentage: 25,
    model: 'test-model',
    skills: {
      includedSkills: 1,
      totalSkills: 2,
      tokenCount: 800,
      skillFrontmatter: [{ name: 'commit-helper', source: 'project', tokens: 800 }],
    },
    agents: { tokenCount: 1200, agents: [{ agentType: 'Explore', source: 'built-in', tokens: 1200 }] },
    memoryFiles: { tokenCount: 900 },
    mcpTools: { tokenCount: 1500 },
    categories: [
      { name: 'System prompt', tokens: 10000, kind: 'used' },
      { name: 'MCP tools', tokens: 1500, kind: 'used' },
      { name: 'Deferred tool', tokens: 30000, kind: 'deferred' },
      { name: 'Auto-compact reserve', tokens: 40000, kind: 'buffer' },
      { name: 'Free space', tokens: 118500, kind: 'free' },
    ],
  }

  beforeEach(() => {
    vi.clearAllMocks()
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) return Promise.resolve({ usage: detailedUsage })
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url === '/mcp-config') return Promise.resolve({ servers: [] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      if (url.startsWith('/skills')) {
        return Promise.resolve({ skills: [], policy: { mode: 'default', enabledSkills: [] } })
      }
      return Promise.resolve({})
    })
  })

  /** The composition block: a plain div inside the group body (NOT a
   *  .settings-section — nesting one inside the .settings-group would
   *  double its chrome). */
  const compositionSection = (container: HTMLElement) =>
    container.querySelector('.settings-context-composition')

  it('moves the skill policy card to the Skills tab and keeps it off Context', async () => {
    const { container } = renderPanel({ tab: 'skills' })
    // 'Skill policy' now comes from the static group head; assert text only
    // the CARD renders (a mode-card title) so a card regression can't hide
    // behind the boilerplate.
    await waitFor(() => expect(container.textContent).toContain('Inherit (use global)'))
    // The Skills tab wants the skills token detail too, so the detailed
    // fetch fires here as well (one-shot guard shared with Context). The
    // GET now carries an AbortSignal — assert the 2-arg shape, a 1-arg
    // expectation would fail (and a 1-arg negative would pass vacuously).
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/sessions/s1/context-usage', expect.anything()))
    await waitFor(() => expect(container.textContent).toContain('Skills:'))
    expect(container.textContent).toContain('Reload skills')

    const { container: ctx } = renderPanel({ tab: 'context' })
    await waitFor(() => expect(ctx.textContent).toContain('Context composition'))
    expect(ctx.textContent).not.toContain('Skill policy')
    expect(ctx.textContent).not.toContain('Reload skills')
  })

  it('auto-loads the detailed breakdown on Context open and renders kind-badged rows with the legend', async () => {
    const { container } = renderPanel({ tab: 'context' })
    await waitFor(() => expect(container.textContent).toContain('System prompt'))

    const section = compositionSection(container)
    expect(section, 'composition section').toBeDefined()
    // Exactly the canonical categories rows — no supplement duplicates of
    // memoryFiles/mcpTools while the categories list is present.
    expect(section!.querySelectorAll('.settings-kv-row')).toHaveLength(5)
    expect(section!.querySelector('.ctx-kind-used')).not.toBeNull()
    expect(section!.querySelector('.ctx-kind-free')).not.toBeNull()
    expect(section!.querySelector('.ctx-kind-deferred')).not.toBeNull()
    expect(section!.querySelector('.ctx-kind-buffer')).not.toBeNull()
    expect(section!.textContent).toContain('auto-compact reserve')
    expect(section!.textContent).toContain('not injected (awareness only)')
    // Sub-1% rows render '<1%' instead of a rounding-to-zero '0%'
    // (MCP tools: 1500 / 200000 = 0.75%).
    expect(section!.textContent).toContain('<1%')
  })

  it('falls back to memoryFiles/mcpTools supplement rows when the payload has no categories', async () => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) {
        const { categories: _omitted, ...rest } = detailedUsage
        return Promise.resolve({ usage: rest })
      }
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      return Promise.resolve({})
    })

    const { container } = renderPanel({ tab: 'context' })
    await waitFor(() => expect(container.textContent).toContain('Memory files'))

    const section = compositionSection(container)!
    expect(section.querySelectorAll('.settings-kv-row')).toHaveLength(2)
    // No canonical rows → no kind legend (nothing to explain).
    expect(section.querySelector('.ctx-kind-legend')).toBeNull()
  })

  it('does not fetch the detailed breakdown for a dormant session', async () => {
    // /context-usage is a live-Query-only control read (the server 410s it
    // for dormant sessions) — the auto-load must stay gated on running.
    const { container } = renderPanel({
      tab: 'context',
      session: { id: 's1', running: false, terminated: false } as unknown as SessionInfo,
    })
    await new Promise((res) => setTimeout(res, 0))
    // Count over mock.calls: a negative toHaveBeenCalledWith would pass
    // vacuously if a regression changed the call arity.
    const contextUsageCalls = () =>
      (api.get as ReturnType<typeof vi.fn>).mock.calls.filter(([u]) =>
        String(u).endsWith('/context-usage')).length
    expect(contextUsageCalls()).toBe(0)
    // And the tab says why there is no breakdown instead of a silent blank.
    expect(container.textContent).toContain('Resume the session to load the context breakdown.')
  })

  it('offers a retry on the Skills tab when the detailed fetch fails, and recovers', async () => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) return Promise.reject(new Error('timed out'))
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url.startsWith('/skills')) {
        return Promise.resolve({ skills: [], policy: { mode: 'default', enabledSkills: [] } })
      }
      return Promise.resolve({})
    })

    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain("Couldn't load the skill token breakdown"))

    // Recover the endpoint, click retry → the skills summary appears.
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) return Promise.resolve({ usage: detailedUsage })
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url.startsWith('/skills')) {
        return Promise.resolve({ skills: [], policy: { mode: 'default', enabledSkills: [] } })
      }
      return Promise.resolve({})
    })
    const retry = [...container.querySelectorAll('.settings-reset-link')].find(
      (b) => b.textContent === 'retry',
    )!
    fireEvent.click(retry)
    await waitFor(() => expect(container.textContent).toContain('Skills:'))
    expect(container.textContent).not.toContain("Couldn't load the skill token breakdown")
  })

  it('surfaces the failed breakdown on the Context tab too, with a retry', async () => {
    // The Skills tab has its own error hint; the composition section on the
    // Context tab must not render a silent blank on the same failure.
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) return Promise.reject(new Error('timed out'))
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      return Promise.resolve({})
    })

    const { container } = renderPanel({ tab: 'context' })
    await waitFor(() =>
      expect(container.textContent).toContain("Couldn't load the breakdown"))
    expect(compositionSection(container)!.textContent).toContain('retry')

    // Recover + retry → rows land.
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) return Promise.resolve({ usage: detailedUsage })
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      return Promise.resolve({})
    })
    fireEvent.click(compositionSection(container)!.querySelector('.settings-reset-link')!)
    await waitFor(() => expect(container.textContent).toContain('System prompt'))
  })

  it('refetches the token breakdown after Reload skills (one-shot guard re-armed)', async () => {
    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))

    const contextUsageCalls = () =>
      (api.get as ReturnType<typeof vi.fn>).mock.calls.filter(([u]) =>
        String(u).endsWith('/context-usage')).length
    const before = contextUsageCalls()
    expect(before).toBeGreaterThan(0)

    const reload = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Reload skills',
    )!
    fireEvent.click(reload)
    // Dropping the usageFetchedRef.current = false re-arm in reloadSkills
    // keeps every other test green — this pins it.
    await waitFor(() => expect(contextUsageCalls()).toBe(before + 1))
  })

  it('tells a dormant session to resume before the skill breakdown can load', async () => {
    const { container } = renderPanel({
      tab: 'skills',
      session: { id: 's1', running: false, terminated: false } as unknown as SessionInfo,
    })
    await waitFor(() =>
      expect(container.textContent).toContain('Resume the session to load the skill token breakdown.'))
  })
})

describe('SettingsPanel grouped tab nav', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Same per-URL mocks as the MCP/Appearance describes — the MCP tab reads
    // `mcp` straight off the /mcp-status payload, so a bare `{}` 500s it.
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url === '/mcp-config') return Promise.resolve({ servers: [] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
    vi.mocked(api.post).mockResolvedValue({ session: mkSession() })
  })

  const groupBtns = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>('.settings-tab-groups button')]
  const leafBtns = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>('.settings-tab-leaves button')]
  const activeGroup = (container: HTMLElement) =>
    container.querySelector('.settings-tab-groups .active')?.textContent
  const activeLeaf = (container: HTMLElement) =>
    container.querySelector('.settings-tab-leaves .active')?.textContent
  const clickBtn = (buttons: () => HTMLElement[], label: string) =>
    fireEvent.click(buttons().find((b) => b.textContent === label)!)

  it('renders four group pills and only the active group’s leaves', () => {
    const { container } = renderPanel({ tab: 'general' })
    expect(groupBtns(container).map((b) => b.textContent)).toEqual([
      'General', 'Behavior', 'Integrations', 'Diagnostics',
    ])
    expect(leafBtns(container).map((b) => b.textContent)).toEqual(['General', 'Appearance'])
    expect(activeGroup(container)).toBe('General')
    expect(activeLeaf(container)).toBe('General')
  })

  it('deep-links into a leaf via tabRequest and activates the leaf’s group', () => {
    const { container } = renderPanel({ tab: 'mcp' })
    expect(activeGroup(container)).toBe('Integrations')
    expect(activeLeaf(container)).toBe('MCP Servers')
  })

  it('clicking a group lands on its first leaf and remembers the last visited leaf', async () => {
    const { container } = renderPanel({ tab: 'general' })

    clickBtn(() => groupBtns(container), 'Integrations')
    await waitFor(() => expect(activeLeaf(container)).toBe('MCP Servers'))

    clickBtn(() => leafBtns(container), 'Plugins')
    await waitFor(() => expect(activeLeaf(container)).toBe('Plugins'))

    // Away and back: the group reopens on the leaf last visited in it.
    clickBtn(() => groupBtns(container), 'General')
    await waitFor(() => expect(activeLeaf(container)).toBe('General'))
    clickBtn(() => groupBtns(container), 'Integrations')
    await waitFor(() => expect(activeLeaf(container)).toBe('Plugins'))
  })

  it('a fresh nonce in tabRequest switches to the requested tab even while mounted', async () => {
    // Pins the deep-link contract: the nonce (not the tab value) drives the
    // re-apply, so a second request for a DIFFERENT tab lands even when the
    // panel is already mounted on the first tab. The outer App-level sessionId
    // filter and the (removed) stableSettingsTabRequest memo are not involved
    // here — this pins the SettingsPanel's own nonce-re-apply logic.
    const { container, rerender } = renderPanel({ tab: 'general' })
    await waitFor(() => expect(activeLeaf(container)).toBe('General'))

    // Re-render with a new nonce pointing at a different leaf.
    rerender(
      <ToastProvider>
        <div className="settings-overlay">
          <SettingsPanel
            session={mkSession()}
            globalPrefs={
              {
                ...DEFAULT_GLOBAL_PREFS,
              } as Parameters<typeof SettingsPanel>[0]['globalPrefs']
            }
            onClose={() => {}}
            onSessionUpdate={() => {}}
            tabRequest={{ tab: 'mcp', nonce: 2 }}
          />
        </div>
      </ToastProvider>,
    )
    await waitFor(() => expect(activeGroup(container)).toBe('Integrations'))
    await waitFor(() => expect(activeLeaf(container)).toBe('MCP Servers'))
  })

  it('a null tabRequest (a request for another sessionId) does not switch the current tab', async () => {
    // The App's sessionId filter passes null to panels whose sessionId does
    // not match the request. A null tabRequest must NOT switch the tab — the
    // panel stays where the user left it.
    const { container, rerender } = renderPanel({ tab: 'general' })
    await waitFor(() => expect(activeLeaf(container)).toBe('General'))

    rerender(
      <ToastProvider>
        <div className="settings-overlay">
          <SettingsPanel
            session={mkSession()}
            globalPrefs={
              {
                ...DEFAULT_GLOBAL_PREFS,
              } as Parameters<typeof SettingsPanel>[0]['globalPrefs']
            }
            onClose={() => {}}
            onSessionUpdate={() => {}}
            tabRequest={null}
          />
        </div>
      </ToastProvider>,
    )
    // Still on General — the null request did not switch.
    await waitFor(() => expect(activeLeaf(container)).toBe('General'))
  })
})

describe('SettingsPanel plugins tab — per-session enabled state', () => {
  /** A command tagged `(plugA)` / `(plugB)` groups it under that plugin —
   *  the tag must ALSO appear in the reloadPlugins response (pluginNames),
   *  else keyFor() classifies it built-in. */
  const taggedCommand = (plugin: string) => ({
    name: `skill-${plugin}`,
    description: `(${plugin}) A bundled skill`,
    argumentHint: '',
  }) as unknown as SlashCommand

  const renderPluginsTab = (session: SessionInfo) => {
    const panel = renderPanel({
      session,
      tab: 'plugins',
      commands: [taggedCommand('plugA'), taggedCommand('plugB')],
    })
    const dotEl = (cardName: string) =>
      [...panel.container.querySelectorAll('.settings-card')]
        .find((el) => el.querySelector('.settings-card-name')?.textContent === cardName)
        ?.querySelector<HTMLElement>('.settings-card-dot')
    return {
      ...panel,
      // Cards only exist once the reload POST has landed (it supplies the
      // plugin name→meta map).
      open: async () => {
        const reload = [...panel.container.querySelectorAll('button')].find(
          (b) => b.textContent === 'Reload plugins',
        )!
        fireEvent.click(reload)
        await waitFor(() => expect(panel.container.textContent).toContain('plugA'))
      },
      dotVar: (cardName: string) => dotEl(cardName)?.style.getPropertyValue('--dot'),
      dotFollows: (cardName: string) => dotEl(cardName)?.hasAttribute('data-follow') ?? false,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url === '/mcp-config') return Promise.resolve({ servers: [] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
    ;(api.post as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/plugins/reload')) {
        return Promise.resolve({
          result: {
            plugins: [
              { name: 'plugA', path: '/fake/plugA' },
              { name: 'plugB', path: '/fake/plugB' },
            ],
          },
        })
      }
      return Promise.resolve({})
    })
  })

  it('derives the initial dot from the materialized session subset (plugA pinned on, plugB off)', async () => {
    const view = renderPluginsTab(
      { id: 's1', running: true, terminated: false, enabledPlugins: ['plugA@mp1'] } as unknown as SessionInfo,
    )
    await view.open()
    expect(view.dotVar('plugA')).toBe('var(--plugin-active)')
    expect(view.dotFollows('plugA')).toBe(false)
    expect(view.dotVar('plugB')).toBe('var(--plugin-inactive)')
    expect(view.dotFollows('plugB')).toBe(false)
  })

  it('renders an undefined subset as the hollow follows-marketplace dot, not a state claim', async () => {
    // The unpinned session follows the marketplace toggle — its live state is
    // not observable client-side (the global ripple applies live without
    // materializing), so the dot must assert nothing.
    const view = renderPluginsTab({ id: 's1', running: true, terminated: false } as unknown as SessionInfo)
    await view.open()
    expect(view.dotFollows('plugA')).toBe(true)
    expect(view.dotFollows('plugB')).toBe(true)
  })
})

describe('SettingsPanel locked-feature gates (native vs claude vs legacy)', () => {
  // The projected native frame: plugins supported (the T6 capability flip) and
  // hooks supported (the engine runs the session-scoped config plus plugin
  // sources); memory/sandbox/account explicit false. The gate convention is
  // `!== false`, so a legacy frame (booleans undefined) stays claude-compatible
  // — pinned in its own tests below.
  const nativeSession = {
    id: 's1',
    provider: 'native',
    running: true,
    terminated: false,
    pluginsSupported: true,
    hooksSupported: true,
    memorySupported: false,
    sandboxSupported: false,
    accountInfoSupported: false,
  } as unknown as SessionInfo
  const claudeSession = {
    id: 's1',
    provider: 'claude',
    running: true,
    terminated: false,
    pluginsSupported: true,
    hooksSupported: true,
    memorySupported: true,
    sandboxSupported: true,
    accountInfoSupported: true,
  } as unknown as SessionInfo

  const leaves = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>('.settings-tab-leaves button')].map((b) => b.textContent)
  const notice = (container: HTMLElement) => container.querySelector('.requires-cli-notice')
  const switchEl = (container: HTMLElement, label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  /** The `.settings-group` box whose head title matches exactly. */
  const findGroup = (container: HTMLElement, title: string) =>
    [...container.querySelectorAll('.settings-group')].find(
      (g) => g.querySelector('.settings-group-head h4')?.textContent === title,
    )

  beforeEach(() => {
    vi.clearAllMocks()
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url.endsWith('/hooks')) return Promise.resolve({ hooks: {}, runs: [] })
      if (url.endsWith('/usage')) return Promise.resolve({ usage: null })
      if (url.endsWith('/account')) return Promise.resolve({ account: null })
      if (url === '/mcp-config') return Promise.resolve({ servers: [] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
    ;(api.post as ReturnType<typeof vi.fn>).mockResolvedValue({})
  })

  // ── Plugins tab: show-but-locked (the leaf is no longer hidden) ──

  it('keeps the Plugins leaf visible for a native session', async () => {
    const { container } = renderPanel({ session: nativeSession, tab: 'mcp' })
    await waitFor(() => expect(container.querySelector('.settings-tab-leaves')).not.toBeNull())
    expect(leaves(container)).toEqual(['MCP Servers', 'Plugins'])
  })

  it('keeps the Plugins leaf for a claude session', async () => {
    const { container } = renderPanel({ session: claudeSession, tab: 'mcp' })
    await waitFor(() => expect(container.querySelector('.settings-tab-leaves')).not.toBeNull())
    expect(leaves(container)).toEqual(['MCP Servers', 'Plugins'])
  })

  it('a Plugins deep link on a plugins-locked frame lands on the locked tab with the notice and never reloads plugins', async () => {
    // Native projects pluginsSupported: true now; the lock gate itself is
    // exercised on a frame whose plugins boolean is false (the `!== false`
    // convention, same as the single-false-boolean test below).
    const session = { ...nativeSession, pluginsSupported: false } as SessionInfo
    const { container } = renderPanel({ session, tab: 'plugins' })
    await waitFor(() =>
      expect(container.querySelector('.settings-tab-leaves .active')?.textContent).toBe('Plugins'),
    )
    expect(notice(container)?.textContent).toContain('requires the Claude CLI')
    // No dead controls behind the notice: the reload/browse actions are gone.
    expect(container.textContent).not.toContain('Reload plugins')
    expect(container.textContent).not.toContain('Browse plugins')
    // Let the deferred auto-reload effect (setTimeout 0) run if it were armed.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    const reloadCalls = (api.post as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) =>
      String(url).endsWith('/plugins/reload'),
    )
    expect(reloadCalls).toHaveLength(0)
  })

  it('clicking the Plugins leaf on a plugins-locked frame shows the locked notice', async () => {
    const session = { ...nativeSession, pluginsSupported: false } as SessionInfo
    const { container } = renderPanel({ session, tab: 'mcp' })
    await waitFor(() => expect(container.querySelector('.settings-tab-leaves')).not.toBeNull())
    const pluginsLeaf = [...container.querySelectorAll<HTMLButtonElement>('.settings-tab-leaves button')]
      .find((b) => b.textContent === 'Plugins')!
    fireEvent.click(pluginsLeaf)
    await waitFor(() => expect(notice(container)).not.toBeNull())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    const reloadCalls = (api.post as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) =>
      String(url).endsWith('/plugins/reload'),
    )
    expect(reloadCalls).toHaveLength(0)
  })

  it('native plugins tab renders the live panel, no notice (the T6 capability flip)', async () => {
    const { container } = renderPanel({ session: nativeSession, tab: 'plugins' })
    await waitFor(() => expect(container.textContent).toContain('Reload plugins'))
    expect(notice(container)).toBeNull()
  })

  it('claude plugins tab renders the live panel, no notice', async () => {
    const { container } = renderPanel({ session: claudeSession, tab: 'plugins' })
    await waitFor(() => expect(container.textContent).toContain('Reload plugins'))
    expect(notice(container)).toBeNull()
  })

  // ── Hooks tab ──

  it('native hooks tab mounts the live HooksPanel with the source-coverage note', async () => {
    const { container } = renderPanel({ session: nativeSession, tab: 'hooks' })
    await waitFor(() => expect(container.textContent).toContain('Configured Hooks'))
    expect(notice(container)).toBeNull()
    // Source coverage (settings files / agent frontmatter) is a panel note
    // instead of a locked surface.
    expect(container.textContent).toContain('Hooks in settings files')
    const hooksCalls = (api.get as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) =>
      String(url).endsWith('/hooks'),
    )
    expect(hooksCalls.length).toBeGreaterThan(0)
  })

  it('claude hooks tab mounts the live HooksPanel, no notice', async () => {
    const { container } = renderPanel({ session: claudeSession, tab: 'hooks' })
    await waitFor(() => expect(container.textContent).toContain('Configured Hooks'))
    expect(notice(container)).toBeNull()
  })

  it('legacy frame (booleans undefined): hooks tab stays claude-compatible', async () => {
    const { container } = renderPanel({ session: mkSession(), tab: 'hooks' })
    await waitFor(() => expect(container.textContent).toContain('Configured Hooks'))
    expect(notice(container)).toBeNull()
  })

  // ── Memory section (General tab) ──

  it('native memory controls are disabled with the notice', async () => {
    const { container } = renderPanel({ session: nativeSession, tab: 'general' })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    const memoryGroup = findGroup(container, 'Memory')!
    expect(memoryGroup, 'Memory group stays visible').toBeDefined()
    expect(memoryGroup.querySelector('.requires-cli-notice')?.textContent).toContain('requires the Claude CLI')
    expect(switchEl(container, 'Auto-memory')!.disabled).toBe(true)
    expect(switchEl(container, 'Background memory consolidation')!.disabled).toBe(true)
    const dirInput = container.querySelector<HTMLInputElement>('input[id$="-memory-dir"]')!
    expect(dirInput.disabled).toBe(true)
  })

  it('claude memory controls are enabled, no notice', async () => {
    const { container } = renderPanel({ session: claudeSession, tab: 'general' })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    expect(switchEl(container, 'Auto-memory')!.disabled).toBe(false)
    expect(switchEl(container, 'Background memory consolidation')!.disabled).toBe(false)
    expect(container.querySelector<HTMLInputElement>('input[id$="-memory-dir"]')!.disabled).toBe(false)
    expect(notice(container)).toBeNull()
  })

  it('legacy frame (booleans undefined): memory controls stay enabled', async () => {
    const { container } = renderPanel({ session: mkSession(), tab: 'general' })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    expect(switchEl(container, 'Auto-memory')!.disabled).toBe(false)
    expect(notice(container)).toBeNull()
  })

  // ── Sandbox section (General tab): shown-but-locked, no longer hidden ──

  it('native sandbox section stays visible with disabled controls and the notice', async () => {
    const { container } = renderPanel({ session: nativeSession, tab: 'general' })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    const sandboxGroup = findGroup(container, 'Sandbox')!
    expect(sandboxGroup, 'Sandbox group stays visible').toBeDefined()
    expect(sandboxGroup.querySelector('.requires-cli-notice')?.textContent).toContain('requires the Claude CLI')
    expect(switchEl(container, 'Run commands in a sandbox')!.disabled).toBe(true)
    // Only the sandbox controls lock — the rest of the general tab stays.
    expect(findGroup(container, 'Session')).toBeDefined()
  })

  it('claude sandbox controls are enabled, no notice', async () => {
    const { container } = renderPanel({ session: claudeSession, tab: 'general' })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    expect(switchEl(container, 'Run commands in a sandbox')!.disabled).toBe(false)
    expect(notice(container)).toBeNull()
  })

  it('legacy frame (booleans undefined): sandbox section stays enabled', async () => {
    const { container } = renderPanel({ session: mkSession(), tab: 'general' })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    expect(findGroup(container, 'Sandbox')).toBeDefined()
    expect(switchEl(container, 'Run commands in a sandbox')!.disabled).toBe(false)
    expect(notice(container)).toBeNull()
  })

  // ── Each surface gates on its OWN boolean, not a shared provider check ──

  it('a single false boolean locks only its own surface', async () => {
    const session = { ...claudeSession, memorySupported: false } as SessionInfo
    const { container } = renderPanel({ session, tab: 'general' })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    expect(switchEl(container, 'Auto-memory')!.disabled).toBe(true)
    expect(findGroup(container, 'Memory')!.querySelector('.requires-cli-notice')).not.toBeNull()
    // Sandbox keeps its own (true) flag: enabled, no notice in its group.
    expect(switchEl(container, 'Run commands in a sandbox')!.disabled).toBe(false)
    expect(findGroup(container, 'Sandbox')!.querySelector('.requires-cli-notice')).toBeNull()
  })

  // ── Account section (Usage tab) ──

  it('native usage tab shows the account locked note', async () => {
    const { container } = renderPanel({ session: nativeSession, tab: 'usage' })
    await waitFor(() => expect(container.textContent).toContain('Session usage'))
    const account = container.querySelector('.usage-account')!
    expect(account, 'Account section').toBeDefined()
    expect(account.querySelector('.requires-cli-notice')?.textContent).toContain('requires the Claude CLI')
  })

  it('claude usage tab shows no locked note', async () => {
    const { container } = renderPanel({ session: claudeSession, tab: 'usage' })
    await waitFor(() => expect(container.textContent).toContain('Session usage'))
    expect(notice(container)).toBeNull()
  })
})

describe('SettingsPanel Loaded skills preview', () => {
  /** The filesystem record the /skills list resolves 'commit-helper' to. */
  const fsSkill = mkSkillRecord({
    name: 'commit-helper',
    description: 'Conventional commit helper',
    path: '/work/proj/.claude/skills/commit-helper/SKILL.md',
    relativePath: '.claude/skills/commit-helper/SKILL.md',
  })
  /** Its SKILL.md — a heading + bold run so assertions can tell the shared
   *  markdown pipeline from a raw <pre>. */
  const fsSkillWithContent = {
    ...fsSkill,
    content: [
      '---',
      'name: commit-helper',
      'description: Conventional commit helper',
      '---',
      '',
      '# Commit Helper',
      '',
      'Use **conventional commits**.',
    ].join('\n'),
  }

  /** Wire the api mock: the context-usage breakdown carries one loaded skill
   *  row, and GET /skills returns `skills` as the filesystem list. Content
   *  URLs must be matched BEFORE the bare /skills list route. */
  const mockApis = (opts: {
    skills: unknown[]
    frontmatterRow?: { name: string; source: string; tokens: number }
  }) => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) {
        return Promise.resolve({
          usage: {
            skills: {
              includedSkills: 1,
              totalSkills: 1,
              tokenCount: 800,
              skillFrontmatter: [
                opts.frontmatterRow ?? { name: 'commit-helper', source: 'project', tokens: 800 },
              ],
            },
          },
        })
      }
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url.startsWith('/skills/project/commit-helper')) {
        return Promise.resolve({ skill: fsSkillWithContent })
      }
      if (url.startsWith('/skills/user/commit-helper')) {
        return Promise.resolve({ skill: { ...fsSkillWithContent, scope: 'user' } })
      }
      if (url.startsWith('/skills')) {
        return Promise.resolve({
          skills: opts.skills,
          policy: { mode: 'default', enabledSkills: [] },
        })
      }
      return Promise.resolve({})
    })
  }

  const loadedRow = (container: HTMLElement) => {
    const row = [...container.querySelectorAll('.settings-kv-row')].find((r) =>
      r.textContent?.includes('commit-helper'),
    )
    expect(row, 'loaded-skill row').toBeDefined()
    return row!
  }

  /** The row becomes a click target only after the /skills list resolves its
   *  scope — wait for that before clicking (the summary text lands first). */
  const clickableRow = async (container: HTMLElement) => {
    await waitFor(() => expect(loadedRow(container).closest('button')).not.toBeNull())
    return loadedRow(container)
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('opens the skill preview modal when a loaded skill row is clicked', async () => {
    mockApis({ skills: [fsSkill] })
    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))

    fireEvent.click(await clickableRow(container))
    // Scope comes from the filesystem record, not the opaque `source` field.
    await waitFor(() =>
      expect(
        (api.get as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
          String(u).startsWith('/skills/project/commit-helper'),
        ),
      ).toBe(true),
    )
    await waitFor(() => expect(screen.getByText('Frontmatter')).toBeTruthy())
    // Body renders through the shared markdown pipeline (parity with the
    // global settings preview): `**conventional commits**` → <strong>.
    const strong = document.querySelector('.settings-skill-preview-content strong')
    expect(strong?.textContent).toBe('conventional commits')
    expect(document.querySelector('.settings-skill-preview-content h3')?.textContent).toBe(
      'Commit Helper',
    )
  })

  it('same-name loaded skill resolves to the higher-precedence shared root', async () => {
    // Both records share a name; the project-level .agents copy must win the
    // row resolution (the native catalog loads it), not the user-level one
    // that happens to list first.
    const agentsUser = mkSkillRecord({
      name: 'commit-helper',
      scope: 'agents-user',
      path: '/home/u/.agents/skills/commit-helper/SKILL.md',
    })
    const agentsProject = mkSkillRecord({
      name: 'commit-helper',
      scope: 'agents-project',
      path: '/work/proj/.agents/skills/commit-helper/SKILL.md',
    })
    mockApis({ skills: [agentsUser, agentsProject] })
    const base = (api.get as ReturnType<typeof vi.fn>).getMockImplementation()!
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.startsWith('/skills/agents-project/commit-helper')) {
        return Promise.resolve({ skill: { ...fsSkillWithContent, scope: 'agents-project' } })
      }
      return base(url)
    })
    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))

    fireEvent.click(await clickableRow(container))
    await waitFor(() =>
      expect(
        (api.get as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
          String(u).startsWith('/skills/agents-project/commit-helper'),
        ),
      ).toBe(true),
    )
  })

  it('a claude session resolves loaded rows only against Claude-native roots', async () => {
    // The CLI never discovers .agents/skills — a same-named shared-root record
    // must not win the row resolution for a claude session.
    const userClaude = mkSkillRecord({
      name: 'commit-helper',
      scope: 'user',
      path: '/home/u/.claude/skills/commit-helper/SKILL.md',
    })
    const agentsProject = mkSkillRecord({
      name: 'commit-helper',
      scope: 'agents-project',
      path: '/work/proj/.agents/skills/commit-helper/SKILL.md',
    })
    mockApis({ skills: [userClaude, agentsProject] })
    const { container } = renderPanel({
      tab: 'skills',
      session: { ...mkSession(), provider: 'claude', cwd: '/work/proj' } as SessionInfo,
    })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))

    fireEvent.click(await clickableRow(container))
    await waitFor(() =>
      expect(
        (api.get as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
          String(u).startsWith('/skills/user/commit-helper'),
        ),
      ).toBe(true),
    )
    expect(
      (api.get as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
        String(u).startsWith('/skills/agents-project/'),
      ),
    ).toBe(false)
  })

  it('a valid lower-precedence copy beats an invalid higher-precedence one', async () => {
    // The native catalog drops invalid records BEFORE deduping; the row
    // resolver must mirror that, not rank the invalid project copy first.
    const invalidProject = mkSkillRecord({
      name: 'commit-helper',
      scope: 'project',
      valid: false,
      errors: ['frontmatter.description is required'],
      path: '/work/proj/.claude/skills/commit-helper/SKILL.md',
    })
    const validUser = mkSkillRecord({
      name: 'commit-helper',
      scope: 'user',
      path: '/home/u/.claude/skills/commit-helper/SKILL.md',
    })
    mockApis({ skills: [invalidProject, validUser] })
    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))

    fireEvent.click(await clickableRow(container))
    await waitFor(() =>
      expect(
        (api.get as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
          String(u).startsWith('/skills/user/commit-helper'),
        ),
      ).toBe(true),
    )
  })

  it('a claude session policy allowlist never offers shared-root-only skills', async () => {
    const agentsOnly = mkSkillRecord({
      name: 'agents-only',
      scope: 'agents-project',
      path: '/work/proj/.agents/skills/agents-only/SKILL.md',
    })
    const nativeRoot = mkSkillRecord({
      name: 'native-root',
      scope: 'project',
      path: '/work/proj/.claude/skills/native-root/SKILL.md',
    })
    mockApis({ skills: [agentsOnly, nativeRoot] })
    const { container } = renderPanel({
      tab: 'skills',
      session: {
        ...mkSession(),
        provider: 'claude',
        cwd: '/work/proj',
        skillOverride: { kind: 'mode', mode: 'allowlist', allowlist: [] },
      } as SessionInfo,
    })
    await waitFor(() => expect(container.textContent).toContain('native-root'))
    const checks = [...container.querySelectorAll('.settings-skill-check')]
    expect(checks.some((c) => c.textContent?.includes('native-root'))).toBe(true)
    expect(checks.some((c) => c.textContent?.includes('agents-only'))).toBe(false)
  })

  it('resolves the scope from the skill list and ignores the row source', async () => {
    // source 'userSettings' is an opaque SDK identifier (not a scope) —
    // resolution must come from the filesystem list (here: a user-scope record).
    mockApis({
      skills: [{ ...fsSkill, scope: 'user', path: '/home/u/.claude/skills/commit-helper/SKILL.md' }],
      frontmatterRow: { name: 'commit-helper', source: 'userSettings', tokens: 800 },
    })
    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))

    fireEvent.click(await clickableRow(container))
    await waitFor(() =>
      expect(
        (api.get as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
          String(u).startsWith('/skills/user/commit-helper'),
        ),
      ).toBe(true),
    )
    await waitFor(() => expect(screen.getByText('Frontmatter')).toBeTruthy())
  })

  it('does not preview plugin rows even when a filesystem skill shares their name', async () => {
    // Two plugin-skill rows (one flagged by source 'plugin', one by the
    // pluginName sidecar the CLI attaches) colliding with a real filesystem
    // skill named commit-helper. Name-only resolution would substitute the
    // filesystem record and show a different skill than the row describes.
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) {
        return Promise.resolve({
          usage: {
            skills: {
              includedSkills: 2,
              totalSkills: 2,
              tokenCount: 1600,
              skillFrontmatter: [
                { name: 'commit-helper', source: 'plugin', tokens: 700 },
                { name: 'commit-helper', source: 'userSettings', pluginName: 'my-plugin', tokens: 100 },
              ],
            },
          },
        })
      }
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url.startsWith('/skills/project/commit-helper')) {
        return Promise.resolve({ skill: fsSkillWithContent })
      }
      if (url.startsWith('/skills')) {
        return Promise.resolve({
          skills: [fsSkill],
          policy: { mode: 'default', enabledSkills: [] },
        })
      }
      return Promise.resolve({})
    })

    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))
    await waitFor(() =>
      expect(
        (api.get as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
          String(u).startsWith('/skills'),
        ),
      ).toBe(true),
    )
    await new Promise((res) => setTimeout(res, 0))

    // Neither plugin row is a click target, and clicking anyway opens nothing.
    const rows = [...container.querySelectorAll('.settings-kv-row')].filter((r) =>
      r.textContent?.includes('commit-helper'),
    )
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.closest('button')).toBeNull()
      fireEvent.click(row)
    }
    await new Promise((res) => setTimeout(res, 0))
    expect(document.body.textContent).not.toContain('Frontmatter')
  })

  it('keeps rows without a filesystem skill plain — plugin skills are not previewable', async () => {
    mockApis({
      skills: [],
      frontmatterRow: { name: 'commit-helper', source: 'plugin', tokens: 800 },
    })
    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))
    // Let the /skills list fetch settle so "not clickable" reads as the
    // resolver's decision, not as a row that hasn't been classified yet.
    await waitFor(() =>
      expect(
        (api.get as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
          String(u).startsWith('/skills'),
        ),
      ).toBe(true),
    )
    await new Promise((res) => setTimeout(res, 0))

    const row = loadedRow(container)
    // No dead click target: an unresolvable row is not (wrapped in) a button.
    expect(row.closest('button')).toBeNull()
    fireEvent.click(row)
    await new Promise((res) => setTimeout(res, 0))
    const contentFetches = (api.get as ReturnType<typeof vi.fn>).mock.calls.filter(([u]) =>
      /\/skills\/(user|project)\//.test(String(u)),
    )
    expect(contentFetches).toHaveLength(0)
    expect(document.body.textContent).not.toContain('Frontmatter')
  })

  it('shows the last-clicked skill when two preview fetches resolve out of order', async () => {
    // Two rows; each content GET resolves only when the test says so. Click A
    // then B, resolve B first, then A — the stale A response must not
    // overwrite B's modal.
    const fsSkillB = { ...fsSkill, name: 'second-helper', path: '/work/proj/.claude/skills/second-helper/SKILL.md' }
    const contentA = { ...fsSkillWithContent }
    const contentB = {
      ...fsSkillWithContent,
      name: 'second-helper',
      content: fsSkillWithContent.content.replace('Commit Helper', 'Second Helper'),
    }
    let resolveA!: (v: unknown) => void
    let resolveB!: (v: unknown) => void
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) {
        return Promise.resolve({
          usage: {
            skills: {
              includedSkills: 2,
              totalSkills: 2,
              tokenCount: 1600,
              skillFrontmatter: [
                { name: 'commit-helper', source: 'project', tokens: 800 },
                { name: 'second-helper', source: 'project', tokens: 800 },
              ],
            },
          },
        })
      }
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url.startsWith('/skills/project/commit-helper')) {
        return new Promise((res) => { resolveA = res })
      }
      if (url.startsWith('/skills/project/second-helper')) {
        return new Promise((res) => { resolveB = res })
      }
      if (url.startsWith('/skills')) {
        return Promise.resolve({
          skills: [fsSkill, fsSkillB],
          policy: { mode: 'default', enabledSkills: [] },
        })
      }
      return Promise.resolve({})
    })

    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))
    await clickableRow(container)

    const rowFor = (name: string) =>
      [...container.querySelectorAll('.settings-kv-row')].find((r) =>
        r.textContent?.includes(name),
      )!
    fireEvent.click(rowFor('commit-helper'))
    fireEvent.click(rowFor('second-helper'))
    await waitFor(() => expect(resolveB).toBeDefined())

    resolveB({ skill: contentB })
    await waitFor(() =>
      expect(document.querySelector('.settings-skill-preview-content h3')?.textContent).toBe(
        'Second Helper',
      ),
    )
    // Stale A lands last — last-clicked B must keep the modal.
    resolveA({ skill: contentA })
    await new Promise((res) => setTimeout(res, 0))
    expect(document.querySelector('.settings-skill-preview-title')?.textContent).toContain(
      'second-helper',
    )
    expect(document.querySelector('.settings-skill-preview-content h3')?.textContent).toBe(
      'Second Helper',
    )
  })

  it('surfaces the skill-list fetch failure instead of silently unpreviewable rows', async () => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) {
        return Promise.resolve({
          usage: {
            skills: {
              includedSkills: 1,
              totalSkills: 1,
              tokenCount: 800,
              skillFrontmatter: [{ name: 'commit-helper', source: 'project', tokens: 800 }],
            },
          },
        })
      }
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url.startsWith('/skills')) return Promise.reject(new Error('list down'))
      return Promise.resolve({})
    })

    const { container } = renderPanel({ tab: 'skills' })
    await waitFor(() => expect(container.textContent).toContain('Skills:'))
    // The failure must be visible in the breakdown, not swallowed into rows
    // that silently lose their click targets.
    await waitFor(() => expect(container.textContent).toContain("Couldn't load the skill list"))
    expect(container.textContent).toContain('list down')
  })
})

describe('SettingsPanel provider row', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url.endsWith('/mcp-status')) return Promise.resolve({ mcp: [] })
      if (url.endsWith('/tools')) return Promise.resolve({ tools: [] })
      if (url === '/profiles') return Promise.resolve({ profiles: [] })
      if (url === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve({})
    })
  })

  /** The read-only Provider row inside the General tab's Session group. */
  const providerRow = (container: HTMLElement) =>
    [...container.querySelectorAll('.settings-row')].find(
      (r) => r.querySelector('.settings-row-title')?.textContent === 'Provider',
    )

  it('labels a missing provider as the Claude CLI default', async () => {
    const { container } = renderPanel({ tab: 'general', session: mkSession() })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    const row = providerRow(container)
    expect(row, 'Provider row').toBeDefined()
    expect(row!.querySelector('.settings-readonly-value')?.textContent).toBe('Claude CLI')
    expect(row!.querySelector('.settings-row-hint')?.textContent).toContain('subprocess')
  })

  it('labels a native session as the in-process runtime', async () => {
    const session = { ...mkSession(), provider: 'native' } as SessionInfo
    const { container } = renderPanel({ tab: 'general', session })
    await waitFor(() => expect(container.textContent).toContain('Live controls'))
    const row = providerRow(container)
    expect(row, 'Provider row').toBeDefined()
    expect(row!.querySelector('.settings-readonly-value')?.textContent).toBe('Native in-process')
    expect(row!.querySelector('.settings-row-hint')?.textContent).toContain('no Claude CLI subprocess')
  })
})
