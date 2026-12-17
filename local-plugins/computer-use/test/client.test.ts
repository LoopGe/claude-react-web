// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  PluginClientHostApi,
  PluginPanelContext,
  PluginPanelMount,
} from '@claude-react-web/plugin-api'
import clientModule from '../src/client.js'
import type { PanelStatus } from '../src/rpc-types.js'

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

describe('computer-use panel client', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    document.body.replaceChildren()
  })

  function setup(
    status: PanelStatus | (() => Promise<PanelStatus>),
    translate?: (key: string, params?: Record<string, string | number>) => string,
  ) {
    let mount: PluginPanelMount | undefined
    let registeredPanelId = ''
    const calls: Array<{ sessionId: string; op: string }> = []
    const host = {
      pluginId: 'dev.example.computer-use',
      version: '0.1.0',
      signal: new AbortController().signal,
      effect: (execute: () => (() => void) | void) => {
        const cleanup = execute()
        return () => {
          if (typeof cleanup === 'function') cleanup()
        }
      },
      sessionRpc: vi.fn(async (sessionId: string, op: string) => {
        calls.push({ sessionId, op })
        return typeof status === 'function' ? status() : status
      }),
      log: () => {},
      registerPanel: (panelId: string, m: PluginPanelMount) => {
        registeredPanelId = panelId
        mount = m
        return () => {}
      },
    } as unknown as PluginClientHostApi
    clientModule.activate(host)
    if (!mount) throw new Error('panel was not registered')
    const container = document.createElement('div')
    document.body.append(container)
    const context: PluginPanelContext = {
      pluginId: 'dev.example.computer-use',
      panelId: 'computer-use',
      sessionId: 'sess-1',
      cwd: 'C:\\work',
      close: vi.fn(),
      services: translate
        ? {
            translate: (key: string, params?: Record<string, string | number>) => translate(key, params),
          }
        : {},
    }
    const result = mount(container, context)
    const cleanup = typeof result === 'function' ? result : () => {}
    cleanups.push(cleanup)
    return { container, calls, cleanup, registeredPanelId }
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

    const image = container.querySelector<HTMLImageElement>('.cua-preview')
    expect(image?.getAttribute('src')).toBe('data:image/jpeg;base64,YWJj')
    expect(image?.hidden).toBe(false)
    const items = container.querySelectorAll('.cua-activity li')
    expect(items).toHaveLength(2)
    expect(items[0]?.textContent).toContain('cua_type')
    expect(items[0]?.getAttribute('title')).toBe('text(3 chars)')
    expect(items[0]?.getAttribute('data-ok')).toBe('false')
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
    expect(container.textContent).toContain('刷新')
    expect(container.textContent).toContain('电脑操作活动')
    expect(container.textContent).toContain('成功')

    container.querySelector<HTMLButtonElement>('.cua-refresh')?.click()
    await vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2))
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
})