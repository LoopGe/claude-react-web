import type { PluginClientHostApi } from '@claude-react-web/plugin-api'
import { createPerfettoHandshake, type PerfettoHandshake } from './perfetto-embed.js'

// Plain-DOM panel: no React, no bundler-shared component library. Every piece
// of state comes from the client-safe session RPC route; the panel never
// talks to arbitrary session endpoints.

const PERFETTO_ORIGIN = 'https://ui.perfetto.dev'
const PERFETTO_URL = `${PERFETTO_ORIGIN}/#!/?mode=embedded`

interface TraceStatus {
  session_id: string
  active_trace_id: string | null
  loaded: number
}

interface TraceSummary {
  platform: string
  durationNs: number
  processCount: number
  threadCount: number
  androidBuildFingerprint?: string
}

interface TraceSummaryView {
  trace_id: string
  path: string
  summary: TraceSummary
}

interface DataSourceStatus {
  available: boolean
  count: number
  reason?: string
}

interface DataSourcesView {
  trace_id: string
  data_sources: Record<string, DataSourceStatus>
}

interface ActivityEntry {
  tool: string
  argsSummary: string
  durationMs: number
  ok: boolean
  resultSummary: string
  traceId?: string
  ts: number
}

const SOURCE_KEYS = ['startup', 'frames', 'binder', 'gc'] as const
const SOURCE_COPY: Record<(typeof SOURCE_KEYS)[number], { key: string; fallback: string }> = {
  startup: { key: 'trace.source.startup', fallback: 'startup' },
  frames: { key: 'trace.source.frames', fallback: 'frames' },
  binder: { key: 'trace.source.binder', fallback: 'binder' },
  gc: { key: 'trace.source.gc', fallback: 'gc' },
}

const STYLE = `
.at-root { display:flex; flex-direction:column; gap:10px; height:100%; padding:10px; color:var(--fg); font-size:var(--fs-sm); overflow:auto; }
.at-header { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.at-title { font-weight:600; }
.at-row { display:flex; gap:6px; align-items:center; }
.at-row input { flex:1; min-width:0; background:var(--bg-elev); color:var(--fg); border:1px solid var(--border); border-radius:var(--radius-sm); padding:5px 7px; font:inherit; }
.at-pick { display:inline-flex; align-items:center; gap:6px; }
.at-file-name { color:var(--fg-muted); font-size:var(--fs-xs); min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.at-status { color:var(--fg-muted); min-height:1.2em; }
.at-status[data-kind=error] { color:var(--danger-text); }
.at-cards { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:6px; }
.at-card { background:var(--bg-elev); border:1px solid var(--border); border-radius:var(--radius-sm); padding:6px 8px; }
.at-card-label { color:var(--fg-muted); font-size:var(--fs-xs); }
.at-card-value { font-weight:600; overflow-wrap:anywhere; }
.at-badges { display:flex; flex-wrap:wrap; gap:5px; }
.at-badge { border:1px solid var(--border); border-radius:var(--radius-pill); padding:2px 7px; font-size:var(--fs-xs); }
.at-badge[data-available=true] { color:var(--ok-text); border-color:var(--ok); }
.at-badge[data-available=false] { color:var(--fg-muted); }
.at-section-title { font-weight:600; margin-top:4px; }
.at-activity ol { margin:4px 0 0; padding-left:18px; }
.at-activity li { margin:2px 0; color:var(--fg-muted); overflow-wrap:anywhere; }
.at-activity li[data-ok=false] { color:var(--danger-text); }
.at-iframe-wrap:empty { display:none; }
.at-iframe-wrap iframe { width:100%; height:60vh; min-height:360px; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--bg-elev); }
.at-root.at-focus { overflow:hidden; }
.at-root.at-focus > .at-embed-box { display:flex; flex-direction:column; gap:6px; flex:1; min-height:0; }
.at-root.at-focus > :not(.at-embed-box) { display:none; }
.at-root.at-focus .at-iframe-wrap { flex:1; min-height:0; }
.at-root.at-focus .at-iframe-wrap iframe { height:calc(100vh - 160px); min-height:420px; border:0; border-radius:0; }
.at-root.at-focus .at-embed-box > .at-status { display:none; }
.at-footer { display:flex; justify-content:flex-end; }
`

