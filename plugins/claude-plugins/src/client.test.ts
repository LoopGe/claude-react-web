// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import clientModule from './client.js'

type CommandHandler = (params: Record<string, unknown> | undefined) => unknown
type Translate = (key: string, params?: Record<string, string | number>) => string

interface Mount {
  (container: HTMLElement, ctx: { services?: { translate?: Translate } }): void | (() => void)
}

function commandResult(data: unknown, level: 'info' | 'error' = 'info') {
  return {
    type: 'notification' as const,
    invocationId: 'cmd-1',
    level,
    content: { kind: 'text' as const, text: JSON.stringify(data) },
  }
}

const MARKETPLACE = {
  id: 'mp-1',
  displayName: 'team-market',
  source: { url: 'https://github.com/acme/market', branch: 'main' },
  pluginCount: 2,
  enabledCount: 1,
  lastRefreshedAt: 100,
}

const PLUGINS = [
  { name: 'alpha', description: 'First plugin', enabled: true },
  { name: 'beta', description: 'Second plugin', enabled: false },
]

describe('claude-plugins marketplace settings page', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    document.body.replaceChildren()
    vi.restoreAllMocks()
  })

  function setup(options: {
    handlers?: Record<string, CommandHandler>
    translate?: Translate
  } = {}) {
    let mount: Mount | undefined
    let registeredPageId = ''
    const calls: Array<{ commandId: string; params?: unknown }> = []
    const host = {
      executeCommand: vi.fn(async (commandId: string, context?: { params?: unknown }) => {
        calls.push({ commandId, ...(context?.params !== undefined ? { params: context.params } : {}) })
        const handler = options.handlers?.[commandId]
        if (!handler) return commandResult({})
        try {
          return commandResult(handler(context?.params as Record<string, unknown> | undefined))
        } catch (err) {
          return commandResult({ error: (err as Error).message }, 'error')
        }
      }),
      registerSettingsPage: (pageId: string, m: Mount) => {
        registeredPageId = pageId
        mount = m
        return () => {}
      },
      log: () => {},
    }
    ;(clientModule.activate as (host: unknown) => void)(host)
    if (!mount) throw new Error('settings page was not registered')
    const container = document.createElement('div')
    document.body.append(container)
    const cleanup = mount(container, {
      services: options.translate ? { translate: options.translate } : {},
    })
    if (typeof cleanup === 'function') cleanups.push(cleanup)
    return { container, calls, registeredPageId }
  }

  it('registers the marketplace settings page and builds it with the host settings kit', async () => {
    const { container, registeredPageId, calls } = setup({
      handlers: { list: () => ({ marketplaces: [MARKETPLACE] }) },
    })
    expect(registeredPageId).toBe('marketplace')
    await vi.waitFor(() => expect(container.textContent).toContain('team-market'))
    expect(calls[0]).toEqual({ commandId: 'list' })

    expect(container.querySelector('.settings-stack.cp-settings')).not.toBeNull()
    expect(container.querySelector('.plugin-settings-toolbar .btn')).not.toBeNull()
    expect(container.querySelector('.plugin-settings-status.cp-status')).not.toBeNull()

    const add = container.querySelector('.settings-group.cp-add')
    expect(add?.querySelector('.settings-group-head h4')?.textContent).toBe('Add marketplace')
    expect(add?.querySelectorAll('.settings-field')).toHaveLength(2)
    const firstField = add?.querySelector('.settings-field')
    expect(firstField?.querySelector('label')?.getAttribute('for')).toBe(
      firstField?.querySelector('input')?.id,
    )
    expect(add?.querySelector('.settings-apply-btn.btn.btn-primary')?.textContent).toBe('Add marketplace')

    const card = container.querySelector('.settings-carded-group-body .settings-card.cp-marketplace')
    expect(card).not.toBeNull()
    expect(card?.querySelector('.settings-card-toggle .settings-card-name')?.textContent).toBe('team-market')
    const metaTexts = Array.from(
      card?.querySelectorAll('.settings-card-toggle .settings-card-meta') ?? [],
    ).map((node) => node.textContent)
    expect(metaTexts).toContain('1/2 plugins · main')
    expect(card?.querySelector('.settings-card-path')?.textContent).toBe('https://github.com/acme/market')
    expect(card?.querySelector('.settings-section-head-actions .btn-danger')).not.toBeNull()
    expect(card?.querySelector('.settings-card-toggle')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('expands a marketplace into plugin rows and toggles a plugin through the host commands', async () => {
    let plugins = [...PLUGINS]
    const { container, calls } = setup({
      handlers: {
        list: () => ({ marketplaces: [MARKETPLACE] }),
        plugins: () => ({ plugins }),
        toggle: (params) => {
          const name = params?.plugin as string
          const enabled = params?.enabled as boolean
          plugins = plugins.map((p) => (p.name === name ? { ...p, enabled } : p))
          return { plugin: plugins.find((p) => p.name === name) }
        },
      },
    })
    await vi.waitFor(() => expect(container.querySelector('.cp-toggle')).not.toBeNull())
    ;(container.querySelector('.cp-toggle') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(container.querySelectorAll('.settings-row.cp-plugin-row')).toHaveLength(2))
    expect(calls).toContainEqual({ commandId: 'plugins', params: { id: 'mp-1' } })

    const rows = Array.from(container.querySelectorAll<HTMLElement>('.cp-plugin-row'))
    expect(rows[0]?.querySelector('.settings-row-title code')?.textContent).toBe('alpha')
    expect(rows[0]?.querySelector('.settings-row-hint')?.textContent).toBe('First plugin')
    const checkbox = rows[1]?.querySelector<HTMLInputElement>('input[type="checkbox"]')
    expect(checkbox?.checked).toBe(false)
    if (checkbox) {
      checkbox.checked = true
      checkbox.dispatchEvent(new Event('change'))
    }
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        commandId: 'toggle',
        params: { id: 'mp-1', plugin: 'beta', enabled: true },
      }),
    )
    await vi.waitFor(() => {
      const refreshed = container.querySelectorAll<HTMLInputElement>('.cp-plugin-row input')
      expect(refreshed[1]?.checked).toBe(true)
    })
  })

  it('shows update-check badges and a warning status on the cards', async () => {
    const { container } = setup({
      handlers: {
        list: () => ({
          marketplaces: [MARKETPLACE, { ...MARKETPLACE, id: 'mp-2', displayName: 'broken' }],
        }),
        'check-updates': () => ({
          updates: [
            { id: 'mp-1', hasUpdate: true },
            { id: 'mp-2', hasUpdate: false, error: 'boom' },
          ],
        }),
      },
    })
    await vi.waitFor(() => expect(container.querySelectorAll('.cp-marketplace')).toHaveLength(2))
    ;(container.querySelector('.cp-check-updates') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(container.querySelector('.status-badge-warn')?.textContent).toBe('update available'))
    expect(container.querySelector('.status-badge-danger')?.textContent).toBe('check failed')
    const status = container.querySelector('.cp-status')
    await vi.waitFor(() => expect(status?.textContent).toBe('Update check: 1 marketplace(s) failed.'))
    expect(status?.getAttribute('data-kind')).toBe('warn')
  })

  it('shows the disabled notice and hides the market controls when compatibility is off', async () => {
    const { container } = setup({
      handlers: { list: () => ({ marketplaces: [], disabled: true }) },
    })
    await vi.waitFor(() =>
      expect(container.querySelector('.cp-status')?.textContent).toContain('turned off'),
    )
    expect(container.querySelector<HTMLElement>('.plugin-settings-toolbar')?.hidden).toBe(true)
    expect(container.querySelector<HTMLElement>('.cp-add')?.hidden).toBe(true)
    expect(container.querySelector<HTMLElement>('.cp-list-group')?.hidden).toBe(true)
    expect(container.querySelector('.cp-status')?.getAttribute('data-kind')).toBe('warn')
  })

  it('adds a marketplace from the form and reports command failures', async () => {
    const handlers: Record<string, CommandHandler> = {
      list: () => ({ marketplaces: [] }),
      add: () => ({ entry: {}, warnings: [] }),
    }
    const { container, calls } = setup({ handlers })
    await vi.waitFor(() => expect(container.querySelector('.cp-empty')).not.toBeNull())
    // Empty state inside the carded group body uses the host note class.
    expect(container.querySelector('.cp-empty')?.classList.contains('settings-note')).toBe(true)

    const [url, ref] = Array.from(container.querySelectorAll<HTMLInputElement>('.cp-add input.input'))
    url!.value = 'https://github.com/acme/plugins'
    ref!.value = 'v1'
    ;(container.querySelector('.cp-add-button') as HTMLButtonElement).click()
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        commandId: 'add',
        params: { url: 'https://github.com/acme/plugins', ref: 'v1' },
      }),
    )
    await vi.waitFor(() => expect(container.querySelector('.cp-status')?.textContent).toBe('Marketplace added.'))
    expect(url!.value).toBe('')
    expect(ref!.value).toBe('')

    handlers.add = () => {
      throw new Error('bad repo')
    }
    url!.value = 'https://github.com/acme/nope'
    ref!.value = ''
    ;(container.querySelector('.cp-add-button') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(container.querySelector('.cp-status')?.textContent).toBe('Add failed: bad repo'))
    expect(container.querySelector('.cp-status')?.getAttribute('data-kind')).toBe('error')
  })

  it('confirms before removing a marketplace and reports refresh results', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { container, calls } = setup({
      handlers: {
        list: () => ({ marketplaces: [MARKETPLACE] }),
        refresh: () => ({ entry: {}, updated: true, warnings: [] }),
        remove: () => ({ ok: true }),
      },
    })
    await vi.waitFor(() => expect(container.querySelector('.cp-marketplace')).not.toBeNull())

    ;(container.querySelector('.cp-refresh') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(container.querySelector('.cp-status')?.textContent).toBe('Pulled new commits.'))

    ;(container.querySelector('.cp-remove') as HTMLButtonElement).click()
    expect(confirmSpy).toHaveBeenCalledWith('Remove this marketplace and disable its plugins everywhere?')
    await vi.waitFor(() =>
      expect(calls).toContainEqual({ commandId: 'remove', params: { id: 'mp-1', confirm: true } }),
    )
    await vi.waitFor(() => expect(container.querySelector('.cp-status')?.textContent).toBe('Marketplace removed.'))
  })

  it('uses the host pluginPanels translator for page copy', async () => {
    const zh: Record<string, string> = {
      'claudePlugins.listTitle': '市场',
      'claudePlugins.addTitle': '添加市场',
      'claudePlugins.empty': '尚未添加任何市场。',
      'claudePlugins.checkUpdates': '检查更新',
    }
    const { container } = setup({
      handlers: { list: () => ({ marketplaces: [] }) },
      translate: (key, params) => {
        const template = zh[key]
        if (template === undefined) return key
        if (!params) return template
        return template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name: string) => {
          const value = params[name]
          return value === undefined ? match : String(value)
        })
      },
    })
    await vi.waitFor(() => expect(container.querySelector('.cp-empty')?.textContent).toBe('尚未添加任何市场。'))
    expect(container.querySelector('.cp-add h4')?.textContent).toBe('添加市场')
    expect(container.querySelector('.cp-list-group h4')?.textContent).toBe('市场')
    expect(container.querySelector('.cp-check-updates')?.textContent).toBe('检查更新')
  })
})
