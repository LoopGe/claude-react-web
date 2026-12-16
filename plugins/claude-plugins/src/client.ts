// Claude plugins — client half.
//
// A plain-DOM settings page inside Plugin Center. Every server capability goes
// through the plugin's own commands (`executeCommand`), so the host permission
// checker stays the single gate. No framework: the bundle stays small and the
// page owns nothing beyond the container it is given.

interface HostApi {
  executeCommand(commandId: string, context?: Record<string, unknown>): Promise<CommandResult>
  registerSettingsPage(pageId: string, mount: (container: HTMLElement) => void | (() => void)): () => void
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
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

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function button(label: string, onClick: () => void, danger = false): HTMLButtonElement {
  const b = el('button', label)
  b.type = 'button'
  b.className = 'btn btn-sm'
  b.style.marginRight = '6px'
  if (danger) b.style.color = 'var(--danger, #d33)'
  b.addEventListener('click', onClick)
  return b
}

function page(host: HostApi): (container: HTMLElement) => () => void {
  return (container) => {
    const root = el('div')
    root.style.display = 'flex'
    root.style.flexDirection = 'column'
    root.style.gap = '10px'

    const status = el('div')
    status.style.fontSize = 'var(--fs-sm, 12px)'
    status.style.opacity = '0.8'

    const addRow = el('div')
    addRow.style.display = 'flex'
    addRow.style.gap = '6px'
    const urlInput = el('input')
    urlInput.type = 'url'
    urlInput.placeholder = 'https://github.com/owner/claude-plugins'
    urlInput.style.flex = '1'
    urlInput.className = 'input'
    const refInput = el('input')
    refInput.type = 'text'
    refInput.placeholder = 'ref (optional)'
    refInput.style.width = '130px'
    refInput.className = 'input'
    const addButton = button('Add', () => void add())
    addRow.append(urlInput, refInput, addButton)

    const toolbar = el('div')
    toolbar.style.display = 'flex'
    toolbar.style.gap = '6px'
    toolbar.append(
      button('Check updates', () => void checkUpdates()),
      button('Reload list', () => void refreshList()),
    )

    const list = el('div')
    list.style.display = 'flex'
    list.style.flexDirection = 'column'
    list.style.gap = '8px'

    root.append(addRow, toolbar, status, list)
    container.append(root)

    let items: MpItem[] = []
    let updates = new Map<string, UpdateItem>()
    const expanded = new Set<string>()
    const pluginCache = new Map<string, PluginItem[]>()

    function say(message: string, error = false): void {
      status.textContent = message
      status.style.color = error ? 'var(--danger, #d33)' : ''
    }

    async function call(command: string, params?: Record<string, unknown>): Promise<unknown> {
      const result = await host.executeCommand(command, params === undefined ? undefined : { params })
      return commandData(result)
    }

    async function refreshList(): Promise<void> {
      try {
        const data = (await call('list')) as { marketplaces: MpItem[]; disabled?: boolean }
        const disabled = data.disabled === true
        items = data.marketplaces ?? []
        addRow.style.display = disabled ? 'none' : 'flex'
        render()
        if (disabled) say('Marketplace compatibility is turned off in plugin settings.')
        else say(items.length === 0 ? 'No marketplaces added yet.' : `${items.length} marketplace(s).`)
      } catch (err) {
        say(`Could not load marketplaces: ${(err as Error).message}`, true)
      }
    }

    async function loadPlugins(id: string): Promise<void> {
      try {
        const data = (await call('plugins', { id })) as { plugins: PluginItem[] }
        pluginCache.set(id, data.plugins ?? [])
        render()
      } catch (err) {
        say(`Could not load plugins: ${(err as Error).message}`, true)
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
        say('Marketplace added.')
        await refreshList()
      } catch (err) {
        say(`Add failed: ${(err as Error).message}`, true)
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
        say(bad === 0 ? 'Update check complete.' : `Update check: ${bad} marketplace(s) failed.`, bad > 0)
      } catch (err) {
        say(`Update check failed: ${(err as Error).message}`, true)
      }
    }

    async function refresh(id: string): Promise<void> {
      try {
        const data = (await call('refresh', { id })) as { updated: boolean }
        say(data.updated ? 'Pulled new commits.' : 'Already up to date.')
        pluginCache.delete(id)
        await refreshList()
        if (expanded.has(id)) await loadPlugins(id)
      } catch (err) {
        say(`Refresh failed: ${(err as Error).message}`, true)
      }
    }

    async function remove(id: string): Promise<void> {
      if (!window.confirm('Remove this marketplace and disable its plugins everywhere?')) return
      try {
        await call('remove', { id, confirm: true })
        expanded.delete(id)
        pluginCache.delete(id)
        say('Marketplace removed.')
        await refreshList()
      } catch (err) {
        say(`Remove failed: ${(err as Error).message}`, true)
      }
    }

    async function toggle(id: string, plugin: PluginItem): Promise<void> {
      try {
        const data = (await call('toggle', { id, plugin: plugin.name, enabled: !plugin.enabled })) as { plugin: PluginItem }
        const listForId = pluginCache.get(id) ?? []
        pluginCache.set(id, listForId.map((item) => item.name === plugin.name ? data.plugin : item))
        render()
        await refreshList()
      } catch (err) {
        say(`Toggle failed: ${(err as Error).message}`, true)
      }
    }

    function render(): void {
      list.replaceChildren()
      for (const item of items) {
        const card = el('div')
        card.style.border = '1px solid var(--border, #ddd)'
        card.style.borderRadius = '6px'
        card.style.padding = '8px'
        card.style.display = 'flex'
        card.style.flexDirection = 'column'
        card.style.gap = '6px'

        const head = el('div')
        head.style.display = 'flex'
        head.style.alignItems = 'center'
        head.style.gap = '8px'
        const title = el('strong', item.displayName)
        const meta = el('span', `${item.enabledCount}/${item.pluginCount} plugins${item.source.branch ? ` · ${item.source.branch}` : ''}`)
        meta.style.fontSize = 'var(--fs-sm, 12px)'
        meta.style.opacity = '0.7'
        const update = updates.get(item.id)
        const spacer = el('span')
        spacer.style.flex = '1'
        head.append(title, meta, spacer)
        if (update?.hasUpdate) {
          const badge = el('span', 'update available')
          badge.style.color = 'var(--warning, #b60)'
          badge.style.fontSize = 'var(--fs-sm, 12px)'
          head.append(badge)
        }
        if (update?.error !== undefined) {
          const badge = el('span', 'check failed')
          badge.style.color = 'var(--danger, #d33)'
          badge.style.fontSize = 'var(--fs-sm, 12px)'
          head.append(badge)
        }
        head.append(
          button(expanded.has(item.id) ? 'Hide plugins' : 'Plugins', () => {
            if (expanded.has(item.id)) {
              expanded.delete(item.id)
              render()
            } else {
              expanded.add(item.id)
              void loadPlugins(item.id)
            }
          }),
          button('Refresh', () => void refresh(item.id)),
          button('Remove', () => void remove(item.id), true),
        )

        const url = el('code', item.source.url)
        url.style.fontSize = 'var(--fs-sm, 12px)'
        url.style.opacity = '0.8'
        card.append(head, url)

        if (expanded.has(item.id)) {
          const plugins = pluginCache.get(item.id)
          if (plugins === undefined) {
            card.append(el('span', 'Loading plugins…'))
          } else if (plugins.length === 0) {
            card.append(el('span', 'No plugins in this marketplace.'))
          } else {
            const table = el('div')
            table.style.display = 'flex'
            table.style.flexDirection = 'column'
            table.style.gap = '4px'
            for (const plugin of plugins) {
              const row = el('div')
              row.style.display = 'flex'
              row.style.alignItems = 'center'
              row.style.gap = '8px'
              const label = el('label')
              label.style.display = 'flex'
              label.style.alignItems = 'center'
              label.style.gap = '6px'
              const checkbox = el('input')
              checkbox.type = 'checkbox'
              checkbox.checked = plugin.enabled
              checkbox.addEventListener('change', () => void toggle(item.id, plugin))
              const name = el('code', plugin.name)
              label.append(checkbox, name)
              if (plugin.description) {
                const desc = el('span', plugin.description)
                desc.style.fontSize = 'var(--fs-sm, 12px)'
                desc.style.opacity = '0.7'
                desc.style.overflow = 'hidden'
                desc.style.textOverflow = 'ellipsis'
                desc.style.whiteSpace = 'nowrap'
                row.append(label, desc)
              } else {
                row.append(label)
              }
              table.append(row)
            }
            card.append(table)
          }
        }
        list.append(card)
      }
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
