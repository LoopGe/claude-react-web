// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginClientHostApi, PluginPanelContext, PluginPanelMount } from '@claude-react-web/plugin-api'
import clientModule from '../src/client.js'

// The Perfetto iframe is a remote page; never load it in unit tests.
;(window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } }).happyDOM.settings.disableIframePageLoading = true

const TRACE_ID = 'trace_aaaaaaaaaaaa'

const summaryPayload = {
  trace_id: TRACE_ID,
  path: 'C:\\work\\tiny.json',
  summary: { platform: 'unknown', durationNs: 3100, processCount: 1, threadCount: 1 },
}

const sourcesPayload = {
  trace_id: TRACE_ID,
  data_sources: {
    startup: { available: false, count: 0, reason: 'android_startups has 0 rows in this trace' },
    frames: { available: false, count: 0 },
    binder: { available: false, count: 0 },
    gc: { available: false, count: 0 },
  },
}

describe('trace panel client', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    document.body.replaceChildren()
  })

  function setup(options: { active: boolean; translate?: (key: string) => string }) {
    let active: string | null = options.active ? TRACE_ID : null
    const calls: Array<{ op: string; params: unknown }> = []
    const responses: Record<string, (params: unknown) => unknown> = {
      status: () => ({ session_id: 'sess-1', active_trace_id: active, loaded: active ? 1 : 0 }),
      summary: () => summaryPayload,
      dataSources: () => sourcesPayload,
      activity: () => [],
      open: (params) => {
        active = 'trace_new'
        return { ...summaryPayload, trace_id: 'trace_new', path: (params as { path: string }).path }
      },
      close: () => {
        active = null
        return { ok: true, closed: TRACE_ID }
      },
    }
    let mount: PluginPanelMount | undefined
    const host = {
      pluginId: 'dev.example.android-trace',
      version: '0.1.0',
      signal: new AbortController().signal,
      effect: (execute: () => (() => void) | void) => {
        const cleanup = execute()
        return () => {
          if (typeof cleanup === 'function') cleanup()
        }
      },
      rpc: (contract: { methods: Record<string, unknown> }) => {
        const client: Record<string, unknown> = {}
        for (const op of Object.keys(contract.methods)) {
          client[op] = async (params: unknown) => {
            calls.push({ op, params })
            const response = responses[op]
            if (!response) throw new Error(`unexpected op ${op}`)
            return response(params)
          }
        }
        client.events = { on: () => () => {} }
        return client
      },
      log: () => {},
      registerPanel: (_panelId: string, m: PluginPanelMount) => {
        mount = m
        return () => {}
      },
    } as unknown as PluginClientHostApi
    clientModule.activate(host)
    if (!mount) throw new Error('panel was not registered')

    const container = document.createElement('div')
    document.body.append(container)
    const context: PluginPanelContext = {
      pluginId: 'dev.example.android-trace',
      panelId: 'trace',
      sessionId: 'sess-1',
      cwd: 'C:\\work',
      close: vi.fn(),
      services: {
        notify: vi.fn(),
        ...(options.translate ? { translate: options.translate } : {}),
      },
    }
    const result = mount(container, context)
    const cleanup = typeof result === 'function' ? result : () => {}
    cleanups.push(cleanup)
    return { container, calls, host, cleanup }
  }

  it('stops polling and removes the message listener on unmount', async () => {
    const { container, cleanup } = setup({ active: true })
    await vi.waitFor(() => expect(container.textContent).toContain('3.1 µs'))

    const remove = vi.spyOn(window, 'removeEventListener')
    const clear = vi.spyOn(globalThis, 'clearInterval')
    try {
      cleanup()
      cleanups.length = 0
      expect(remove).toHaveBeenCalledWith('message', expect.any(Function))
      expect(clear).toHaveBeenCalled()
    } finally {
      remove.mockRestore()
      clear.mockRestore()
    }
  })

  it('renders the active trace summary, data sources, and activity', async () => {
    const { container, calls } = setup({ active: true })
    await vi.waitFor(() => expect(container.textContent).toContain('3.1 µs'))

    expect(container.textContent).toContain('Android Trace')
    expect(container.textContent).toContain('startup')
    expect(container.textContent).toContain('Android Trace activity')

    container.querySelector<HTMLButtonElement>('.at-close')?.click()
    await vi.waitFor(() => expect(calls.some((call) => call.op === 'close')).toBe(true))
  })

  it('uses the host translator for panel copy when provided', async () => {
    const translations: Record<string, string> = {
      'trace.refresh': '刷新',
      'trace.card.platform': '平台',
      'trace.dataSources': '数据源',
      'trace.activity': 'Android Trace 活动',
      'trace.noCalls': '尚无工具调用。',
    }
    const { container } = setup({ active: true, translate: (key) => translations[key] ?? key })
    await vi.waitFor(() => expect(container.textContent).toContain('平台'))
    expect(container.textContent).toContain('刷新')
    expect(container.textContent).toContain('数据源')
    expect(container.textContent).toContain('Android Trace 活动')
  })

  it('uses project button styles and a styled file picker', async () => {
    const { container } = setup({ active: true })
    await vi.waitFor(() => expect(container.querySelector('.at-embed')).not.toBeNull())

    const embed = container.querySelector<HTMLButtonElement>('.at-embed')
    const pick = container.querySelector<HTMLButtonElement>('.at-pick')
    expect(embed?.className).toContain('btn')
    expect(pick?.className).toContain('btn')
    expect(pick?.textContent).toContain('Choose trace file')
    expect(container.querySelector('.at-file')?.getAttribute('style')).toContain('display: none')
  })

  it('toggles the full-screen iframe mode', async () => {
    const { container } = setup({ active: true })
    await vi.waitFor(() => expect(container.querySelector('.at-embed')).not.toBeNull())

    const embed = container.querySelector<HTMLButtonElement>('.at-embed')
    const expand = container.querySelector<HTMLButtonElement>('.at-expand')
    if (!embed || !expand) throw new Error('embed controls missing')
    expect(expand.hidden).toBe(true)

    embed.click()
    expect(expand.hidden).toBe(false)
    expand.click()
    expect(container.querySelector('.at-root')?.classList.contains('at-focus')).toBe(true)
    expect(expand.textContent).toBe('Exit full screen')
    expand.click()
    expect(container.querySelector('.at-root')?.classList.contains('at-focus')).toBe(false)
    expect(expand.textContent).toBe('Expand')
  })

  it('opens a trace from the path input and refreshes the panel', async () => {
    const { container, calls } = setup({ active: false })
    await vi.waitFor(() => expect(container.querySelector('.at-path')).not.toBeNull())

    const input = container.querySelector<HTMLInputElement>('.at-path')
    const open = container.querySelector<HTMLButtonElement>('.at-open')
    if (!input || !open) throw new Error('open controls missing')
    input.value = 'traces/tiny.json'
    open.click()

    await vi.waitFor(() => expect(calls.some((call) => call.op === 'open')).toBe(true))
    expect(calls.find((call) => call.op === 'open')?.params).toEqual({ path: 'traces/tiny.json' })
    await vi.waitFor(() => expect(container.textContent).toContain('3.1 µs'))
  })
})