function h<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function formatDuration(ns: number): string {
  if (!Number.isFinite(ns) || ns <= 0) return '0 ns'
  if (ns >= 1e9) return `${(ns / 1e9).toFixed(2)} s`
  if (ns >= 1e6) return `${(ns / 1e6).toFixed(2)} ms`
  if (ns >= 1e3) return `${(ns / 1e3).toFixed(1)} µs`
  return `${ns} ns`
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The composer's paperclip glyph, rebuilt with DOM APIs so the plugin bundle
 *  stays React-free. */
function paperclipIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute(
    'd',
    'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48',
  )
  svg.append(path)
  return svg
}

export default {
  activate(host: PluginClientHostApi) {
    const dispose = host.registerPanel('trace', (container, ctx) => {
      // Host-injected translator (plugin-panel namespace) with the plugin's
      // own English strings as the fallback for older hosts.
      const t = (key: string, fallback: string, params?: Record<string, string | number>): string => {
        const translated = ctx.services?.translate?.(key, params)
        const template = translated && translated !== key ? translated : fallback
        if (!params) return template
        return template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name: string) => {
          const value = params[name]
          return value === undefined ? match : String(value)
        })
      }

      const root = h('div', 'at-root')
      const style = h('style')
      style.textContent = STYLE
      root.append(style)

      const header = h('div', 'at-header')
      header.append(
        h('span', 'at-title', 'Android Trace'),
        h('button', 'btn btn-sm at-refresh', t('trace.refresh', 'Refresh')),
      )

      const statusLine = h('div', 'at-status', t('trace.loading', 'Loading…'))

      const openRow = h('div', 'at-row')
      const pathInput = h('input', 'at-path')
      pathInput.placeholder = t('trace.pathPlaceholder', 'trace path relative to {cwd}', {
        cwd: ctx.cwd ?? 'the session cwd',
      })
      const openBtn = h('button', 'btn btn-sm at-open', t('trace.open', 'Open'))
      openRow.append(pathInput, openBtn)

      const summaryBox = h('div', 'at-summary')
      const sourcesBox = h('div', 'at-sources')

      const activity = h('details', 'at-activity')
      const activitySummary = h('summary', undefined, t('trace.activity', 'Android Trace activity'))
      const activityList = h('ol')
      activity.append(activitySummary, activityList)

      // Perfetto UI iframe spike: lazy-loaded remote page, PING/PONG handshake,
      // user-picked trace streamed into the embedded page (never uploaded).
      // The official UI's own command bar is the SQL entry point (`:`), so the
      // panel does not duplicate a query input.
      const embedBox = h('div', 'at-embed-box')
      embedBox.append(h('div', 'at-section-title', t('trace.timeline', 'Perfetto timeline (spike)')))
      const embedRow = h('div', 'at-row')
      const embedBtn = h('button', 'btn btn-sm at-embed', t('trace.openPerfetto', 'Open Perfetto UI'))
      const expandBtn = h('button', 'btn btn-sm at-expand', t('trace.expand', 'Expand'))
      expandBtn.hidden = true
      const fileInput = h('input', 'at-file')
      fileInput.type = 'file'
      fileInput.accept = '.perfetto-trace,.pftrace,.trace,.json,application/octet-stream'
      fileInput.disabled = true
      fileInput.style.display = 'none'
      const pickBtn = h('button', 'btn btn-sm at-pick')
      pickBtn.append(paperclipIcon(), h('span', undefined, t('trace.chooseFile', 'Choose trace file')))
      pickBtn.title = t('trace.chooseFileTitle', 'Choose a trace file for the embedded Perfetto UI')
      pickBtn.disabled = true
      const fileName = h('span', 'at-file-name', t('trace.noFile', 'No trace file selected'))
      embedRow.append(embedBtn, expandBtn, pickBtn, fileName)
      const embedNote = h(
        'div',
        'at-status',
        t(
          'trace.spikeNote',
          "Spike: ui.perfetto.dev is a remote page (requires network). Use its search bar with ':' for SQL. Trace bytes stay in the embedded page context; the plugin does not upload them.",
        ),
      )
      const iframeWrap = h('div', 'at-iframe-wrap')
      embedBox.append(embedRow, embedNote, iframeWrap, fileInput)

      const footer = h('div', 'at-footer')
      const closeBtn = h('button', 'btn btn-sm at-close', t('trace.close', 'Close trace'))
      footer.append(closeBtn)

      root.append(header, statusLine, openRow, summaryBox, sourcesBox, activity, embedBox, footer)
      container.append(root)

      let closed = false
      let refreshing = false

      const rpc = (op: string, params?: unknown) => host.sessionRpc(ctx.sessionId, op, params)

      let iframe: HTMLIFrameElement | null = null
      let handshake: PerfettoHandshake | null = null
      let embedReady = false

      const onEmbedMessage = (event: MessageEvent) => {
        if (iframe && event.source !== iframe.contentWindow) return
        handshake?.onMessage(event.data)
      }
      const stopEmbedListener = host.effect(() => {
        window.addEventListener('message', onEmbedMessage)
        return () => window.removeEventListener('message', onEmbedMessage)
      })

      function startEmbed() {
        if (iframe) return
        const frame = h('iframe', 'at-iframe')
        frame.title = 'Perfetto UI'
        frame.addEventListener('load', () => {
          handshake?.stop()
          handshake = createPerfettoHandshake({
            post: (message) => frame.contentWindow?.postMessage(message, PERFETTO_ORIGIN),
          })
          handshake.promise
            .then(() => {
              if (closed) return
              embedReady = true
              fileInput.disabled = false
              pickBtn.disabled = false
              embedNote.textContent = t(
                'trace.ready',
                'Perfetto UI ready. Pick a trace file to view it in the embedded timeline.',
              )
            })
            .catch((err: unknown) => {
              if (closed) return
              embedNote.textContent = t('trace.handshakeFailed', 'Perfetto UI handshake failed: {message}', {
                message: messageOf(err),
              })
            })
        })
        frame.src = PERFETTO_URL
        iframeWrap.append(frame)
        iframe = frame
        embedBtn.disabled = true
        expandBtn.hidden = false
        embedNote.textContent = t('trace.connecting', 'Connecting to ui.perfetto.dev…')
      }

      embedBtn.addEventListener('click', startEmbed)
      expandBtn.addEventListener('click', () => {
        const focused = root.classList.toggle('at-focus')
        expandBtn.textContent = focused
          ? t('trace.exitFullScreen', 'Exit full screen')
          : t('trace.expand', 'Expand')
      })
      pickBtn.addEventListener('click', () => fileInput.click())
      fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0]
        if (!file) return
        fileName.textContent = file.name
        if (!embedReady || !iframe?.contentWindow) {
          showError(t('trace.notReady', 'Perfetto UI is not ready yet'), false)
          return
        }
        const stream = file.stream()
        iframe.contentWindow.postMessage(
          { perfetto: { stream, title: file.name } },
          PERFETTO_ORIGIN,
          [stream] as Transferable[],
        )
      })

      function showError(message: string, notify = true) {
        statusLine.textContent = message
        statusLine.dataset.kind = 'error'
        if (notify) ctx.services?.notify?.('error', message)
      }

      function showStatus(message: string) {
        statusLine.textContent = message
        delete statusLine.dataset.kind
      }

      function renderInactive() {
        closeBtn.hidden = true
        summaryBox.replaceChildren()
        sourcesBox.replaceChildren()
        showStatus(t('trace.noActive', 'No active trace. Open a trace relative to the session cwd.'))
      }

      function renderActive(view: TraceSummaryView, sources: DataSourcesView) {
        closeBtn.hidden = false
        showStatus(t('trace.traceId', 'Trace {id}', { id: view.trace_id }))

        const cards = h('div', 'at-cards')
        const card = (label: string, value: string) => {
          const box = h('div', 'at-card')
          box.append(h('div', 'at-card-label', label), h('div', 'at-card-value', value))
          return box
        }
        const summary = view.summary
        cards.append(
          card(t('trace.card.platform', 'platform'), summary.platform),
          card(t('trace.card.duration', 'duration'), formatDuration(summary.durationNs)),
          card(t('trace.card.processes', 'processes'), String(summary.processCount)),
          card(t('trace.card.threads', 'threads'), String(summary.threadCount)),
        )
        summaryBox.replaceChildren(cards)

        const badges = h('div', 'at-badges')
        for (const key of SOURCE_KEYS) {
          const source = sources.data_sources[key]
          const copy = SOURCE_COPY[key]
          const sourceLabel = t(copy.key, copy.fallback)
          const label = source?.available
            ? `${sourceLabel} ${source.count}`
            : t('trace.source.unavailable', '{source} unavailable', { source: sourceLabel })
          const badge = h('span', 'at-badge', label)
          badge.dataset.available = String(!!source?.available)
          if (source?.reason) badge.title = source.reason
          badges.append(badge)
        }
        sourcesBox.replaceChildren(h('div', 'at-section-title', t('trace.dataSources', 'Data sources')), badges)
      }

      function renderActivity(entries: ActivityEntry[]) {
        activityList.replaceChildren()
        for (const entry of entries.slice(-30).reverse()) {
          const outcome = entry.ok
            ? t('trace.activity.ok', 'ok')
            : t('trace.activity.failed', 'failed')
          const item = h(
            'li',
            undefined,
            `${entry.tool} · ${entry.durationMs} ms · ${entry.resultSummary || outcome}`,
          )
          item.dataset.ok = String(entry.ok)
          item.title = entry.argsSummary
          activityList.append(item)
        }
        if (entries.length === 0) {
          activityList.append(h('li', undefined, t('trace.noCalls', 'No tool calls yet.')))
        }
      }

      async function refresh(opts: { silent?: boolean } = {}) {
        if (closed || refreshing) return
        refreshing = true
        try {
          const status = (await rpc('status')) as TraceStatus
          if (closed) return
          if (!status.active_trace_id) {
            renderInactive()
          } else {
            const [summary, sources, entries] = await Promise.all([
              rpc('summary') as Promise<TraceSummaryView>,
              rpc('dataSources') as Promise<DataSourcesView>,
              rpc('activity') as Promise<ActivityEntry[]>,
            ])
            if (closed) return
            renderActive(summary, sources)
            renderActivity(entries)
          }
        } catch (err) {
          if (!closed && !opts.silent) showError(messageOf(err))
        } finally {
          refreshing = false
        }
      }

      const refreshBtn = header.querySelector<HTMLButtonElement>('.at-refresh')
      refreshBtn?.addEventListener('click', () => void refresh())

      openBtn.addEventListener('click', async () => {
        const path = pathInput.value.trim()
        if (!path) {
          showError(t('trace.enterPath', 'Enter a trace path first'), false)
          return
        }
        try {
          await rpc('open', { path })
          pathInput.value = ''
          await refresh()
        } catch (err) {
          showError(messageOf(err))
        }
      })

      closeBtn.addEventListener('click', async () => {
        try {
          await rpc('close')
          await refresh()
        } catch (err) {
          showError(messageOf(err))
        }
      })

      // Poll for traces the agent opened in the background. The timer is an
      // activation effect AND is stopped on panel unmount.
      const stopPolling = host.effect(() => {
        const timer = setInterval(() => {
          if (!closed) void refresh({ silent: true })
        }, 5_000)
        return () => clearInterval(timer)
      })

      closeBtn.hidden = true
      void refresh()

      return () => {
        closed = true
        stopPolling()
        stopEmbedListener()
        handshake?.stop()
        handshake = null
        iframe?.remove()
        iframe = null
        root.remove()
      }
    })
    return () => dispose()
  },
  deactivate() {},
}