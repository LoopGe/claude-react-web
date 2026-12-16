import type { PluginClientHostApi } from '@claude-react-web/plugin-api'
import type { ActivityEntry, PanelStatus } from './rpc-types.js'

const STYLE = `
.cua-root { display:flex; flex-direction:column; gap:10px; height:100%; padding:10px; color:var(--fg); font-size:var(--fs-sm); overflow:auto; }
.cua-header { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.cua-title { font-weight:600; }
.cua-safety { color:var(--fg-muted); font-size:var(--fs-xs); border:1px solid var(--border); border-radius:var(--radius-sm); padding:6px 8px; background:var(--bg-elev); }
.cua-status { color:var(--fg-muted); min-height:1.2em; overflow-wrap:anywhere; }
.cua-status[data-kind=warn] { color:var(--warn-text); }
.cua-status[data-kind=error] { color:var(--danger-text); }
.cua-target { color:var(--fg); overflow-wrap:anywhere; }
.cua-section-title { font-weight:600; margin-top:2px; }
.cua-preview-box { display:flex; flex-direction:column; gap:6px; }
.cua-preview { display:block; width:100%; height:auto; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--bg-elev); }
.cua-caption { color:var(--fg-muted); font-size:var(--fs-xs); }
.cua-empty { color:var(--fg-muted); }
.cua-activity ol { margin:4px 0 0; padding-left:18px; }
.cua-activity li { margin:2px 0; color:var(--fg-muted); overflow-wrap:anywhere; }
.cua-activity li[data-ok=false] { color:var(--danger-text); }
`

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default {
  activate(host: PluginClientHostApi) {
    const dispose = host.registerPanel('computer-use', (container, ctx) => {
      const t = (key: string, fallback: string, params?: Record<string, string | number>): string => {
        const translated = ctx.services?.translate?.(key, params)
        const template = translated && translated !== key ? translated : fallback
        if (!params) return template
        return template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name: string) => {
          const value = params[name]
          return value === undefined ? match : String(value)
        })
      }

      const root = h('div', 'cua-root')
      const style = h('style')
      style.textContent = STYLE
      root.append(style)

      const header = h('div', 'cua-header')
      header.append(
        h('span', 'cua-title', t('cua.title', 'Computer Use')),
        h('button', 'btn btn-sm cua-refresh', t('cua.refresh', 'Refresh')),
      )

      const safety = h(
        'div',
        'cua-safety',
        t(
          'cua.safety',
          'Actions drive the foreground mouse and keyboard and move the pointer. Elevated or secure windows are refused.',
        ),
      )
      const statusLine = h('div', 'cua-status')
      const targetLine = h('div', 'cua-target')

      const previewBox = h('div', 'cua-preview-box')
      const previewTitle = h('div', 'cua-section-title', t('cua.preview', 'Latest screenshot'))
      const previewImage = h('img', 'cua-preview')
      previewImage.alt = t('cua.previewAlt', 'Latest window screenshot')
      const previewCaption = h('div', 'cua-caption')
      previewBox.append(previewTitle, previewImage, previewCaption)
      previewBox.hidden = true

      const previewEmpty = h('div', 'cua-empty', t('cua.noPreview', 'No screenshot yet.'))
      previewEmpty.hidden = true

      const activitySection = h('div', 'cua-activity')
      const activityTitle = h('div', 'cua-section-title', t('cua.activity', 'Computer Use activity'))
      const activityList = h('ol')
      activitySection.append(activityTitle, activityList)

      root.append(header, safety, statusLine, targetLine, previewBox, previewEmpty, activitySection)
      container.append(root)

      let closed = false
      let refreshing = false

      function setStatus(text: string, kind?: 'warn' | 'error'): void {
        statusLine.textContent = text
        if (kind) statusLine.dataset.kind = kind
        else delete statusLine.dataset.kind
      }

      function renderActivity(entries: ActivityEntry[]): void {
        activityList.replaceChildren()
        for (const entry of entries.slice(-30).reverse()) {
          const outcome = entry.ok ? t('cua.ok', 'ok') : t('cua.failed', 'failed')
          const detail = entry.resultSummary ? ` — ${entry.resultSummary}` : ''
          const item = h('li', undefined, `${entry.tool} · ${entry.durationMs} ms · ${outcome}${detail}`)
          item.dataset.ok = String(entry.ok)
          item.title = entry.argsSummary
          activityList.append(item)
        }
        if (entries.length === 0) {
          activityList.append(h('li', undefined, t('cua.noCalls', 'No tool calls yet.')))
        }
      }

      function render(status: PanelStatus): void {
        if (!status.supported) {
          setStatus(
            status.problem ?? t('cua.helperUnsupported', 'Helper unavailable'),
            'error',
          )
        } else if (status.running && status.helper) {
          const pieces = [
            `${t('cua.helper', 'Helper')}: ${t('cua.helperRunning', 'running ({capture})', { capture: status.helper.capture })} · v${status.helper.version}`,
          ]
          if (!status.helper.interactiveDesktop) {
            pieces.push(t('cua.desktopLocked', 'Desktop was locked or not interactive at the last check.'))
          }
          setStatus(pieces.join(' · '), status.helper.interactiveDesktop ? undefined : 'warn')
        } else if (status.running) {
          setStatus(t('cua.helperRunning', 'running ({capture})', { capture: '?' }))
        } else {
          setStatus(`${t('cua.helper', 'Helper')}: ${t('cua.helperStopped', 'not started')}`)
        }

        if (status.windowId) {
          const title = status.windowTitle ? ` ${JSON.stringify(status.windowTitle)}` : ''
          const ids = [
            status.snapshotId ? `snapshot ${status.snapshotId}` : '',
            status.captureId ? `capture ${status.captureId}` : '',
          ].filter((part) => part.length > 0)
          targetLine.textContent = `${t('cua.target', 'Active window')}:${title} (${status.windowId})${ids.length > 0 ? ` · ${ids.join(' · ')}` : ''}`
        } else {
          targetLine.textContent = t(
            'cua.noTarget',
            'No active window yet. Ask the assistant to list and observe windows.',
          )
        }

        if (status.preview) {
          previewImage.src = `data:${status.preview.mimeType};base64,${status.preview.data}`
          previewCaption.textContent = `${status.captureId ?? ''} · ${status.preview.width}×${status.preview.height}`
          previewBox.hidden = false
          previewEmpty.hidden = true
        } else {
          previewBox.hidden = true
          previewImage.removeAttribute('src')
          previewEmpty.hidden = false
        }
        renderActivity(status.activity)
      }

      async function refresh(opts: { silent?: boolean } = {}): Promise<void> {
        if (closed || refreshing) return
        refreshing = true
        try {
          const status = (await host.sessionRpc(ctx.sessionId, 'status')) as PanelStatus
          if (closed) return
          render(status)
        } catch (error) {
          if (!closed && !opts.silent) setStatus(messageOf(error), 'error')
        } finally {
          refreshing = false
        }
      }

      const refreshButton = header.querySelector<HTMLButtonElement>('.cua-refresh')
      refreshButton?.addEventListener('click', () => void refresh())

      const stopPolling = host.effect(() => {
        const timer = setInterval(() => {
          if (!closed) void refresh({ silent: true })
        }, 3_000)
        return () => clearInterval(timer)
      })

      void refresh()

      return () => {
        closed = true
        stopPolling()
        root.remove()
      }
    })
    return () => dispose()
  },
  deactivate() {},
}