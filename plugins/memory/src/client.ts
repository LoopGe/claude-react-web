// Memory plugin — client half.
//
// A `session.side` page (listed under the side panel `+` menu as "Memory")
// that lists the memory store through the plugin's sessionRpc command:
// MEMORY.md stats, the writable own root, plugin-provided read-only stores,
// and one row per topic file with a simple inline preview.

interface HostApi {
  sessionRpc(sessionId: string, op: string, params?: unknown): Promise<unknown>
  registerPanel(
    panelId: string,
    mount: (container: HTMLElement, context: PanelContext) => void | (() => void) | Promise<void | (() => void)>,
  ): () => void
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
}

interface PanelContext {
  sessionId: string
  cwd?: string
  services?: {
    translate?(key: string, params?: Record<string, string | number>): string
  }
}

function localeIsZh(): boolean {
  return typeof navigator !== 'undefined' && (navigator.language ?? '').toLowerCase().startsWith('zh')
}

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string

/** Resolve panel-chrome strings through the host translator, falling back to
 *  the bundled English copy when the host has no translator (or the key is
 *  missing). Params are interpolated for the fallback too. */
function makeT(services?: PanelContext['services']): Translate {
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

interface MemoryFileEntry {
  filename: string
  path: string
  source: string
  bytes: number
  mtimeMs: number
  description: string | null
  memoryType: string | null
}

interface MemoryStoreSnapshot {
  ownDir: string
  externalStores: Array<{ id: string; title: unknown; dir: string }>
  index: { path: string; bytes: number; lines: number; truncated: boolean; mtimeMs: number } | null
  files: MemoryFileEntry[]
}

interface MemoryFileResponse {
  source: string
  name: string
  content: string
  truncated: boolean
  bytes: number
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function titleText(title: unknown, fallback: string): string {
  if (typeof title === 'string') return title
  if (title && typeof title === 'object') {
    const rec = title as Record<string, unknown>
    const preferred = localeIsZh() ? rec.zh : rec.en
    if (typeof preferred === 'string' && preferred !== '') return preferred
    if (typeof rec.en === 'string' && rec.en !== '') return rec.en
    if (typeof rec.zh === 'string' && rec.zh !== '') return rec.zh
  }
  return fallback
}

async function rpc<T>(host: HostApi, sessionId: string, op: string, params?: unknown): Promise<T> {
  const data = await host.sessionRpc(sessionId, op, params)
  if (data && typeof data === 'object' && 'error' in data) {
    throw new Error(String((data as { error: unknown }).error))
  }
  return data as T
}

export default {
  activate(host: HostApi): () => void {
    const disposePanel = host.registerPanel('memory', (container, context) => {
      let disposed = false
      let snapshot: MemoryStoreSnapshot | null = null
      const t = makeT(context.services)

      const root = el('div')
      root.className = 'memory-store'
      root.style.display = 'flex'
      root.style.flexDirection = 'column'
      root.style.gap = '10px'
      container.replaceChildren(root)

      const header = el('div')
      header.style.display = 'flex'
      header.style.alignItems = 'center'
      header.style.justifyContent = 'space-between'
      const title = el('strong', t('memory.title', 'Memory'))
      const refresh = el('button', t('memory.refresh', 'Refresh'))
      refresh.type = 'button'
      refresh.className = 'btn btn-sm'
      header.append(title, refresh)
      root.append(header)

      const status = el('div')
      status.style.opacity = '0.75'
      root.append(status)

      const body = el('div')
      body.style.display = 'flex'
      body.style.flexDirection = 'column'
      body.style.gap = '8px'
      root.append(body)

      const preview = el('pre')
      preview.style.whiteSpace = 'pre-wrap'
      preview.style.wordBreak = 'break-word'
      preview.style.maxHeight = '40vh'
      preview.style.overflow = 'auto'
      preview.style.padding = '8px'
      preview.style.display = 'none'
      root.append(preview)

      const rowButton = (label: string, detail: string, onClick: () => void): HTMLButtonElement => {
        const button = el('button')
        button.type = 'button'
        button.className = 'memory-row'
        button.style.display = 'flex'
        button.style.justifyContent = 'space-between'
        button.style.gap = '8px'
        button.style.width = '100%'
        button.style.padding = '6px 8px'
        button.style.textAlign = 'left'
        button.style.cursor = 'pointer'
        button.style.background = 'transparent'
        button.append(el('span', label), el('span', detail))
        button.addEventListener('click', onClick)
        return button
      }

      const render = (): void => {
        if (disposed) return
        body.replaceChildren()
        if (!snapshot) return
        const paths = el('div')
        paths.style.display = 'flex'
        paths.style.flexDirection = 'column'
        paths.style.gap = '2px'
        paths.append(el('code', snapshot.ownDir))
        for (const store of snapshot.externalStores) {
          const row = el('div')
          row.append(el('span', `${titleText(store.title, store.id)} `), el('code', store.dir))
          paths.append(row)
        }
        body.append(paths)

        const index = snapshot.index
        body.append(
          el(
            'div',
            index
              ? `${t('memory.indexStats', 'MEMORY.md — {lines} lines · {bytes}', {
                  lines: index.lines,
                  bytes: formatBytes(index.bytes),
                })}${index.truncated ? ` (${t('memory.truncated', 'truncated')})` : ''}`
              : t('memory.indexMissing', 'MEMORY.md — missing'),
          ),
        )

        if (snapshot.files.length === 0) {
          body.append(el('div', t('memory.noFiles', 'No memory files.')))
          return
        }
        for (const file of snapshot.files) {
          const parts = [file.filename]
          if (file.description) parts.push(file.description)
          body.append(
            rowButton(
              parts.join(' — '),
              `${file.memoryType ?? file.source} · ${formatBytes(file.bytes)}`,
              () => {
                preview.style.display = 'block'
                preview.textContent = t('memory.loading', 'Loading…')
                void rpc<MemoryFileResponse | null>(host, context.sessionId, 'file', {
                  source: file.source,
                  name: file.filename,
                }).then((fileResponse) => {
                  if (disposed) return
                  if (!fileResponse) {
                    preview.textContent = t('memory.fileNotFound', 'File not found.')
                    return
                  }
                  preview.textContent = fileResponse.truncated
                    ? `${fileResponse.content}\n\n(${t('memory.truncated', 'truncated')} — ${formatBytes(fileResponse.bytes)})`
                    : fileResponse.content
                }).catch((err: unknown) => {
                  if (disposed) return
                  preview.textContent = err instanceof Error ? err.message : String(err)
                })
              },
            ),
          )
        }
      }

      const load = (): void => {
        status.textContent = t('memory.loading', 'Loading…')
        void rpc<MemoryStoreSnapshot>(host, context.sessionId, 'audit').then((next) => {
          if (disposed) return
          snapshot = next
          status.textContent = ''
          render()
        }).catch((err: unknown) => {
          if (disposed) return
          status.textContent = err instanceof Error ? err.message : String(err)
        })
      }

      refresh.addEventListener('click', load)
      load()

      return () => {
        disposed = true
        container.replaceChildren()
      }
    })

    return () => {
      disposePanel()
    }
  },
}
