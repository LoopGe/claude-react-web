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

interface SqlView {
  trace_id: string
  columns: string[]
  rows: Array<Record<string, string | number | null>>
  row_count: number
  truncated: boolean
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
const SQL_DISPLAY_ROWS = 200

const STYLE = `
.at-root { display:flex; flex-direction:column; gap:10px; height:100%; padding:10px; color:var(--fg); font-size:var(--fs-sm); overflow:auto; }
.at-header { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.at-title { font-weight:600; }
.at-row { display:flex; gap:6px; align-items:center; }
.at-row input, .at-row textarea { flex:1; min-width:0; background:var(--bg-elev); color:var(--fg); border:1px solid var(--border); border-radius:var(--radius-sm); padding:5px 7px; font:inherit; }
.at-row textarea { min-height:64px; resize:vertical; font-family:var(--mono); font-size:var(--fs-xs); }
.at-btn { background:var(--bg-elev); color:var(--fg); border:1px solid var(--border); border-radius:var(--radius-sm); padding:4px 9px; cursor:pointer; font:inherit; }
.at-btn:hover { background:var(--btn-hover-bg); }
.at-btn:disabled { opacity:.5; cursor:default; }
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
.at-sql-result { max-height:240px; overflow:auto; border:1px solid var(--border); border-radius:var(--radius-sm); }
.at-sql-result table { border-collapse:collapse; width:100%; font-family:var(--mono); font-size:var(--fs-xs); }
.at-sql-result th, .at-sql-result td { border-bottom:1px solid var(--border); padding:3px 6px; text-align:left; white-space:nowrap; }
.at-iframe-wrap:empty { display:none; }
.at-iframe-wrap iframe { width:100%; height:420px; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--bg-elev); }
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

export default {
  activate(host: PluginClientHostApi) {
    const dispose = host.registerPanel('trace', (container, ctx) => {
      const root = h('div', 'at-root')
      const style = h('style')
      style.textContent = STYLE
      root.append(style)

      const header = h('div', 'at-header')
      header.append(h('span', 'at-title', 'Android Trace'), h('button', 'at-btn at-refresh', 'Refresh'))

      const statusLine = h('div', 'at-status', 'Loading…')

      const openRow = h('div', 'at-row')
      const pathInput = h('input', 'at-path')
      pathInput.placeholder = `trace path relative to ${ctx.cwd ?? 'the session cwd'}`
      const openBtn = h('button', 'at-btn at-open', 'Open')
      openRow.append(pathInput, openBtn)

      const summaryBox = h('div', 'at-summary')
      const sourcesBox = h('div', 'at-sources')

      const activity = h('details', 'at-activity')
      const activitySummary = h('summary', undefined, 'Android Trace activity')
      const activityList = h('ol')
      activity.append(activitySummary, activityList)

      const sqlBox = h('div')
      sqlBox.append(h('div', 'at-section-title', 'PerfettoSQL'))
      const sqlRow = h('div', 'at-row')
      const sqlInput = h('textarea', 'at-sql')
      sqlInput.placeholder = 'select * from slice limit 20'
      const runBtn = h('button', 'at-btn at-run', 'Run')
      sqlRow.append(sqlInput, runBtn)
      const sqlResult = h('div', 'at-sql-result')
      sqlBox.append(sqlRow, sqlResult)

      // Perfetto UI iframe spike: lazy-loaded remote page, PING/PONG handshake,
      // user-picked trace streamed into the embedded page (never uploaded).
      const embedBox = h('div', 'at-embed-box')
      embedBox.append(h('div', 'at-section-title', 'Perfetto timeline (spike)'))
      const embedRow = h('div', 'at-row')
      const embedBtn = h('button', 'at-btn at-embed', 'Open Perfetto UI')
      const fileInput = h('input', 'at-file')
      fileInput.type = 'file'
      fileInput.accept = '.perfetto-trace,.pftrace,.trace,.json,application/octet-stream'
      fileInput.disabled = true
      embedRow.append(embedBtn, fileInput)
      const embedNote = h(
        'div',
        'at-status',
        'Spike: ui.perfetto.dev is a remote page (requires network). Trace bytes stay in the embedded page context; the plugin does not upload them.',
      )
      const iframeWrap = h('div', 'at-iframe-wrap')
      embedBox.append(embedRow, embedNote, iframeWrap)

      const footer = h('div', 'at-footer')
      const closeBtn = h('button', 'at-btn at-close', 'Close trace')
      footer.append(closeBtn)

      root.append(header, statusLine, openRow, summaryBox, sourcesBox, activity, sqlBox, embedBox, footer)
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
              embedNote.textContent = 'Perfetto UI ready. Pick a trace file to view it in the embedded timeline.'
            })
            .catch((err: unknown) => {
              if (closed) return
              embedNote.textContent = `Perfetto UI handshake failed: ${messageOf(err)}`
            })
        })
        frame.src = PERFETTO_URL
        iframeWrap.append(frame)
        iframe = frame
        embedBtn.disabled = true
        embedNote.textContent = 'Connecting to ui.perfetto.dev…'
      }

      embedBtn.addEventListener('click', startEmbed)
      fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0]
        if (!file) return
        if (!embedReady || !iframe?.contentWindow) {
          showError('Perfetto UI is not ready yet', false)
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
        runBtn.disabled = true
        closeBtn.hidden = true
        summaryBox.replaceChildren()
        sourcesBox.replaceChildren()
        sqlResult.replaceChildren()
        showStatus('No active trace. Open a trace relative to the session cwd.')
      }

      function renderActive(view: TraceSummaryView, sources: DataSourcesView) {
        runBtn.disabled = false
        closeBtn.hidden = false
        showStatus(`Trace ${view.trace_id}`)

        const cards = h('div', 'at-cards')
        const card = (label: string, value: string) => {
          const box = h('div', 'at-card')
          box.append(h('div', 'at-card-label', label), h('div', 'at-card-value', value))
          return box
        }
        const summary = view.summary
        cards.append(
          card('platform', summary.platform),
          card('duration', formatDuration(summary.durationNs)),
          card('processes', String(summary.processCount)),
          card('threads', String(summary.threadCount)),
        )
        summaryBox.replaceChildren(cards)

        const badges = h('div', 'at-badges')
        for (const key of SOURCE_KEYS) {
          const source = sources.data_sources[key]
          const label = source?.available ? `${key} ${source.count}` : `${key} unavailable`
          const badge = h('span', 'at-badge', label)
          badge.dataset.available = String(!!source?.available)
          if (source?.reason) badge.title = source.reason
          badges.append(badge)
        }
        sourcesBox.replaceChildren(h('div', 'at-section-title', 'Data sources'), badges)
      }

      function renderActivity(entries: ActivityEntry[]) {
        activityList.replaceChildren()
        for (const entry of entries.slice(-30).reverse()) {
          const item = h(
            'li',
            undefined,
            `${entry.tool} · ${entry.durationMs} ms · ${entry.resultSummary || (entry.ok ? 'ok' : 'failed')}`,
          )
          item.dataset.ok = String(entry.ok)
          item.title = entry.argsSummary
          activityList.append(item)
        }
        if (entries.length === 0) activityList.append(h('li', undefined, 'No tool calls yet.'))
      }

      function renderSql(view: SqlView) {
        sqlResult.replaceChildren()
        if (view.rows.length === 0) {
          sqlResult.append(h('div', 'at-status', '0 rows'))
          return
        }
        const table = h('table')
        const head = h('tr')
        for (const column of view.columns) head.append(h('th', undefined, column))
        const thead = h('thead')
        thead.append(head)
        const tbody = h('tbody')
        for (const row of view.rows.slice(0, SQL_DISPLAY_ROWS)) {
          const tr = h('tr')
          for (const column of view.columns) {
            const value = row[column]
            tr.append(h('td', undefined, value === null ? 'NULL' : String(value)))
          }
          tbody.append(tr)
        }
        table.append(thead, tbody)
        sqlResult.append(table)
        if (view.truncated || view.rows.length > SQL_DISPLAY_ROWS) {
          sqlResult.append(
            h('div', 'at-status', `showing ${Math.min(view.rows.length, SQL_DISPLAY_ROWS)} of ${view.row_count} rows`),
          )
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
          showError('Enter a trace path first', false)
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

      runBtn.addEventListener('click', async () => {
        const sql = sqlInput.value.trim()
        if (!sql) return
        try {
          const view = (await rpc('sql', { sql, limit: 500 })) as SqlView
          if (closed) return
          renderSql(view)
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

      runBtn.disabled = true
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