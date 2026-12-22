// Claude plugins — client half.
//
// A plain-DOM settings page inside Plugin Center. Every server capability goes
// through the plugin's own commands (`executeCommand`), so the host permission
// checker stays the single gate. No framework: the bundle stays small and the
// page owns nothing beyond the container it is given. The page body is built
// with the host's public settings UI kit (docs/plugin-api/client-ui.md), and
// copy goes through the shared pluginPanels translator when the host provides
// one.

interface HostApi {
  executeCommand(commandId: string, context?: Record<string, unknown>): Promise<CommandResult>
  registerSettingsPage(
    pageId: string,
    mount: (container: HTMLElement, context: MountContext) => void | (() => void),
  ): () => void
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
}

interface MountContext {
  services?: {
    translate?(key: string, params?: Record<string, string | number>): string
  }
}

interface CommandResult {
  type: string
  level?: 'info' | 'success' | 'warn' | 'error'
  content?: { kind: string; text?: string }
}

interface MpItem {
  id: string
  displayName: string
  source: { url: string; ref?: string; branch?: string }
  pluginCount: number
  enabledCount: number
  lastRefreshedAt: number
}

interface PluginItem {
  name: string
  description?: string
  version?: string
  author?: string
  category?: string
  tags?: string[]
  enabled: boolean
}

interface UpdateItem {
  id: string
  hasUpdate: boolean
  error?: string
}

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string

function makeT(services?: MountContext['services']): Translate {
  return (key, fallback, params) => {
    const translated = services?.translate?.(key, params)
    const template = translated && translated !== key ? translated : fallback
    if (!params) return template
    return template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name: string) => {
      const value = params[name]
      return value === undefined ? match : String(value)
    })
  }
}

