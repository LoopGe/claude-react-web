// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  PluginClientHostApi,
  PluginPanelContext,
  PluginPanelMount,
} from '@claude-react-web/plugin-api'
import { en as enPluginPanels } from '../../../shared/i18n/dictionaries/en/pluginPanels.js'
import { zh as zhPluginPanels } from '../../../shared/i18n/dictionaries/zh/pluginPanels.js'
import clientModule from '../src/client.js'
import type {
  PanelStatus,
  PermissionStateView,
  ScreenStreamView,
  SessionAppView,
} from '../src/rpc-types.js'

function baseStatus(overrides: Partial<PanelStatus> = {}): PanelStatus {
  return {
    supported: true,
    problem: null,
    running: true,
    helper: {
      version: '0.1.0',
      capture: 'wgc',
      input: 'sendInput',
      interactiveDesktop: true,
      maxImageSide: 2000,
    },
    appId: 'app-1',
    appName: 'Editor',
    windowId: 'w3',
    windowTitle: 'Editor',
    snapshotId: 's1',
    captureId: 'c2',
    preview: { mimeType: 'image/jpeg', data: 'YWJj', width: 480, height: 300, capturedAt: 100 },
    stream: null,
    activity: [
      {
        tool: 'cua_click',
        argsSummary: 'target=element=e2 button=left count=1',
        durationMs: 12,
        ok: true,
        resultSummary: 'clicked',
        ts: 100,
      },
      {
        tool: 'cua_type',
        argsSummary: 'text(3 chars)',
        durationMs: 5,
        ok: false,
        resultSummary: 'NO_ACTIVE_WINDOW: none',
        ts: 101,
      },
    ],
    ...overrides,
  }
}

function basePermissionState(overrides: Partial<PermissionStateView> = {}): PermissionStateView {
  return {
    allowedApps: [],
    blockedApps: [],
    persistent: true,
    audit: [],
    ...overrides,
  }
}

function commandResult(data: unknown, level: 'info' | 'error' = 'info') {
  return {
    type: 'notification' as const,
    invocationId: 'cmd-1',
    level,
    content: { kind: 'text' as const, text: JSON.stringify(data) },
  }
}

