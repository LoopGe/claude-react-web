// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import clientModule from './client.js'

type Translate = (key: string, params?: Record<string, string | number>) => string

interface Mount {
  (
    container: HTMLElement,
    context: { sessionId: string; cwd?: string; services?: { translate?: Translate } },
  ): void | (() => void)
}

const SNAPSHOT = {
  ownDir: '/mem',
  externalStores: [{ id: 'claude', title: { en: 'Claude memory' }, dir: '/claude-memory' }],
  index: { path: '/mem/MEMORY.md', bytes: 2048, lines: 12, truncated: true, mtimeMs: 1 },
  files: [
    {
      filename: 'deploy.md',
      path: '/mem/deploy.md',
      source: 'own',
      bytes: 100,
      mtimeMs: 1,
      description: 'Deploy notes',
      memoryType: 'project',
    },
    {
      filename: 'missing.md',
      path: '/mem/missing.md',
      source: 'own',
      bytes: 10,
      mtimeMs: 1,
      description: null,
      memoryType: null,
    },
  ],
}

function mountPanel(opts: {
  services?: { translate?: Translate }
  sessionRpc: (op: string, params?: unknown) => Promise<unknown>
}): { container: HTMLElement; cleanup: () => void; translate?: Translate } {
  let mount: Mount | undefined
  const host = {
    sessionRpc: (_sessionId: string, op: string, params?: unknown) => opts.sessionRpc(op, params),
    registerPanel: (_panelId: string, m: Mount) => {
      mount = m
      return () => {}
    },
    log: () => {},
  }
  const dispose = (clientModule.activate as (h: unknown) => () => void)(host)
  if (!mount) throw new Error('panel was not registered')
  const container = document.createElement('div')
  document.body.append(container)
  let panelCleanup: (() => void) | undefined
  const returned = mount(container, { sessionId: 's1', cwd: '/repo', ...(opts.services ? { services: opts.services } : {}) })
  if (typeof returned === 'function') panelCleanup = returned
  return {
    container,
    translate: opts.services?.translate,
    cleanup: () => {
      panelCleanup?.()
      dispose()
      container.remove()
    },
  }
}

describe('memory plugin panel client', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    document.body.replaceChildren()
    vi.restoreAllMocks()
  })

  it('renders panel chrome and stats through the host translator', async () => {
    const copies: Record<string, string> = {
      'memory.title': '记忆',
      'memory.refresh': '刷新',
      'memory.loading': '加载中',
      'memory.truncated': '已截断',
      'memory.indexStats': 'STATS {lines}/{bytes}',
      'memory.fileNotFound': '未找到文件',
    }
    const translate = vi.fn((key: string, params?: Record<string, string | number>) => {
      const template = copies[key]
      if (template === undefined) return key
      if (!params) return template
      return template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (_, name: string) => String(params[name] ?? ''))
    })

    let resolveFile!: (value: unknown) => void
    const sessionRpc = vi.fn((op: string) => {
      if (op === 'audit') return Promise.resolve(SNAPSHOT)
      if (op === 'file') return new Promise((resolve) => { resolveFile = resolve })
      return Promise.reject(new Error(`unexpected op ${op}`))
    })
    const panel = mountPanel({ services: { translate }, sessionRpc })
    cleanups.push(panel.cleanup)

    await vi.waitFor(() => expect(panel.container.textContent).toContain('STATS 12/2.0 KB'))
    expect(panel.container.textContent).toContain('记忆')
    expect(panel.container.textContent).toContain('刷新')
    expect(panel.container.textContent).toContain('(已截断)')
    expect(panel.container.textContent).toContain('Claude memory')
    expect(translate).toHaveBeenCalledWith('memory.title', undefined)
    expect(translate).toHaveBeenCalledWith('memory.indexStats', { lines: 12, bytes: '2.0 KB' })

    const rows = Array.from(panel.container.querySelectorAll('button')).filter((b) => b.textContent?.includes('deploy.md'))
    expect(rows).toHaveLength(1)
    rows[0].click()
    const preview = panel.container.querySelector('pre')!
    expect(preview.textContent).toBe('加载中')

    resolveFile({ source: 'own', name: 'deploy.md', content: 'hello', truncated: true, bytes: 50 })
    await vi.waitFor(() => expect(preview.textContent).toContain('hello'))
    expect(preview.textContent).toContain('(已截断 — 50 B)')

    const missingRow = Array.from(panel.container.querySelectorAll('button')).find((b) => b.textContent?.includes('missing.md'))
    expect(missingRow).toBeDefined()
    missingRow!.click()
    resolveFile(null)
    await vi.waitFor(() => expect(preview.textContent).toBe('未找到文件'))
  })

  it('falls back to English chrome and interpolates params without a host translator', async () => {
    const sessionRpc = vi.fn((op: string) => {
      if (op === 'audit') return Promise.resolve({ ...SNAPSHOT, files: [] })
      return Promise.reject(new Error(`unexpected op ${op}`))
    })
    const panel = mountPanel({ sessionRpc })
    cleanups.push(panel.cleanup)

    await vi.waitFor(() => expect(panel.container.textContent).toContain('No memory files.'))
    expect(panel.container.textContent).toContain('Memory')
    expect(panel.container.textContent).toContain('Refresh')
    expect(panel.container.textContent).toContain('MEMORY.md — 12 lines · 2.0 KB (truncated)')
  })
})