function commandData(result: CommandResult): unknown {
  const text = result.content?.kind === 'text' ? (result.content.text ?? '') : ''
  if (result.level === 'error') {
    let message = text
    try {
      const parsed = JSON.parse(text) as { error?: unknown }
      if (typeof parsed.error === 'string' && parsed.error !== '') message = parsed.error
    } catch {
      // Plain-text error: keep it as-is.
    }
    throw new Error(message || 'command failed')
  }
  if (text === '') return null
  return JSON.parse(text)
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function button(className: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', className, label)
  b.type = 'button'
  b.addEventListener('click', onClick)
  return b
}

let fieldInstance = 0

function settingsField(id: string, label: string, control: HTMLInputElement): HTMLElement {
  const field = el('div', 'settings-field')
  const labelNode = el('label', undefined, label)
  labelNode.htmlFor = id
  control.id = id
  field.append(labelNode, control)
  return field
}

function settingsRowNote(text: string): HTMLElement {
  const row = el('div', 'settings-row')
  row.append(el('span', 'settings-row-hint', text))
  return row
}

function page(host: HostApi): (container: HTMLElement, ctx: MountContext) => () => void {
  return (container, ctx) => {
    const t = makeT(ctx.services)
    const uid = `cp-mp-${++fieldInstance}`

    const root = el('div', 'settings-stack cp-settings')

    const toolbar = el('div', 'plugin-settings-toolbar')
    toolbar.append(
      button('btn btn-sm cp-check-updates', t('claudePlugins.checkUpdates', 'Check updates'), () => void checkUpdates()),
      button('btn btn-sm cp-reload', t('claudePlugins.reloadList', 'Reload list'), () => void refreshList()),
    )

    const status = el('div', 'plugin-settings-status cp-status')
    status.setAttribute('role', 'status')

    // Add marketplace: a host form group — settings-field labels + inputs, one
    // apply button.
    const addGroup = el('section', 'settings-group cp-add')
    const addHead = el('div', 'settings-group-head')
    addHead.append(
      el('h4', undefined, t('claudePlugins.addTitle', 'Add marketplace')),
      el('span', 'settings-group-desc', t('claudePlugins.addDesc', 'Clone a Claude plugin marketplace from a git repository.')),
    )
    const urlInput = el('input', 'input')
    urlInput.type = 'url'
    urlInput.placeholder = 'https://github.com/owner/claude-plugins'
    const refInput = el('input', 'input')
    refInput.type = 'text'
    refInput.placeholder = t('claudePlugins.refPlaceholder', 'branch, tag or commit')
    const addButton = button(
      'btn btn-sm btn-primary settings-apply-btn cp-add-button',
      t('claudePlugins.addButton', 'Add marketplace'),
      () => void add(),
    )
    const addBody = el('div', 'settings-group-body')
    addBody.append(
      settingsField(`${uid}-url`, t('claudePlugins.urlLabel', 'Repository URL'), urlInput),
      settingsField(`${uid}-ref`, t('claudePlugins.refLabel', 'Ref (optional)'), refInput),
      addButton,
    )
    addGroup.append(addHead, addBody)

    // Marketplace list: a host carded group body; each marketplace is a
    // settings-card whose toggle expands its plugin rows.
    const listGroup = el('section', 'settings-group cp-list-group')
    const listHead = el('div', 'settings-group-head')
    const listDesc = el('span', 'settings-group-desc cp-count')
    listHead.append(el('h4', undefined, t('claudePlugins.listTitle', 'Marketplaces')), listDesc)
    const listBody = el('div', 'settings-group-body settings-carded-group-body cp-list')
    listGroup.append(listHead, listBody)

    root.append(toolbar, status, addGroup, listGroup)
    container.append(root)

    let items: MpItem[] = []
    let updates = new Map<string, UpdateItem>()
    const expanded = new Set<string>()
    const pluginCache = new Map<string, PluginItem[]>()

    function say(message: string, kind?: 'warn' | 'error'): void {
      status.textContent = message
      if (kind) status.dataset.kind = kind
      else delete status.dataset.kind
    }

    async function call(command: string, params?: Record<string, unknown>): Promise<unknown> {
      const result = await host.executeCommand(command, params === undefined ? undefined : { params })
      return commandData(result)
    }

    function marketMeta(item: MpItem): string {
      const count = t('claudePlugins.pluginsCount', '{enabled}/{total} plugins', {
        enabled: item.enabledCount,
        total: item.pluginCount,
      })
      return item.source.branch ? `${count} · ${item.source.branch}` : count
    }

    async function refreshList(): Promise<void> {
      try {
        const data = (await call('list')) as { marketplaces: MpItem[]; disabled?: boolean }
        const disabled = data.disabled === true
        items = data.marketplaces ?? []
        toolbar.hidden = disabled
        addGroup.hidden = disabled
        listGroup.hidden = disabled
        render()
        if (disabled) say(t('claudePlugins.disabled', 'Marketplace compatibility is turned off in plugin settings.'), 'warn')
        else say('')
      } catch (err) {
        say(t('claudePlugins.loadFailed', 'Could not load marketplaces: {message}', { message: (err as Error).message }), 'error')
      }
    }

    async function loadPlugins(id: string): Promise<void> {
      try {
        const data = (await call('plugins', { id })) as { plugins: PluginItem[] }
        pluginCache.set(id, data.plugins ?? [])
        render()
      } catch (err) {
        say(t('claudePlugins.pluginsLoadFailed', 'Could not load plugins: {message}', { message: (err as Error).message }), 'error')
      }
    }

    async function add(): Promise<void> {
      const url = urlInput.value.trim()
      if (url === '') return
      addButton.disabled = true
      try {
        await call('add', { url, ...(refInput.value.trim() !== '' ? { ref: refInput.value.trim() } : {}) })
        urlInput.value = ''
        refInput.value = ''
        await refreshList()
        say(t('claudePlugins.added', 'Marketplace added.'))
      } catch (err) {
        say(t('claudePlugins.addFailed', 'Add failed: {message}', { message: (err as Error).message }), 'error')
      } finally {
        addButton.disabled = false
      }
    }

    async function checkUpdates(): Promise<void> {
      try {
        const data = (await call('check-updates')) as { updates: UpdateItem[] }
        updates = new Map((data.updates ?? []).map((item) => [item.id, item]))
        render()
        const bad = [...updates.values()].filter((item) => item.error !== undefined).length
        if (bad === 0) say(t('claudePlugins.updateCheckComplete', 'Update check complete.'))
        else say(t('claudePlugins.updateCheckFailed', 'Update check: {count} marketplace(s) failed.', { count: bad }), 'warn')
      } catch (err) {
        say(t('claudePlugins.checkUpdatesFailed', 'Update check failed: {message}', { message: (err as Error).message }), 'error')
      }
    }

    async function refreshMarketplace(id: string): Promise<void> {
      try {
        const data = (await call('refresh', { id })) as { updated: boolean }
        pluginCache.delete(id)
        await refreshList()
        if (expanded.has(id)) await loadPlugins(id)
        say(data.updated ? t('claudePlugins.pulled', 'Pulled new commits.') : t('claudePlugins.upToDate', 'Already up to date.'))
      } catch (err) {
        say(t('claudePlugins.refreshFailed', 'Refresh failed: {message}', { message: (err as Error).message }), 'error')
      }
    }

    async function removeMarketplace(id: string): Promise<void> {
      if (!window.confirm(t('claudePlugins.removeConfirm', 'Remove this marketplace and disable its plugins everywhere?'))) return
      try {
        await call('remove', { id, confirm: true })
        expanded.delete(id)
        pluginCache.delete(id)
        await refreshList()
        say(t('claudePlugins.removed', 'Marketplace removed.'))
      } catch (err) {
        say(t('claudePlugins.removeFailed', 'Remove failed: {message}', { message: (err as Error).message }), 'error')
      }
    }

    async function togglePlugin(id: string, plugin: PluginItem): Promise<void> {
      try {
        const data = (await call('toggle', { id, plugin: plugin.name, enabled: !plugin.enabled })) as { plugin: PluginItem }
        const listForId = pluginCache.get(id) ?? []
        pluginCache.set(id, listForId.map((item) => (item.name === plugin.name ? data.plugin : item)))
        await refreshList()
      } catch (err) {
        render()
        say(t('claudePlugins.toggleFailed', 'Toggle failed: {message}', { message: (err as Error).message }), 'error')
      }
    }

    function renderPluginRow(id: string, plugin: PluginItem): HTMLElement {
      const row = el('label', 'settings-row cp-plugin-row')
      const checkbox = el('input')
      checkbox.type = 'checkbox'
      checkbox.checked = plugin.enabled
      checkbox.setAttribute('aria-label', plugin.name)
      checkbox.addEventListener('change', () => void togglePlugin(id, plugin))
      const text = el('span', 'settings-row-text')
      const title = el('span', 'settings-row-title')
      title.append(el('code', undefined, plugin.name))
      text.append(title)
      if (plugin.description) text.append(el('span', 'settings-row-hint cp-plugin-desc', plugin.description))
      row.append(checkbox, text)
      return row
    }

    function renderMarketplace(item: MpItem): HTMLElement {
      const card = el('div', 'settings-card cp-marketplace')
      card.dataset.marketplaceId = item.id

      const isExpanded = expanded.has(item.id)
      const head = el('div', 'settings-card-head')
      const toggle = el('button', 'settings-card-toggle cp-toggle')
      toggle.type = 'button'
      toggle.setAttribute('aria-expanded', String(isExpanded))
      const chevron = el('span', 'settings-card-meta', isExpanded ? '▾' : '▸')
      chevron.setAttribute('aria-hidden', 'true')
      toggle.append(
        chevron,
        el('span', 'settings-card-name', item.displayName),
        el('span', 'settings-card-meta', marketMeta(item)),
      )
      toggle.addEventListener('click', () => {
        if (expanded.has(item.id)) {
          expanded.delete(item.id)
          render()
        } else {
          expanded.add(item.id)
          render()
          void loadPlugins(item.id)
        }
      })
      head.append(toggle)

      const update = updates.get(item.id)
      if (update?.hasUpdate) {
        head.append(el('span', 'status-badge status-badge-warn', t('claudePlugins.updateAvailable', 'update available')))
      }
      if (update?.error !== undefined) {
        head.append(el('span', 'status-badge status-badge-danger', t('claudePlugins.checkFailed', 'check failed')))
      }

      const actions = el('div', 'settings-section-head-actions')
      actions.append(
        button('btn btn-sm cp-refresh', t('claudePlugins.refresh', 'Refresh'), () => void refreshMarketplace(item.id)),
        button('btn btn-sm btn-danger cp-remove', t('claudePlugins.remove', 'Remove'), () => void removeMarketplace(item.id)),
      )
      head.append(actions)
      card.append(head)

      card.append(el('div', 'settings-card-path cp-url', item.source.url))

      if (isExpanded) {
        const plugins = pluginCache.get(item.id)
        if (plugins === undefined) {
          card.append(settingsRowNote(t('claudePlugins.loadingPlugins', 'Loading plugins…')))
        } else if (plugins.length === 0) {
          card.append(settingsRowNote(t('claudePlugins.noPlugins', 'No plugins in this marketplace.')))
        } else {
          for (const plugin of plugins) card.append(renderPluginRow(item.id, plugin))
        }
      }
      return card
    }

    function render(): void {
      listDesc.textContent =
        items.length === 0
          ? ''
          : t('claudePlugins.count', '{count} marketplace(s)', { count: items.length })
      listBody.replaceChildren()
      if (items.length === 0) {
        listBody.append(
          el('div', 'settings-note cp-empty', t('claudePlugins.empty', 'No marketplaces added yet.')),
        )
        return
      }
      for (const item of items) listBody.append(renderMarketplace(item))
    }

    render()
    void refreshList()

    return () => {
      container.replaceChildren()
    }
  }
}

export default {
  activate(host: HostApi): void {
    host.registerSettingsPage('marketplace', page(host))
  },
  deactivate(): void {
    // The host drops the page registration on teardown.
  },
}