describe('computer-use panel client', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    document.body.replaceChildren()
  })

  function setup(
    status: PanelStatus | (() => PanelStatus | Promise<PanelStatus>),
    translate?: (key: string, params?: Record<string, string | number>) => string,
    options: {
      sessionApps?: SessionAppView[] | (() => SessionAppView[])
      onRpc?: (sessionId: string, op: string, params?: unknown) => unknown
      watchPanelState?: (
        pluginId: string,
        panelId: string,
        listener: (update: { revision: number; state: unknown }) => void,
      ) => () => void
      watchPanelMedia?: (
        pluginId: string,
        panelId: string,
        listener: (frame: {
          streamId: string
          seq: number
          mimeType: string
          width: number
          height: number
          capturedAt: number
          bytes: Uint8Array
        }) => void,
      ) => () => void
    } = {},
  ) {
    let mount: PluginPanelMount | undefined
    let registeredPanelId = ''
    const calls: Array<{ sessionId: string; op: string; params?: unknown }> = []
    const host = {
      pluginId: 'computer-use.claude-react-web',
      version: '0.3.0',
      signal: new AbortController().signal,
      effect: (execute: () => (() => void) | void) => {
        const cleanup = execute()
        return () => {
          if (typeof cleanup === 'function') cleanup()
        }
      },
      rpc: (contract: { methods: Record<string, unknown> }, rpcOptions?: { sessionId?: string }) => {
        const sessionId = rpcOptions?.sessionId ?? ''
        const client: Record<string, unknown> = {}
        for (const method of Object.keys(contract.methods)) {
          client[method] = async (params?: unknown) => {
            calls.push({ sessionId, op: method, ...(params !== undefined ? { params } : {}) })
            const override = options.onRpc?.(sessionId, method, params)
            if (override !== undefined) return override
            if (method === 'sessionApps') {
              return typeof options.sessionApps === 'function'
                ? options.sessionApps()
                : options.sessionApps ?? []
            }
            if (method === 'revokeSession') return { ok: true, changed: true }
            if (method === 'deleteRule' || method === 'clearOverlay') return { ok: true, changed: true, cleared: 0 }
            if (method === 'rules') return []
            if (method === 'preview') return null
            if (method === 'streamStop') return { ok: true, stream: null }
            if (method === 'streamStart') return null
            return typeof status === 'function' ? status() : status
          }
        }
        client.events = { on: () => () => {} }
        return client
      },
      executeCommand: vi.fn(async () => commandResult({})),
      log: () => {},
      registerPanel: (panelId: string, m: PluginPanelMount) => {
        registeredPanelId = panelId
        mount = m
        return () => {}
      },
      registerSettingsPage: () => () => {},
    } as unknown as PluginClientHostApi
    clientModule.activate(host)
    if (!mount) throw new Error('panel was not registered')
    const container = document.createElement('div')
    document.body.append(container)
    const context: PluginPanelContext = {
      pluginId: 'computer-use.claude-react-web',
      panelId: 'computer-use',
      sessionId: 'sess-1',
      cwd: 'C:\\work',
      close: vi.fn(),
      services: {
        ...(translate
          ? {
              translate: (key: string, params?: Record<string, string | number>) => translate(key, params),
            }
          : {}),
        ...(options.watchPanelState ? { watchPanelState: options.watchPanelState } : {}),
        ...(options.watchPanelMedia ? { watchPanelMedia: options.watchPanelMedia } : {}),
      } as PluginPanelContext['services'],
    }
    const result = mount(container, context)
    const cleanup = typeof result === 'function' ? result : () => {}
    cleanups.push(cleanup)
    return { container, calls, cleanup, registeredPanelId }
  }

  function setupSettings(options: {
    state: PermissionStateView | (() => PermissionStateView | Promise<PermissionStateView>)
    translate?: (key: string, params?: Record<string, string | number>) => string
    onCommand?: (commandId: string, params?: unknown) => unknown
  }) {
    let mount: PluginPanelMount | undefined
    let registeredPageId = ''
    const calls: Array<{ commandId: string; params?: unknown }> = []
    const host = {
      pluginId: 'computer-use.claude-react-web',
      version: '0.3.0',
      signal: new AbortController().signal,
      effect: (execute: () => (() => void) | void) => execute() ?? (() => {}),
      executeCommand: vi.fn(async (commandId: string, context?: { params?: unknown }) => {
        calls.push({ commandId, ...(context?.params !== undefined ? { params: context.params } : {}) })
        const override = options.onCommand?.(commandId, context?.params)
        if (override !== undefined) return override
        if (commandId === 'permissions') {
          const state = typeof options.state === 'function' ? await options.state() : options.state
          return commandResult(state)
        }
        return commandResult({ ok: true, changed: true })
      }),
      log: () => {},
      registerPanel: () => () => {},
      registerSettingsPage: (pageId: string, m: PluginPanelMount) => {
        registeredPageId = pageId
        mount = m
        return () => {}
      },
    } as unknown as PluginClientHostApi
    clientModule.activate(host)
    if (!mount) throw new Error('settings page was not registered')
    const container = document.createElement('div')
    document.body.append(container)
    const context: PluginPanelContext = {
      pluginId: 'computer-use.claude-react-web',
      panelId: registeredPageId,
      sessionId: '',
      close: vi.fn(),
      services: options.translate
        ? {
            translate: (key: string, params?: Record<string, string | number>) =>
              options.translate!(key, params),
          }
        : {},
    }
    const result = mount(container, context)
    const cleanup = typeof result === 'function' ? result : () => {}
    cleanups.push(cleanup)
    return { container, calls, cleanup, registeredPageId }
  }

  it('renders helper state, active target, preview, and activity', async () => {
    const { container, calls, registeredPanelId } = setup(baseStatus())
    expect(registeredPanelId).toBe('computer-use')
    await vi.waitFor(() => expect(container.textContent).toContain('Editor'))

    expect(calls[0]).toEqual({ sessionId: 'sess-1', op: 'status' })
    const text = container.textContent ?? ''
    expect(text).toContain('Computer Use')
    expect(text).toContain('Actions drive the foreground mouse and keyboard')
    expect(text).toContain('running (wgc)')
    expect(text).toContain('v0.1.0')
    expect(text).toContain('Active window: "Editor" (w3) · snapshot s1 · capture c2')
    expect(text).toContain('cua_click · 12 ms · ok — clicked')
    expect(text).toContain('cua_type · 5 ms · failed — NO_ACTIVE_WINDOW: none')
    expect(text).toContain('Authorized apps in this session')
    expect(text).toContain('No applications are authorized in this session yet.')

    const image = container.querySelector<HTMLImageElement>('.cua-preview')
    expect(image?.getAttribute('src')).toBe('data:image/jpeg;base64,YWJj')
    expect(image?.hidden).toBe(false)
    const items = container.querySelectorAll('.cua-activity li')
    expect(items).toHaveLength(2)
    expect(items[0]?.textContent).toContain('cua_type')
    expect(items[0]?.getAttribute('title')).toBe('text(3 chars)')
    expect(items[0]?.getAttribute('data-ok')).toBe('false')
  })

  it('lists session grants and revokes one through the typed RPC contract', async () => {
    let apps: SessionAppView[] = [
      {
        id: 'a1',
        name: 'Editor',
        executablePath: 'C:\\Apps\\Editor.exe',
        always: false,
        alwaysDeny: false,
      },
      { id: 'a2', name: 'Second', always: true, alwaysDeny: false },
    ]
    const revoked: unknown[] = []
    const { container, calls } = setup(baseStatus(), undefined, {
      sessionApps: () => apps,
      onRpc: (_sessionId, op, params) => {
        if (op !== 'revokeSession') return undefined
        revoked.push(params)
        apps = apps.filter((app) => app.id !== (params as { appId?: string }).appId)
        return { ok: true, changed: true }
      },
    })
    await vi.waitFor(() => expect(container.querySelectorAll('.cua-auth-row')).toHaveLength(2))
    const rows = container.querySelectorAll('.cua-auth-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.textContent).toContain('Editor')
    expect(rows[0]?.textContent).toContain('C:\\Apps\\Editor.exe')
    expect(rows[0]?.textContent).toContain('Session')
    expect(rows[1]?.textContent).toContain('Always')

    container.querySelector<HTMLButtonElement>('.cua-auth-row .cua-auth-revoke')?.click()
    await vi.waitFor(() => expect(container.textContent).toContain('Revoked access to Editor.'))
    expect(revoked).toEqual([{ appId: 'a1' }])
    expect(calls.some((call) => call.op === 'revokeSession')).toBe(true)
    await vi.waitFor(() => expect(container.querySelectorAll('.cua-auth-row')).toHaveLength(1))
    expect(container.querySelector('.cua-auth-row')?.textContent).toContain('Second')
  })

  it('shows unsupported, stopped, locked, and empty states', async () => {
    const unsupported = setup(
      baseStatus({
        supported: false,
        problem: 'The Computer Use helper executable is missing.',
        running: false,
        helper: null,
        windowId: null,
        windowTitle: null,
        snapshotId: null,
        captureId: null,
        preview: null,
        activity: [],
      }),
    )
    await vi.waitFor(() => expect(unsupported.container.textContent).toContain('helper executable is missing'))
    expect(unsupported.container.querySelector('.cua-status')?.getAttribute('data-kind')).toBe('error')
    expect(unsupported.container.textContent).toContain('No active window yet.')
    expect(unsupported.container.textContent).toContain('No screenshot yet.')
    expect(unsupported.container.textContent).toContain('No tool calls yet.')

    const stopped = setup(
      baseStatus({
        running: false,
        helper: null,
        preview: null,
        activity: [],
      }),
    )
    await vi.waitFor(() => expect(stopped.container.textContent).toContain('not started'))
    expect(stopped.container.querySelector('.cua-preview-box')?.hasAttribute('hidden')).toBe(true)
    // `hidden` must win over the box’s author `display:flex`, or the empty
    // `<img alt>` shows a broken-image placeholder next to "No screenshot yet."
    const style = stopped.container.querySelector('style')?.textContent ?? ''
    expect(style).toContain('.cua-root [hidden] { display:none !important; }')
    expect(stopped.container.querySelector('.cua-preview')?.hasAttribute('src')).toBe(false)

    const locked = setup(
      baseStatus({
        helper: {
          version: '0.1.0',
          capture: 'wgc',
          input: 'sendInput',
          interactiveDesktop: false,
          maxImageSide: 2000,
        },
      }),
    )
    await vi.waitFor(() => expect(locked.container.textContent).toContain('Desktop was locked or not interactive at the last check.'))
    expect(locked.container.querySelector('.cua-status')?.getAttribute('data-kind')).toBe('warn')
  })

  it('uses the host translator when provided and refreshes on demand', async () => {
    const translations: Record<string, string> = {
      'cua.title': '电脑操作',
      'cua.refresh': '刷新',
      'cua.activity': '电脑操作活动',
      'cua.ok': '成功',
      'cua.failed': '失败',
    }
    const { container, calls } = setup(
      baseStatus(),
      (key, params) => {
        const translated = translations[key]
        if (!translated) return key
        if (!params) return translated
        return translated.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name: string) => {
          const value = params[name]
          return value === undefined ? match : String(value)
        })
      },
    )
    await vi.waitFor(() => expect(container.textContent).toContain('电脑操作'))
    await vi.waitFor(() => expect(container.textContent).toContain('cua_click'))
    expect(container.textContent).toContain('刷新')
    expect(container.textContent).toContain('电脑操作活动')
    expect(container.textContent).toContain('成功')

    container.querySelector<HTMLButtonElement>('.cua-refresh')?.click()
    await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(4))
  })

  it('clears polling and removes the panel on unmount', async () => {
    const { container, cleanup } = setup(baseStatus())
    await vi.waitFor(() => expect(container.textContent).toContain('Editor'))
    const clear = vi.spyOn(globalThis, 'clearInterval')
    try {
      cleanup()
      cleanups.length = 0
      expect(clear).toHaveBeenCalled()
      expect(container.querySelector('.cua-root')).toBeNull()
    } finally {
      clear.mockRestore()
    }
  })

  it('renders the permissions settings page with grants and recent decisions', async () => {
    const { container, registeredPageId } = setupSettings({
      state: basePermissionState({
        allowedApps: [{ id: 'a1', name: 'Editor', executablePath: 'C:\\Apps\\Editor.exe' }],
        blockedApps: [{ id: 'a2', name: 'Second' }],
        audit: [
          { ts: 1000, action: 'allow-session', appId: 'a1', appName: 'Editor', executablePath: 'C:\\Apps\\Editor.exe', sessionId: 's1' },
          { ts: 2000, action: 'deny-always', appId: 'a2', appName: 'Second' },
        ],
      }),
    })
    expect(registeredPageId).toBe('permissions')
    await vi.waitFor(() => expect(container.textContent).toContain('Editor'))
    const text = container.textContent ?? ''
    expect(text).toContain('Revoking an always grant does not interrupt sessions')
    expect(text).toContain('Editor')
    expect(text).toContain('C:\\Apps\\Editor.exe')
    expect(text).toContain('Always denied')
    expect(text).toContain('Ask again')
    expect(text).toContain('Second')
    expect(text).toContain('Recent decisions')
    const auditRows = container.querySelectorAll('.cua-audit-row')
    expect(auditRows).toHaveLength(2)
    expect(auditRows[0]?.textContent).toContain('Always denied · Second')
    expect(auditRows[0]?.getAttribute('title')).toBeNull()
    expect(auditRows[1]?.textContent).toContain('Allowed for session · Editor')
    expect(auditRows[1]?.getAttribute('title')).toBe('s1')
    expect(container.querySelector('.cua-settings-warning')?.hasAttribute('hidden')).toBe(true)

    // Host settings kit classes: group cards with head + rows, right-aligned toolbar.
    const sections = container.querySelectorAll('.settings-group.cua-settings-section')
    expect(sections).toHaveLength(3)
    const allowed = sections[0] as HTMLElement
    expect(allowed.querySelector('.settings-group-head h4')?.textContent).toBe('Always allowed')
    expect(allowed.querySelector('.settings-row .settings-row-title')?.textContent).toBe('Editor')
    expect(allowed.querySelector('.settings-row .settings-row-hint')?.textContent).toBe('C:\\Apps\\Editor.exe')
    expect(allowed.querySelector('.settings-row-control button')?.textContent).toBe('Revoke')
    expect(container.querySelector('.plugin-settings-toolbar .btn.btn-sm')?.textContent).toBe('Refresh')
  })

  it('revokes always-allow and clears a persistent denial from the settings page', async () => {
    let state = basePermissionState({
      allowedApps: [{ id: 'a1', name: 'Editor' }],
      blockedApps: [{ id: 'a2', name: 'Second' }],
    })
    const { container, calls } = setupSettings({
      state: () => state,
      onCommand: (commandId, params) => {
        const appId = (params as { appId?: string } | undefined)?.appId
        if (commandId === 'revoke-always') {
          state = { ...state, allowedApps: state.allowedApps.filter((app) => app.id !== appId) }
          return commandResult({ ok: true, changed: true })
        }
        if (commandId === 'clear-denied') {
          state = { ...state, blockedApps: state.blockedApps.filter((app) => app.id !== appId) }
          return commandResult({ ok: true, changed: true })
        }
        return undefined
      },
    })
    await vi.waitFor(() => expect(container.textContent).toContain('Editor'))
    const sections = container.querySelectorAll('.cua-settings-section')
    sections[0]?.querySelector<HTMLButtonElement>('button')?.click()
    await vi.waitFor(() => expect(container.textContent).toContain('Revoked always-allow for Editor.'))
    expect(calls).toContainEqual({ commandId: 'revoke-always', params: { appId: 'a1' } })
    await vi.waitFor(() => expect(container.textContent).toContain('No applications are always allowed.'))

    sections[1]?.querySelector<HTMLButtonElement>('button')?.click()
    await vi.waitFor(() => expect(container.textContent).toContain('Cleared the persistent denial for Second.'))
    expect(calls).toContainEqual({ commandId: 'clear-denied', params: { appId: 'a2' } })
    await vi.waitFor(() => expect(container.textContent).toContain('No applications are always denied.'))
  })

  it('shows the degraded-storage warning and command errors on the settings page', async () => {
    const { container } = setupSettings({
      state: basePermissionState({ persistent: false }),
    })
    await vi.waitFor(() =>
      expect(container.querySelector('.cua-settings-warning')?.hasAttribute('hidden')).toBe(false),
    )
    expect(container.textContent).toContain('Permission storage is unavailable')
    expect(container.textContent).toContain('No applications are always allowed.')
    expect(container.textContent).toContain('No applications are always denied.')
    expect(container.textContent).toContain('No decisions recorded yet.')

    const failed = setupSettings({
      state: basePermissionState(),
      onCommand: (commandId) => {
        if (commandId === 'permissions') {
          return commandResult({ error: 'store offline' }, 'error')
        }
        return undefined
      },
    })
    await vi.waitFor(() => expect(failed.container.textContent).toContain('Could not load permissions: store offline'))
    expect(failed.container.querySelector('.cua-status')?.getAttribute('data-kind')).toBe('error')
  })

  it('keeps settings empty states hidden until the first load resolves', async () => {
    let resolveLoad!: (state: PermissionStateView) => void
    const pending = new Promise<PermissionStateView>((resolve) => {
      resolveLoad = resolve
    })
    let first = true
    const loaded = basePermissionState({ allowedApps: [{ id: 'a1', name: 'Editor' }] })
    const { container } = setupSettings({
      state: () => {
        if (first) {
          first = false
          return pending
        }
        return loaded
      },
    })
    const empties = () => Array.from(container.querySelectorAll<HTMLElement>('.cua-empty'))
    expect(empties()).toHaveLength(0)

    resolveLoad(loaded)
    await vi.waitFor(() => expect(container.textContent).toContain('Editor'))
    expect(empties().map((node) => node.textContent)).toEqual([
      'No applications are always denied.',
      'No decisions recorded yet.',
    ])
  })

  it('clears a settings load error after a successful retry and keeps it when a post-action refresh fails', async () => {
    let mode: 'error' | 'ready' = 'error'
    const { container } = setupSettings({
      state: basePermissionState({ allowedApps: [{ id: 'a1', name: 'Editor' }] }),
      onCommand: (commandId) => {
        if (commandId === 'permissions' && mode === 'error') {
          return commandResult({ error: 'store offline' }, 'error')
        }
        return undefined
      },
    })
    await vi.waitFor(() => expect(container.textContent).toContain('Could not load permissions: store offline'))
    expect(container.querySelectorAll('.cua-settings .cua-empty')).toHaveLength(0)
    mode = 'ready'
    container.querySelector<HTMLButtonElement>('.cua-settings .cua-refresh')?.click()
    await vi.waitFor(() => expect(container.textContent).toContain('Editor'))
    const status = container.querySelector('.cua-settings .cua-status')
    expect(status?.textContent).toBe('')
    expect(status?.hasAttribute('data-kind')).toBe(false)

    let failRefresh = false
    const action = setupSettings({
      state: basePermissionState({ allowedApps: [{ id: 'a2', name: 'Second' }] }),
      onCommand: (commandId) => {
        if (commandId === 'revoke-always') {
          failRefresh = true
          return commandResult({ ok: true, changed: true })
        }
        if (commandId === 'permissions' && failRefresh) {
          return commandResult({ error: 'refresh failed' }, 'error')
        }
        return undefined
      },
    })
    await vi.waitFor(() => expect(action.container.textContent).toContain('Second'))
    action.container.querySelector<HTMLButtonElement>('.cua-settings-section button')?.click()
    await vi.waitFor(() => expect(action.container.textContent).toContain('Could not load permissions: refresh failed'))
    expect(action.container.textContent).not.toContain('Revoked always-allow for Second.')
  })

  it('uses host translation on the settings page', async () => {
    const translations: Record<string, string> = {
      'cua.refresh': '刷新',
      'cua.settings.alwaysAllowed': '始终允许',
      'cua.settings.alwaysDenied': '始终拒绝',
      'cua.settings.recent': '最近决定',
    }
    const { container } = setupSettings({
      state: basePermissionState(),
      translate: (key) => translations[key] ?? key,
    })
    await vi.waitFor(() => expect(container.textContent).toContain('始终允许'))
    expect(container.textContent).toContain('刷新')
    expect(container.textContent).toContain('始终拒绝')
    expect(container.textContent).toContain('最近决定')
  })
  it('renders capability diagnostics and preview rules, and stops a rule', async () => {
    const rpcCalls: Array<{ op: string; params?: unknown }> = []
    const { container } = setup(
      baseStatus({
        diagnostics: [
          { id: 'helper', state: 'ready', detail: 'helper v0.3.0', lastCheckedAt: 1 },
          { id: 'capture', state: 'degraded', reason: 'PRINTWINDOW_FALLBACK', lastError: { code: 'SCREENSHOT_FAILED', message: 'nope', at: 2 }, lastCheckedAt: 2 },
        ],
        rules: [
          {
            id: 'r1',
            selector: { where: [{ field: 'windowId', op: 'eq', value: 'w3' }], limit: 1 },
            intervalMs: 1000,
            createdAt: 1,
            expiresAt: 61_000,
            state: 'active',
          },
        ],
      }),
      undefined,
      {
        onRpc: (_sessionId, op, params) => {
          if (op === 'deleteRule') {
            rpcCalls.push({ op, params })
            return { ok: true, changed: true }
          }
          return undefined
        },
      },
    )
    await vi.waitFor(() => expect(container.textContent).toContain('SCREENSHOT_FAILED: nope'))
    const text = container.textContent ?? ''
    expect(text).toContain('Capture')
    expect(text).toContain('degraded')
    expect(text).toContain('SCREENSHOT_FAILED: nope')
    expect(text).toContain('r1 · active')
    expect(text).toContain('windowId eq w3')
    container.querySelector<HTMLButtonElement>('.cua-rules .cua-row button')?.click()
    await vi.waitFor(() => expect(rpcCalls).toEqual([{ op: 'deleteRule', params: { ruleId: 'r1' } }]))
  })

  it('renders the overlay diagnostic and clears active annotations', async () => {
    const rpcCalls: Array<{ op: string; params?: unknown }> = []
    let overlay = { supported: true, active: true, count: 2 }
    const { container } = setup(
      () => baseStatus({
        diagnostics: [{ id: 'overlay', state: 'ready', detail: 'Annotations + agent feedback', lastCheckedAt: 1 }],
        overlay,
      }),
      undefined,
      {
        onRpc: (_sessionId, op, params) => {
          rpcCalls.push({ op, params })
          if (op === 'clearOverlay') {
            overlay = { supported: true, active: false, count: 0 }
            return { ok: true, cleared: 2 }
          }
          return undefined
        },
      },
    )
    await vi.waitFor(() => expect(container.textContent).toContain('Annotations + agent feedback'))
    expect(container.textContent).toContain('Overlay')
    const clearButton = container.querySelector<HTMLButtonElement>('.cua-clear-overlay')
    expect(clearButton).not.toBeNull()
    await vi.waitFor(() => expect(clearButton?.hidden).toBe(false))
    clearButton?.click()
    await vi.waitFor(() => expect(rpcCalls.some((call) => call.op === 'clearOverlay')).toBe(true))
    await vi.waitFor(() => expect(clearButton?.hidden).toBe(true))
  })

  it('applies pushed panel state and fetches preview bytes by captureId', async () => {
    let listener: ((update: { revision: number; state: unknown }) => void) | undefined
    const { container } = setup(
      baseStatus({ preview: null, captureId: null }),
      undefined,
      {
        watchPanelState: (_pluginId, _panelId, cb) => {
          listener = cb
          return () => {}
        },
        onRpc: (_sessionId, op, params) => {
          if (op === 'preview') {
            expect(params).toEqual({ captureId: 'c9' })
            return { mimeType: 'image/jpeg', data: 'c3RyZWFt', width: 320, height: 200, capturedAt: 5 }
          }
          return undefined
        },
      },
    )
    await vi.waitFor(() => expect(container.textContent).toContain('No screenshot yet.'))
    expect(listener).toBeTypeOf('function')
    const streamStatus = baseStatus({
      captureId: 'c9',
      activity: [],
      preview: null,
    }) as unknown as Record<string, unknown>
    delete streamStatus.preview
    streamStatus.previewRef = { captureId: 'c9', mimeType: 'image/jpeg', width: 320, height: 200, capturedAt: 5 }
    listener!({
      revision: 1,
      state: {
        status: streamStatus,
        sessionApps: [{ id: 'app-1', name: 'Editor', always: false, alwaysDeny: false }],
      },
    })
    await vi.waitFor(() => expect(container.querySelector<HTMLImageElement>('.cua-preview')?.getAttribute('src')).toBe('data:image/jpeg;base64,c3RyZWFt'))
    expect(container.querySelector('.cua-preview-box')?.hasAttribute('hidden')).toBe(false)
    listener!({
      revision: 3,
      state: {
        status: { ...streamStatus, captureId: null, previewRef: null },
        sessionApps: [],
      },
    })
    await vi.waitFor(() => expect(container.querySelector('.cua-preview-box')?.hasAttribute('hidden')).toBe(true))
  })

  it('starts a preview rule for the active window from the panel', async () => {
    const calls: Array<{ op: string; params?: unknown }> = []
    const { container } = setup(baseStatus(), undefined, {
      onRpc: (_sessionId, op, params) => {
        calls.push({ op, params })
        if (op === 'setRule') {
          return {
            id: 'r2',
            selector: { where: [{ field: 'windowId', op: 'eq', value: 'w3' }] },
            intervalMs: 1000,
            createdAt: 1,
            expiresAt: 60_001,
            state: 'active',
          }
        }
        return undefined
      },
    })
    await vi.waitFor(() => expect(container.textContent).toContain('Editor'))
    const button = container.querySelector<HTMLButtonElement>('.cua-rule-add')
    expect(button?.disabled).toBe(false)
    button?.click()
    await vi.waitFor(() => expect(calls.some((call) => call.op === 'setRule')).toBe(true))
    expect(calls.find((call) => call.op === 'setRule')?.params).toEqual({
      selector: { where: [{ field: 'windowId', op: 'eq', value: 'w3' }], limit: 1 },
      intervalMs: 1000,
      ttlMs: 60_000,
    })
  })

  it('renders display and text-input info when present', async () => {
    const { container } = setup(
      baseStatus({
        display: { monitors: 2, primaryDpi: 96, mixedDpi: true, monitorScales: [1, 1.5] },
        windowDisplay: {
          dpi: 144,
          monitor: {
            id: 'MON-A',
            deviceName: 'DELL U2720Q',
            bounds: { x: 0, y: 0, width: 3840, height: 2160 },
            dpi: 144,
            scale: 1.5,
            primary: false,
          },
        },
        ime: { inputMode: 'unicode', keyboardLayout: '00000409', imeOpen: true, imeLikely: true },
      }),
    )
    await vi.waitFor(() => expect(container.textContent).toContain('DELL U2720Q'))
    const info = container.querySelector<HTMLElement>('.cua-device-info')
    expect(info?.hidden).toBe(false)
    const displayLine = container.querySelector('.cua-display-line')?.textContent ?? ''
    expect(displayLine).toBe('Display: monitor DELL U2720Q (MON-A) · scale 150% · 144 DPI · 2 monitors · mixed DPI')
    const imeLine = container.querySelector('.cua-ime-line')?.textContent ?? ''
    expect(imeLine).toBe('Text input: input mode unicode · IME open · keyboard 00000409')
  })

  it('renders display-only summaries and IME fallback states', async () => {
    const displayOnly = setup(
      baseStatus({
        windowDisplay: null,
        display: { monitors: 1, primaryDpi: 120, mixedDpi: false, monitorScales: [1.25] },
        ime: { inputMode: 'unicode', keyboardLayout: null, imeOpen: false, imeLikely: false },
      }),
    )
    await vi.waitFor(() => expect(displayOnly.container.textContent).toContain('Display:'))
    expect(displayOnly.container.querySelector('.cua-display-line')?.textContent).toBe(
      'Display: 1 monitor · scales 125% · primary 120 DPI',
    )
    expect(displayOnly.container.querySelector('.cua-ime-line')?.textContent).toBe(
      'Text input: input mode unicode · IME closed',
    )

    const unknownIme = setup(
      baseStatus({
        ime: { inputMode: 'unicode', keyboardLayout: null, imeOpen: null, imeLikely: false },
        windowDisplay: {
          dpi: 96,
          monitor: {
            id: 'MON-C',
            deviceName: 'MON-C',
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
            dpi: 96,
            scale: 1,
            primary: true,
          },
        },
      }),
    )
    await vi.waitFor(() => expect(unknownIme.container.textContent).toContain('MON-C'))
    expect(unknownIme.container.querySelector('.cua-display-line')?.textContent).toBe(
      'Display: monitor MON-C · scale 100% · primary · 96 DPI',
    )
    expect(unknownIme.container.querySelector('.cua-ime-line')?.textContent).toBe(
      'Text input: input mode unicode · IME state unknown',
    )
  })

  it('renders no display or IME block when the status omits them', async () => {
    const { container } = setup(baseStatus())
    await vi.waitFor(() => expect(container.textContent).toContain('Active window'))
    expect(container.querySelector('.cua-device-info')?.hasAttribute('hidden')).toBe(true)
    expect(container.querySelector('.cua-display-line')?.textContent).toBe('')
    expect(container.querySelector('.cua-ime-line')?.textContent).toBe('')
    const text = container.textContent ?? ''
    expect(text).not.toContain('Display:')
    expect(text).not.toContain('Text input:')
  })

  it('translates display and text-input labels through the host translator', async () => {
    const translations: Record<string, string> = {
      'cua.display.label': '显示',
      'cua.display.monitorWithId': '显示器 {name}（{id}）',
      'cua.display.scale': '缩放 {scale}%',
      'cua.display.dpi': '{dpi} DPI',
      'cua.display.mixed': '混合 DPI',
      'cua.ime.label': '文本输入',
      'cua.ime.inputMode': '输入模式 {mode}',
      'cua.ime.open': '输入法已开启',
    }
    const { container } = setup(
      baseStatus({
        display: { monitors: 2, primaryDpi: 96, mixedDpi: true, monitorScales: [1, 1.5] },
        windowDisplay: {
          dpi: 144,
          monitor: {
            id: 'MON-A',
            deviceName: 'DELL',
            bounds: { x: 0, y: 0, width: 10, height: 10 },
            dpi: 144,
            scale: 1.5,
            primary: false,
          },
        },
        ime: { inputMode: 'unicode', keyboardLayout: null, imeOpen: true, imeLikely: false },
      }),
      (key, params) => {
        const translated = translations[key]
        if (!translated) return key
        if (!params) return translated
        return translated.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name: string) => {
          const value = params[name]
          return value === undefined ? match : String(value)
        })
      },
    )
    await vi.waitFor(() => expect(container.textContent).toContain('显示器 DELL（MON-A）'))
    expect(container.querySelector('.cua-display-line')?.textContent).toContain(
      '显示: 显示器 DELL（MON-A） · 缩放 150% · 144 DPI',
    )
    expect(container.querySelector('.cua-ime-line')?.textContent).toContain('文本输入: 输入模式 unicode · 输入法已开启')
  })

  const streamCapability = {
    supported: true,
    maxFps: 8,
    maxSide: 480,
    maxFrameBytes: 131072,
    formats: ['image/jpeg'],
    targets: ['desktop', 'monitor'],
  }
  const monitorA = {
    id: 'MON-A',
    deviceName: 'DELL U2720Q',
    bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    dpi: 144,
    scale: 1.5,
    primary: true,
  }
  const monitorB = {
    id: 'MON-B',
    deviceName: 'LG ULTRAWIDE',
    bounds: { x: 2560, y: 0, width: 1920, height: 1080 },
    dpi: 96,
    scale: 1,
    primary: false,
  }

  function streamView(overrides: Partial<ScreenStreamView> = {}): ScreenStreamView {
    return {
      active: true,
      state: 'active',
      target: 'desktop',
      monitorId: null,
      fps: 4,
      width: 480,
      height: 270,
      seq: 0,
      startedAt: 1_000,
      expiresAt: 1_000 + 30 * 60_000,
      lastError: null,
      ...overrides,
    }
  }

  function streamStatus(options: {
    stream?: ScreenStreamView | null
    displays?: boolean
    streamsSupported?: boolean
  } = {}): PanelStatus {
    return baseStatus({
      helper: {
        version: '0.5.0',
        capture: 'wgc',
        input: 'sendInput',
        interactiveDesktop: true,
        maxImageSide: 2000,
        ...(options.streamsSupported === false ? {} : { stream: streamCapability }),
      },
      display: {
        monitors: 2,
        primaryDpi: 96,
        mixedDpi: true,
        monitorScales: [1, 1.5],
        ...(options.displays === false ? {} : { displays: [monitorA, monitorB] }),
      },
      stream: options.stream ?? null,
    })
  }

  function installObjectUrlStubs() {
    let counter = 0
    const createObjectURL = vi.fn((_blob: Blob) => `blob:cua-${++counter}`)
    const revokeObjectURL = vi.fn()
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL })
    return {
      createObjectURL,
      revokeObjectURL,
      restore: () => {
        if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate)
        else delete (URL as unknown as Record<string, unknown>).createObjectURL
        if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke)
        else delete (URL as unknown as Record<string, unknown>).revokeObjectURL
      },
    }
  }

  it('hides the Screen stream section without panel media or helper support', async () => {
    const oldHost = setup(streamStatus())
    await vi.waitFor(() => expect(oldHost.container.textContent).toContain('Editor'))
    expect(oldHost.container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(true)

    const oldHelper = setup(streamStatus({ streamsSupported: false }), undefined, {
      watchPanelMedia: () => () => {},
    })
    await vi.waitFor(() => expect(oldHelper.container.textContent).toContain('Editor'))
    expect(oldHelper.container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(true)

    const supported = setup(streamStatus(), undefined, { watchPanelMedia: () => () => {} })
    await vi.waitFor(() => expect(supported.container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
    expect(supported.container.querySelector('.cua-stream .cua-section-title')?.textContent).toBe('Screen stream')
  })

  it('shows stream controls, confirms every start, and starts with the selected target and fps', async () => {
    const rpcCalls: Array<{ op: string; params?: unknown }> = []
    let status = streamStatus()
    const { container } = setup(
      () => status,
      undefined,
      {
        watchPanelMedia: () => () => {},
        onRpc: (_sessionId, op, params) => {
          rpcCalls.push({ op, params })
          if (op === 'streamStart') {
            const input = params as { target: 'desktop' | 'monitor'; monitorId?: string; fps: number }
            status = streamStatus({
              stream: streamView({
                target: input.target,
                monitorId: input.monitorId ?? null,
                fps: input.fps,
              }),
            })
            return status.stream
          }
          if (op === 'streamStop') {
            status = streamStatus({ stream: streamView({ active: false, state: 'stopped', reason: 'user' }) })
            return { ok: true, stream: status.stream }
          }
          return undefined
        },
      },
    )
    await vi.waitFor(() => expect(container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
    const target = container.querySelector<HTMLSelectElement>('.cua-stream-target')
    expect(target).not.toBeNull()
    expect(Array.from(target!.options).map((option) => option.value)).toEqual(['desktop', 'monitor:MON-A', 'monitor:MON-B'])
    expect(Array.from(target!.options).map((option) => option.textContent)).toEqual([
      'All monitors',
      'DELL U2720Q · 150%',
      'LG ULTRAWIDE · 100%',
    ])
    const fps = container.querySelector<HTMLSelectElement>('.cua-stream-fps')
    expect(Array.from(fps!.options).map((option) => option.value)).toEqual(['2', '4', '8'])
    expect(fps!.value).toBe('4')

    target!.value = 'monitor:MON-B'
    fps!.value = '8'
    container.querySelector<HTMLButtonElement>('.cua-stream-start')?.click()
    const confirm = container.querySelector<HTMLElement>('.cua-stream-confirm')
    expect(confirm?.hidden).toBe(false)
    expect(confirm?.textContent).toContain('captures the whole desktop or the selected monitor')
    expect(confirm?.textContent).toContain('only to this panel')
    expect(rpcCalls.filter((call) => call.op === 'streamStart')).toHaveLength(0)

    container.querySelector<HTMLButtonElement>('.cua-stream-confirm-start')?.click()
    await vi.waitFor(() => expect(rpcCalls.some((call) => call.op === 'streamStart')).toBe(true))
    expect(rpcCalls.find((call) => call.op === 'streamStart')?.params).toEqual({
      target: 'monitor',
      monitorId: 'MON-B',
      fps: 8,
    })
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('.cua-stream-stop')?.hidden).toBe(false))
    expect(confirm?.hidden).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('.cua-stream-start')?.hidden).toBe(true)
    expect(container.querySelector('.cua-stream-status')?.textContent).toBe('Streaming')

    // Every Start asks for confirmation again (screen capture stays explicit).
    container.querySelector<HTMLButtonElement>('.cua-stream-stop')?.click()
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('.cua-stream-start')?.hidden).toBe(false))
    const startsBefore = rpcCalls.filter((call) => call.op === 'streamStart').length
    container.querySelector<HTMLButtonElement>('.cua-stream-start')?.click()
    expect(confirm?.hidden).toBe(false)
    expect(rpcCalls.filter((call) => call.op === 'streamStart')).toHaveLength(startsBefore)
    container.querySelector<HTMLButtonElement>('.cua-stream-confirm-start')?.click()
    await vi.waitFor(() => expect(rpcCalls.filter((call) => call.op === 'streamStart').length).toBe(startsBefore + 1))
    expect(confirm?.hidden).toBe(true)
  })

  it('renders incoming panel media frames as Blob URLs with a live caption', async () => {
    const stubs = installObjectUrlStubs()
    let listener: ((frame: {
      streamId: string
      seq: number
      mimeType: string
      width: number
      height: number
      capturedAt: number
      bytes: Uint8Array
    }) => void) | undefined
    try {
      const { container } = setup(streamStatus({ stream: streamView({ fps: 4 }) }), undefined, {
        watchPanelMedia: (_pluginId, _panelId, cb) => {
          listener = cb
          return () => {}
        },
      })
      await vi.waitFor(() => expect(listener).toBeTypeOf('function'))
      await vi.waitFor(() => expect(container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
      expect(container.querySelector('.cua-stream-status')?.textContent).toBe('Streaming')

      listener!({
        streamId: 's1',
        seq: 3,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 123,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      const image = container.querySelector<HTMLImageElement>('.cua-stream-image')
      expect(stubs.createObjectURL).toHaveBeenCalledTimes(1)
      expect(stubs.createObjectURL.mock.calls[0]?.[0]).toBeInstanceOf(Blob)
      expect((stubs.createObjectURL.mock.calls[0]?.[0] as Blob).type).toBe('image/jpeg')
      expect(image?.getAttribute('src')).toBe('blob:cua-1')
      expect(container.querySelector('.cua-stream-caption')?.textContent).toBe('Live · 4 fps · 480×270 · seq 3')
      expect(container.querySelector<HTMLElement>('.cua-stream-view')?.hidden).toBe(false)

      listener!({
        streamId: 's1',
        seq: 4,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 140,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(image?.getAttribute('src')).toBe('blob:cua-2')
      expect(container.querySelector('.cua-stream-caption')?.textContent).toBe('Live · 4 fps · 480×270 · seq 4')
      image?.dispatchEvent(new Event('load'))
      expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:cua-1')
    } finally {
      stubs.restore()
    }
  })

  it('accepts a frame that arrives before the streamStart RPC response', async () => {
    const stubs = installObjectUrlStubs()
    let listener: ((frame: {
      streamId: string
      seq: number
      mimeType: string
      width: number
      height: number
      capturedAt: number
      bytes: Uint8Array
    }) => void) | undefined
    let resolveStart: ((value: ScreenStreamView) => void) | undefined
    let started = false
    try {
      const { container } = setup(
        () => streamStatus({ stream: started ? streamView({ seq: 1 }) : null }),
        undefined,
        {
        onRpc: (_sessionId, op) => {
          if (op === 'streamStart') {
            return new Promise<ScreenStreamView>((resolve) => {
              resolveStart = resolve
            })
          }
          return undefined
        },
          watchPanelMedia: (_pluginId, _panelId, cb) => {
            listener = cb
            return () => {}
          },
        },
      )
      await vi.waitFor(() => expect(listener).toBeTypeOf('function'))
      await vi.waitFor(() => expect(container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
      container.querySelector<HTMLButtonElement>('.cua-stream-start')?.click()
      container.querySelector<HTMLButtonElement>('.cua-stream-confirm-start')?.click()
      await vi.waitFor(() => expect(resolveStart).toBeTypeOf('function'))

      // The service pulls the first frame immediately; it can reach the panel
      // before the streamStart RPC response resolves.
      listener!({
        streamId: 's1',
        seq: 1,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 100,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(container.querySelector<HTMLImageElement>('.cua-stream-image')?.getAttribute('src')).toBe('blob:cua-1')
      expect(container.querySelector('.cua-stream-caption')?.textContent).toBe('Live · 4 fps · 480×270 · seq 1')

      started = true
      resolveStart!(streamView({ seq: 1 }))
      await vi.waitFor(() => expect(container.querySelector('.cua-stream-status')?.textContent).toBe('Streaming'))
      expect(container.querySelector<HTMLImageElement>('.cua-stream-image')?.getAttribute('src')).toBe('blob:cua-1')
    } finally {
      stubs.restore()
    }
  })

  it('stops a stream when the panel hides or unmounts while streamStart is in flight', async () => {
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
    let hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    const stubs = installObjectUrlStubs()
    try {
      // Hidden while the start RPC is pending: the resolved stream is stopped.
      let resolveHidden: ((value: ScreenStreamView) => void) | undefined
      const hiddenOps: string[] = []
      const hiddenSetup = setup(streamStatus(), undefined, {
        onRpc: (_sessionId, op) => {
          hiddenOps.push(op)
          if (op === 'streamStart') {
            return new Promise<ScreenStreamView>((resolve) => {
              resolveHidden = resolve
            })
          }
          if (op === 'streamStop') return { ok: true, stream: null }
          return undefined
        },
        watchPanelMedia: () => () => {},
      })
      await vi.waitFor(() => expect(hiddenSetup.container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
      hiddenSetup.container.querySelector<HTMLButtonElement>('.cua-stream-start')?.click()
      hiddenSetup.container.querySelector<HTMLButtonElement>('.cua-stream-confirm-start')?.click()
      await vi.waitFor(() => expect(resolveHidden).toBeTypeOf('function'))
      hidden = true
      document.dispatchEvent(new Event('visibilitychange'))
      resolveHidden!(streamView())
      await vi.waitFor(() => expect(hiddenOps).toContain('streamStop'))
      hidden = false
      document.dispatchEvent(new Event('visibilitychange'))
      hiddenSetup.cleanup()

      // Unmounted while the start RPC is pending: the resolved stream is stopped.
      let resolveUnmount: ((value: ScreenStreamView) => void) | undefined
      const unmountOps: string[] = []
      const unmountSetup = setup(streamStatus(), undefined, {
        onRpc: (_sessionId, op) => {
          unmountOps.push(op)
          if (op === 'streamStart') {
            return new Promise<ScreenStreamView>((resolve) => {
              resolveUnmount = resolve
            })
          }
          if (op === 'streamStop') return { ok: true, stream: null }
          return undefined
        },
        watchPanelMedia: () => () => {},
      })
      await vi.waitFor(() => expect(unmountSetup.container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
      unmountSetup.container.querySelector<HTMLButtonElement>('.cua-stream-start')?.click()
      unmountSetup.container.querySelector<HTMLButtonElement>('.cua-stream-confirm-start')?.click()
      await vi.waitFor(() => expect(resolveUnmount).toBeTypeOf('function'))
      unmountSetup.cleanup()
      cleanups.length = 0
      resolveUnmount!(streamView())
      await vi.waitFor(() => expect(unmountOps).toContain('streamStop'))
    } finally {
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor)
      else delete (document as unknown as Record<string, unknown>).hidden
      stubs.restore()
    }
  })

  it('stops the stream through RPC, clears the image, and shows the stopped reason', async () => {
    const stubs = installObjectUrlStubs()
    let listener: ((frame: {
      streamId: string
      seq: number
      mimeType: string
      width: number
      height: number
      capturedAt: number
      bytes: Uint8Array
    }) => void) | undefined
    let status = streamStatus({ stream: streamView() })
    const ops: string[] = []
    try {
      const { container } = setup(
        () => status,
        undefined,
        {
          watchPanelMedia: (_pluginId, _panelId, cb) => {
            listener = cb
            return () => {}
          },
          onRpc: (_sessionId, op) => {
            ops.push(op)
            if (op === 'streamStop') {
              status = streamStatus({ stream: streamView({ active: false, state: 'stopped', reason: 'user' }) })
              return { ok: true, stream: status.stream }
            }
            return undefined
          },
        },
      )
      await vi.waitFor(() => expect(listener).toBeTypeOf('function'))
      await vi.waitFor(() => expect(container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
      listener!({
        streamId: 's1',
        seq: 1,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 5,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(container.querySelector<HTMLImageElement>('.cua-stream-image')?.getAttribute('src')).toBe('blob:cua-1')

      container.querySelector<HTMLButtonElement>('.cua-stream-stop')?.click()
      await vi.waitFor(() => expect(ops).toContain('streamStop'))
      await vi.waitFor(() => expect(container.querySelector('.cua-stream-status')?.textContent).toContain('Stopped by you.'))
      expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:cua-1')
      expect(container.querySelector('.cua-stream-image')?.hasAttribute('src')).toBe(false)
      expect(container.querySelector<HTMLElement>('.cua-stream-view')?.hidden).toBe(true)
      expect(container.querySelector<HTMLButtonElement>('.cua-stream-start')?.hidden).toBe(false)

      // Frames arriving after the stop are ignored.
      listener!({
        streamId: 's1',
        seq: 2,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 6,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(stubs.createObjectURL).toHaveBeenCalledTimes(1)
    } finally {
      stubs.restore()
    }
  })

  it('stops on visibility hidden and unmount, unsubscribing media and revoking URLs', async () => {
    const stubs = installObjectUrlStubs()
    const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
    let hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    let listener: ((frame: {
      streamId: string
      seq: number
      mimeType: string
      width: number
      height: number
      capturedAt: number
      bytes: Uint8Array
    }) => void) | undefined
    const unsubscribe = vi.fn()
    let status = streamStatus({ stream: streamView() })
    const ops: string[] = []
    try {
      const { container, cleanup } = setup(
        () => status,
        undefined,
        {
          watchPanelMedia: (_pluginId, _panelId, cb) => {
            listener = cb
            return unsubscribe
          },
          onRpc: (_sessionId, op) => {
            ops.push(op)
            if (op === 'streamStop') {
              status = streamStatus({ stream: streamView({ active: false, state: 'stopped', reason: 'user' }) })
              return { ok: true, stream: status.stream }
            }
            return undefined
          },
        },
      )
      await vi.waitFor(() => expect(listener).toBeTypeOf('function'))
      await vi.waitFor(() => expect(container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
      listener!({
        streamId: 's1',
        seq: 1,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 5,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(container.querySelector<HTMLImageElement>('.cua-stream-image')?.getAttribute('src')).toBe('blob:cua-1')

      hidden = true
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.waitFor(() => expect(ops).toContain('streamStop'))
      await vi.waitFor(() => expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:cua-1'))
      expect(container.querySelector('.cua-stream-image')?.hasAttribute('src')).toBe(false)
      // Hiding also releases the media subscription so a hidden tab never
      // counts as a viewer keeping a stream alive.
      expect(unsubscribe).toHaveBeenCalledTimes(1)

      hidden = false
      document.dispatchEvent(new Event('visibilitychange'))
      // Bring the stream back, then unmount while active: fire-and-forget
      // streamStop, unsubscribe, and revoke the live URL.
      status = streamStatus({ stream: streamView() })
      container.querySelector<HTMLButtonElement>('.cua-refresh')?.click()
      await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('.cua-stream-stop')?.hidden).toBe(false))
      listener!({
        streamId: 's1',
        seq: 2,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 6,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(container.querySelector<HTMLImageElement>('.cua-stream-image')?.getAttribute('src')).toBe('blob:cua-2')

      const stopCountBefore = ops.filter((op) => op === 'streamStop').length
      cleanup()
      cleanups.length = 0
      expect(ops.filter((op) => op === 'streamStop').length).toBe(stopCountBefore + 1)
      expect(unsubscribe).toHaveBeenCalledTimes(2)
      expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:cua-2')

      const urlCalls = stubs.createObjectURL.mock.calls.length
      listener!({
        streamId: 's1',
        seq: 3,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 7,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(stubs.createObjectURL.mock.calls.length).toBe(urlCalls)

      hidden = true
      const stopCountAfterUnmount = ops.filter((op) => op === 'streamStop').length
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(ops.filter((op) => op === 'streamStop').length).toBe(stopCountAfterUnmount)
    } finally {
      if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor)
      else delete (document as unknown as Record<string, unknown>).hidden
      stubs.restore()
    }
  })

  it('stops the stream when a hidden keep-alive panel slot stops intersecting the viewport', async () => {
    const stubs = installObjectUrlStubs()
    const originalObserver = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver')
    const instances: Array<{
      callback: IntersectionObserverCallback
      targets: Element[]
      disconnected: boolean
    }> = []
    class FakeIntersectionObserver {
      readonly callback: IntersectionObserverCallback
      readonly targets: Element[] = []
      disconnected = false
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback
        instances.push(this)
      }
      observe(target: Element): void {
        this.targets.push(target)
      }
      unobserve(): void {}
      disconnect(): void {
        this.disconnected = true
      }
      takeRecords(): IntersectionObserverEntry[] {
        return []
      }
    }
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: FakeIntersectionObserver,
    })
    let listener: ((frame: {
      streamId: string
      seq: number
      mimeType: string
      width: number
      height: number
      capturedAt: number
      bytes: Uint8Array
    }) => void) | undefined
    let mediaSubscribes = 0
    const unsubscribe = vi.fn()
    let status = streamStatus({ stream: streamView() })
    const ops: string[] = []
    try {
      const { container, cleanup } = setup(
        () => status,
        undefined,
        {
          watchPanelMedia: (_pluginId, _panelId, cb) => {
            mediaSubscribes += 1
            listener = cb
            return unsubscribe
          },
          onRpc: (_sessionId, op) => {
            ops.push(op)
            if (op === 'streamStop') {
              status = streamStatus({ stream: streamView({ active: false, state: 'stopped', reason: 'user' }) })
              return { ok: true, stream: status.stream }
            }
            return undefined
          },
        },
      )
      await vi.waitFor(() => expect(listener).toBeTypeOf('function'))
      await vi.waitFor(() => expect(container.querySelector<HTMLElement>('.cua-stream')?.hidden).toBe(false))
      const observer = instances[instances.length - 1]
      expect(observer).toBeDefined()
      expect(observer.targets).toContain(container.querySelector('.cua-root'))
      expect(ops).not.toContain('streamStop')

      listener!({
        streamId: 's1',
        seq: 1,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 5,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(container.querySelector<HTMLImageElement>('.cua-stream-image')?.getAttribute('src')).toBe('blob:cua-1')

      // Switching to another side-panel tab hides the keep-alive slot with
      // `hidden` (display:none): document.hidden stays false, only the root's
      // intersection changes. The owned stream must stop and media detach.
      observer.callback(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        observer as unknown as IntersectionObserver,
      )
      await vi.waitFor(() => expect(ops).toContain('streamStop'))
      expect(unsubscribe).toHaveBeenCalledTimes(1)
      expect(container.querySelector('.cua-stream-image')?.hasAttribute('src')).toBe(false)
      expect(container.querySelector<HTMLButtonElement>('.cua-stream-start')?.hidden).toBe(false)

      // The slot is hidden (document.hidden stays false). A stream still
      // reported active must not render frames, and a page-level visibility
      // event must neither re-subscribe media nor leave the stream running.
      status = streamStatus({ stream: streamView() })
      container.querySelector<HTMLButtonElement>('.cua-refresh')?.click()
      await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('.cua-stream-stop')?.hidden).toBe(false))
      const urlsBefore = stubs.createObjectURL.mock.calls.length
      listener!({
        streamId: 's1',
        seq: 2,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 6,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(stubs.createObjectURL.mock.calls.length).toBe(urlsBefore)
      const stopsBefore = ops.filter((op) => op === 'streamStop').length
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.waitFor(() => expect(ops.filter((op) => op === 'streamStop').length).toBe(stopsBefore + 1))
      expect(mediaSubscribes).toBe(1)

      // Showing the tab again re-attaches the media subscription.
      observer.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        observer as unknown as IntersectionObserver,
      )
      await vi.waitFor(() => expect(mediaSubscribes).toBe(2))
      status = streamStatus({ stream: streamView() })
      container.querySelector<HTMLButtonElement>('.cua-refresh')?.click()
      await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('.cua-stream-stop')?.hidden).toBe(false))
      listener!({
        streamId: 's1',
        seq: 3,
        mimeType: 'image/jpeg',
        width: 480,
        height: 270,
        capturedAt: 7,
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      })
      expect(container.querySelector<HTMLImageElement>('.cua-stream-image')?.getAttribute('src')).toBe('blob:cua-2')

      cleanup()
      cleanups.length = 0
      expect(observer.disconnected).toBe(true)
    } finally {
      if (originalObserver) Object.defineProperty(globalThis, 'IntersectionObserver', originalObserver)
      else delete (globalThis as unknown as Record<string, unknown>).IntersectionObserver
      stubs.restore()
    }
  })

  it('renders stopped and error reasons with lastError details and no display list fallback', async () => {
    const idle = setup(streamStatus({ stream: streamView({ active: false, state: 'stopped', reason: 'idle' }) }), undefined, {
      watchPanelMedia: () => () => {},
    })
    await vi.waitFor(() => expect(idle.container.querySelector('.cua-stream-status')?.textContent).toContain('Stopped after 10 seconds without a viewer.'))
    expect(idle.container.querySelector<HTMLButtonElement>('.cua-stream-start')?.hidden).toBe(false)

    const failed = setup(
      streamStatus({
        displays: false,
        stream: streamView({
          active: false,
          state: 'error',
          reason: 'desktop_locked',
          lastError: { code: 'DESKTOP_LOCKED', message: 'Desktop is locked' },
        }),
      }),
      undefined,
      { watchPanelMedia: () => () => {} },
    )
    await vi.waitFor(() => expect(failed.container.querySelector('.cua-stream-status')?.textContent).toContain('Desktop is locked'))
    const failedStatus = failed.container.querySelector('.cua-stream-status')
    expect(failedStatus?.textContent).toContain('The desktop was locked or is not interactive.')
    expect(failedStatus?.textContent).toContain('DESKTOP_LOCKED: Desktop is locked')
    expect(failedStatus?.getAttribute('data-kind')).toBe('error')
    const target = failed.container.querySelector<HTMLSelectElement>('.cua-stream-target')
    expect(Array.from(target!.options).map((option) => option.value)).toEqual(['desktop'])
    expect(Array.from(target!.options).map((option) => option.textContent)).toEqual(['All monitors'])

    const unknown = setup(streamStatus({ stream: streamView({ active: false, state: 'stopped', reason: 'mystery' }) }), undefined, {
      watchPanelMedia: () => () => {},
    })
    await vi.waitFor(() => expect(unknown.container.querySelector('.cua-stream-status')?.textContent).toContain('Stopped (mystery).'))
  })

  it('defines every stream key in both pluginPanels dictionaries', () => {
    const keys = [
      'cua.stream.title',
      'cua.stream.targetLabel',
      'cua.stream.fpsLabel',
      'cua.stream.fpsOption',
      'cua.stream.targetDesktop',
      'cua.stream.monitorOption',
      'cua.stream.start',
      'cua.stream.stop',
      'cua.stream.confirm',
      'cua.stream.confirmStart',
      'cua.stream.cancel',
      'cua.stream.active',
      'cua.stream.caption',
      'cua.stream.imageAlt',
      'cua.stream.startFailed',
      'cua.stream.stopFailed',
      'cua.stream.reason.user',
      'cua.stream.reason.replaced',
      'cua.stream.reason.idle',
      'cua.stream.reason.expired',
      'cua.stream.reason.helperRestarted',
      'cua.stream.reason.desktopLocked',
      'cua.stream.reason.monitorChanged',
      'cua.stream.reason.captureFailed',
      'cua.stream.reason.error',
      'cua.stream.reason.stopped',
      'cua.stream.reason.other',
      'cua.diag.overlay',
      'cua.overlay.clear',
    ]
    const en = enPluginPanels as Record<string, string>
    const zh = zhPluginPanels as Record<string, string>
    for (const key of keys) {
      expect(typeof en[key], `en ${key}`).toBe('string')
      expect(en[key]?.length, `en ${key}`).toBeGreaterThan(0)
      expect(typeof zh[key], `zh ${key}`).toBe('string')
      expect(zh[key]?.length, `zh ${key}`).toBeGreaterThan(0)
    }
  })

  it('defines every display and text-input key in both pluginPanels dictionaries', () => {
    const keys = [
      'cua.display.label',
      'cua.display.monitor',
      'cua.display.monitorWithId',
      'cua.display.scale',
      'cua.display.dpi',
      'cua.display.primary',
      'cua.display.monitorCountOne',
      'cua.display.monitorCount',
      'cua.display.primaryDpi',
      'cua.display.scales',
      'cua.display.mixed',
      'cua.ime.label',
      'cua.ime.inputMode',
      'cua.ime.open',
      'cua.ime.closed',
      'cua.ime.unknown',
      'cua.ime.keyboard',
    ]
    const en = enPluginPanels as Record<string, string>
    const zh = zhPluginPanels as Record<string, string>
    for (const key of keys) {
      expect(typeof en[key], `en ${key}`).toBe('string')
      expect(en[key]?.length, `en ${key}`).toBeGreaterThan(0)
      expect(typeof zh[key], `zh ${key}`).toBe('string')
      expect(zh[key]?.length, `zh ${key}`).toBeGreaterThan(0)
    }
  })
})