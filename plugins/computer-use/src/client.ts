import type {
  PluginClientHostApi,
  PluginPanelContext,
  PluginPanelServices,
} from '@claude-react-web/plugin-api'
import { messageOf } from './command-utils.js'
import type {
  ActivityEntry,
  AppGrantView,
  AuditAction,
  AuditEntry,
  CapabilityDiagnostic,
  PanelStatus,
  PanelStreamState,
  PanelStreamStatus,
  PermissionStateView,
  ScreenStreamView,
  SessionAppView,
  WatchRuleView,
} from './rpc-types.js'

const STYLE = `
.cua-root { display:flex; flex-direction:column; gap:10px; height:100%; padding:10px; color:var(--fg); font-size:var(--fs-sm); overflow:auto; }
.cua-root [hidden] { display:none !important; }
.cua-header { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.cua-title { font-weight:600; }
.cua-safety { color:var(--fg-muted); font-size:var(--fs-xs); border:1px solid var(--border); border-radius:var(--radius-sm); padding:6px 8px; background:var(--bg-elev); }
.cua-status { color:var(--fg-muted); min-height:1.2em; overflow-wrap:anywhere; }
.cua-status[data-kind=warn] { color:var(--warn-text); }
.cua-status[data-kind=error] { color:var(--danger-text); }
.cua-target { color:var(--fg); overflow-wrap:anywhere; }
.cua-device-info { display:flex; flex-direction:column; gap:2px; color:var(--fg-muted); font-size:var(--fs-xs); overflow-wrap:anywhere; }
.cua-section { display:flex; flex-direction:column; gap:6px; }
.cua-section-title { font-weight:600; margin-top:2px; }
.cua-list { display:flex; flex-direction:column; gap:6px; }
.cua-row { display:flex; align-items:center; gap:10px; padding:7px 8px; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--bg-elev); }
.cua-row-main { display:flex; flex-direction:column; gap:2px; min-width:0; flex:1; }
.cua-row-name { color:var(--fg); font-weight:600; overflow-wrap:anywhere; }
.cua-row-path { color:var(--fg-muted); font-size:var(--fs-xs); overflow-wrap:anywhere; }
.cua-badge { border:1px solid var(--border); border-radius:var(--radius-pill); padding:1px 7px; font-size:var(--fs-xs); color:var(--fg-muted); white-space:nowrap; }
.cua-badge[data-always=true] { color:var(--ok-text); border-color:var(--ok); }
.cua-preview-box { display:flex; flex-direction:column; gap:6px; }
.cua-preview { display:block; width:100%; height:auto; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--bg-elev); }
.cua-caption { color:var(--fg-muted); font-size:var(--fs-xs); }
.cua-empty { color:var(--fg-muted); }
.cua-activity ol { margin:4px 0 0; padding-left:18px; }
.cua-activity li { margin:2px 0; color:var(--fg-muted); overflow-wrap:anywhere; }
.cua-activity li[data-ok=false] { color:var(--danger-text); }
.cua-diag-list { display:flex; flex-direction:column; gap:3px; }
.cua-diag { display:flex; gap:6px; flex-wrap:wrap; font-size:var(--fs-xs); color:var(--fg-muted); overflow-wrap:anywhere; }
.cua-diag-name { font-weight:600; }
.cua-diag[data-state=ready] .cua-diag-state { color:var(--ok-text); }
.cua-diag[data-state=degraded] .cua-diag-state { color:var(--warn-text); }
.cua-diag[data-state=unavailable] .cua-diag-state { color:var(--danger-text); }
.cua-rules-toolbar { display:flex; align-items:center; gap:6px; }
.cua-stream-controls { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.cua-stream-confirm { display:flex; flex-direction:column; gap:6px; padding:7px 8px; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--bg-elev); }
.cua-stream-confirm-actions { display:flex; align-items:center; gap:6px; }
.cua-stream-status { color:var(--fg-muted); overflow-wrap:anywhere; }
.cua-stream-status[data-kind=error] { color:var(--danger-text); }
.cua-stream-view { display:flex; flex-direction:column; gap:6px; }
.cua-stream-image { display:block; width:100%; height:auto; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--bg-elev); }
`

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string

interface PanelMediaFrameMessage {
  streamId: string
  seq: number
  mimeType: string
  width: number
  height: number
  capturedAt: number
  bytes: Uint8Array
}

type WatchPanelMedia = (
  pluginId: string,
  panelId: string,
  listener: (frame: PanelMediaFrameMessage) => void,
) => () => void

const STREAM_REASON_COPY: Record<string, { key: string; fallback: string }> = {
  user: { key: 'cua.stream.reason.user', fallback: 'Stopped by you.' },
  replaced: { key: 'cua.stream.reason.replaced', fallback: 'Stopped because a new screen stream started.' },
  idle: { key: 'cua.stream.reason.idle', fallback: 'Stopped after 10 seconds without a viewer.' },
  expired: { key: 'cua.stream.reason.expired', fallback: 'Stopped after the 30-minute limit.' },
  helper_restarted: { key: 'cua.stream.reason.helperRestarted', fallback: 'Stopped because the helper restarted.' },
  desktop_locked: { key: 'cua.stream.reason.desktopLocked', fallback: 'The desktop was locked or is not interactive.' },
  monitor_changed: { key: 'cua.stream.reason.monitorChanged', fallback: 'The capture monitor changed or was disconnected.' },
  capture_failed: { key: 'cua.stream.reason.captureFailed', fallback: 'Screen capture failed.' },
  error: { key: 'cua.stream.reason.error', fallback: 'The screen stream stopped because of an error.' },
  stopped: { key: 'cua.stream.reason.stopped', fallback: 'The screen stream stopped.' },
}

function streamReasonText(reason: string, t: Translate): string {
  const copy = STREAM_REASON_COPY[reason]
  if (copy) return t(copy.key, copy.fallback)
  return t('cua.stream.reason.other', 'Stopped ({reason}).', { reason })
}

const AUDIT_ACTION_COPY: Record<AuditAction, { key: string; fallback: string }> = {
  'allow-session': { key: 'cua.audit.allowSession', fallback: 'Allowed for session' },
  'allow-always': { key: 'cua.audit.allowAlways', fallback: 'Always allowed' },
  deny: { key: 'cua.audit.deny', fallback: 'Denied' },
  'deny-always': { key: 'cua.audit.denyAlways', fallback: 'Always denied' },
  'revoke-always': { key: 'cua.audit.revokeAlways', fallback: 'Revoked always-allow' },
  'clear-denied': { key: 'cua.audit.clearDenied', fallback: 'Asking again' },
  'revoke-session': { key: 'cua.audit.revokeSession', fallback: 'Revoked session grant' },
}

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

function makeT(services?: PluginPanelServices): Translate {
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

function setLine(node: HTMLElement, text: string, kind?: 'warn' | 'error'): void {
  node.textContent = text
  if (kind) node.dataset.kind = kind
  else delete node.dataset.kind
}

function actionButton(label: string, onClick: () => void): HTMLButtonElement {
  const button = h('button', 'btn btn-sm', label)
  button.type = 'button'
  button.addEventListener('click', onClick)
  return button
}

function styleNode(): HTMLStyleElement {
  const style = h('style')
  style.textContent = STYLE
  return style
}

function auditLabel(action: AuditAction, t: Translate): string {
  const copy = AUDIT_ACTION_COPY[action]
  return copy ? t(copy.key, copy.fallback) : action
}

function formatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  try {
    return new Date(ts).toLocaleString()
  } catch {
    return ''
  }
}

function mountPanel(host: PluginClientHostApi, container: HTMLElement, ctx: PluginPanelContext): () => void {
  const t = makeT(ctx.services)
  const watchMedia = (ctx.services as { watchPanelMedia?: WatchPanelMedia } | undefined)?.watchPanelMedia

  const root = h('div', 'cua-root')
  root.append(styleNode())

  const clearOverlayButton = actionButton(t('cua.overlay.clear', 'Clear annotations'), () => void clearOverlay())
  clearOverlayButton.classList.add('cua-clear-overlay')
  clearOverlayButton.hidden = true
  const header = h('div', 'cua-header')
  header.append(
    h('span', 'cua-title', t('cua.title', 'Computer Use')),
    clearOverlayButton,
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
  const deviceInfo = h('div', 'cua-device-info')
  const displayLineEl = h('div', 'cua-display-line')
  const imeLineEl = h('div', 'cua-ime-line')
  displayLineEl.hidden = true
  imeLineEl.hidden = true
  deviceInfo.hidden = true
  deviceInfo.append(displayLineEl, imeLineEl)

  const diagnosticsSection = h('div', 'cua-section cua-diagnostics')
  const diagnosticsTitle = h('div', 'cua-section-title', t('cua.diagnostics', 'Capabilities'))
  const diagnosticsList = h('div', 'cua-diag-list')
  diagnosticsSection.append(diagnosticsTitle, diagnosticsList)

  const authSection = h('div', 'cua-section cua-auth')
  const authTitle = h('div', 'cua-section-title', t('cua.auth.sessionTitle', 'Authorized apps in this session'))
  const authStatus = h('div', 'cua-status')
  const authList = h('div', 'cua-list')
  authSection.append(authTitle, authStatus, authList)

  const rulesSection = h('div', 'cua-section cua-rules')
  const rulesTitle = h('div', 'cua-section-title', t('cua.rules.title', 'Preview rules'))
  const rulesStatus = h('div', 'cua-status')
  const addRuleButton = actionButton(t('cua.rules.watchCurrent', 'Auto-refresh current window preview'), () => void addPreviewRule())
  addRuleButton.classList.add('cua-rule-add')
  const rulesToolbar = h('div', 'cua-rules-toolbar')
  rulesToolbar.append(addRuleButton)
  const rulesList = h('div', 'cua-list')
  rulesSection.append(rulesTitle, rulesToolbar, rulesStatus, rulesList)

  const streamSection = h('section', 'cua-section cua-stream')
  const streamTitle = h('div', 'cua-section-title', t('cua.stream.title', 'Screen stream'))
  const streamTarget = h('select', 'cua-stream-target')
  streamTarget.setAttribute('aria-label', t('cua.stream.targetLabel', 'Capture target'))
  const streamFps = h('select', 'cua-stream-fps')
  streamFps.setAttribute('aria-label', t('cua.stream.fpsLabel', 'Frame rate'))
  for (const value of ['2', '4', '8']) {
    const option = h('option', undefined, t('cua.stream.fpsOption', '{fps} fps', { fps: value }))
    option.value = value
    streamFps.append(option)
  }
  streamFps.value = '4'
  const streamStartButton = actionButton(t('cua.stream.start', 'Start'), () => onStreamStartClick())
  streamStartButton.classList.add('cua-stream-start')
  const streamStopButton = actionButton(t('cua.stream.stop', 'Stop'), () => void stopScreenStream())
  streamStopButton.classList.add('cua-stream-stop')
  streamStopButton.hidden = true
  const streamControls = h('div', 'cua-stream-controls')
  streamControls.append(streamTarget, streamFps, streamStartButton, streamStopButton)

  const streamConfirm = h('div', 'cua-stream-confirm')
  streamConfirm.hidden = true
  const streamConfirmText = h(
    'div',
    'cua-stream-confirm-text',
    t(
      'cua.stream.confirm',
      'This captures the whole desktop or the selected monitor. Frames stay in memory and are sent only to this panel. You can stop at any time.',
    ),
  )
  const streamConfirmButton = actionButton(t('cua.stream.confirmStart', 'Start streaming'), () => onStreamConfirm())
  streamConfirmButton.classList.add('cua-stream-confirm-start')
  const streamCancelButton = actionButton(t('cua.stream.cancel', 'Cancel'), () => {
    streamConfirm.hidden = true
  })
  streamCancelButton.classList.add('cua-stream-cancel')
  const streamConfirmActions = h('div', 'cua-stream-confirm-actions')
  streamConfirmActions.append(streamConfirmButton, streamCancelButton)
  streamConfirm.append(streamConfirmText, streamConfirmActions)

  const streamStatusLine = h('div', 'cua-stream-status')
  const streamViewBox = h('div', 'cua-stream-view')
  streamViewBox.hidden = true
  const streamImage = h('img', 'cua-stream-image')
  streamImage.alt = t('cua.stream.imageAlt', 'Live screen stream frame')
  const streamCaption = h('div', 'cua-caption cua-stream-caption')
  streamViewBox.append(streamImage, streamCaption)
  streamSection.append(streamTitle, streamControls, streamConfirm, streamStatusLine, streamViewBox)
  streamSection.hidden = true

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

  root.append(
    header,
    safety,
    statusLine,
    targetLine,
    deviceInfo,
    diagnosticsSection,
    authSection,
    rulesSection,
    streamSection,
    previewBox,
    previewEmpty,
    activitySection,
  )
  container.append(root)

  const streamAvailable = typeof ctx.services?.watchPanelState === 'function'
  let closed = false
  let loadSeq = 0
  let lastRevision: number | null = null
  let currentStatus: PanelStatus | PanelStreamStatus | null = null
  let previewCaptureId: string | null = null
  let previewSeq = 0
  let stateEpoch = 0
  let currentStream: ScreenStreamView | null = null
  let streamStarting = false
  // A hidden side-panel slot keeps the panel mounted (display:none), so
  // `document.hidden` stays false; the root's intersection is the only signal
  // that the panel is not actually visible. Assume visible until told otherwise.
  let panelIntersecting = true
  let mediaDisposer: (() => void) | null = null
  let streamImageUrl: string | null = null
  let streamPreviousUrl: string | null = null
  let lastStreamActive = false
  let lastTargetSignature = ''

  function renderActivity(entries: ActivityEntry[]): void {
    activityList.replaceChildren()
    for (const entry of entries.slice(-30).reverse()) {
      const outcome = entry.ok ? t('cua.ok', 'ok') : t('cua.failed', 'failed')
      const detail = entry.resultSummary ? ` — ${entry.resultSummary}` : ''
      const app = entry.appName ? `${entry.appName} · ` : ''
      const item = h('li', undefined, `${app}${entry.tool} · ${entry.durationMs} ms · ${outcome}${detail}`)
      item.dataset.ok = String(entry.ok)
      item.title = entry.argsSummary
      activityList.append(item)
    }
    if (entries.length === 0) {
      activityList.append(h('li', undefined, t('cua.noCalls', 'No tool calls yet.')))
    }
  }

  function renderSessionApps(apps: SessionAppView[]): void {
    authList.replaceChildren()
    if (apps.length === 0) {
      authList.append(h('div', 'cua-empty', t('cua.auth.sessionEmpty', 'No applications are authorized in this session yet.')))
      return
    }
    for (const app of apps) {
      const row = h('div', 'cua-row cua-auth-row')
      const main = h('div', 'cua-row-main')
      main.append(h('div', 'cua-row-name', app.name))
      if (app.executablePath) main.append(h('div', 'cua-row-path', app.executablePath))
      const badge = h(
        'span',
        'cua-badge',
        app.alwaysDeny
          ? t('cua.auth.blocked', 'Blocked')
          : app.always
            ? t('cua.auth.always', 'Always')
            : t('cua.auth.sessionOnly', 'Session'),
      )
      if (app.always && !app.alwaysDeny) badge.dataset.always = 'true'
      const revoke = actionButton(t('cua.auth.revoke', 'Revoke'), () => void revokeSession(app))
      revoke.classList.add('cua-auth-revoke')
      row.append(main, badge, revoke)
      authList.append(row)
    }
  }

  const DIAG_COPY: Record<CapabilityDiagnostic['id'], [string, string]> = {
    helper: ['cua.diag.helper', 'Helper'],
    desktop: ['cua.diag.desktop', 'Desktop'],
    capture: ['cua.diag.capture', 'Capture'],
    uia: ['cua.diag.uia', 'UI Automation'],
    input: ['cua.diag.input', 'Input'],
    metadata: ['cua.diag.metadata', 'Window metadata'],
    preview: ['cua.diag.preview', 'Preview'],
    clipboard: ['cua.diag.clipboard', 'Clipboard'],
    overlay: ['cua.diag.overlay', 'Overlay'],
  }

  function renderDiagnostics(items: CapabilityDiagnostic[]): void {
    diagnosticsList.replaceChildren()
    for (const item of items) {
      const copy = DIAG_COPY[item.id]
      const row = h('div', 'cua-diag')
      row.dataset.state = item.state
      row.append(
        h('span', 'cua-diag-name', copy ? t(copy[0], copy[1]) : item.id),
        h('span', 'cua-diag-state', t(`cua.state.${item.state}`, item.state)),
      )
      if (item.detail) row.append(h('span', 'cua-diag-detail', item.detail))
      if (item.lastError) row.append(h('span', 'cua-diag-error', `${item.lastError.code}: ${item.lastError.message}`))
      diagnosticsList.append(row)
    }
  }

  function renderRules(rules: WatchRuleView[]): void {
    rulesList.replaceChildren()
    const currentWindowId = currentStatus?.windowId ?? null
    addRuleButton.disabled = !currentWindowId || !currentStatus?.supported
    if (rules.length === 0) {
      rulesList.append(h('div', 'cua-empty', t('cua.rules.empty', 'No preview rules in this session.')))
      return
    }
    for (const rule of rules) {
      const row = h('div', 'cua-row')
      const main = h('div', 'cua-row-main')
      const condition = rule.selector.where?.map((item) => `${item.field} ${item.op} ${String(item.value)}`).join(' AND') ?? ''
      main.append(
        h('div', 'cua-row-name', `${rule.id} · ${t(`cua.rules.state.${rule.state}`, rule.state)}`),
        h('div', 'cua-row-path', `${condition} · every ${rule.intervalMs} ms${rule.lastError ? ` · ${rule.lastError}` : ''}`),
      )
      const badge = h(
        'span',
        'cua-badge',
        rule.lastCaptureAt
          ? t('cua.rules.captured', 'captured {time}', { time: formatTime(rule.lastCaptureAt) })
          : t('cua.rules.waiting', 'waiting'),
      )
      row.append(main, badge)
      if (rule.state === 'active') {
        const stop = actionButton(t('cua.rules.stop', 'Stop'), () => void deleteRule(rule.id))
        row.append(stop)
      }
      rulesList.append(row)
    }
  }

  async function loadPreview(captureId: string): Promise<void> {
    previewCaptureId = captureId
    const seq = ++previewSeq
    try {
      const preview = (await host.sessionRpc(ctx.sessionId, 'preview', { captureId })) as {
        mimeType: string
        data: string
        width: number
        height: number
      } | null
      if (closed || seq !== previewSeq) return
      if (!preview || !preview.data) {
        if (previewCaptureId === captureId) previewCaptureId = null
        return
      }
      previewImage.src = `data:${preview.mimeType};base64,${preview.data}`
      previewCaption.textContent = `${captureId} · ${preview.width}×${preview.height}`
      previewBox.hidden = false
      previewEmpty.hidden = true
    } catch {
      if (!closed && seq === previewSeq && previewCaptureId === captureId) previewCaptureId = null
    }
  }

  async function addPreviewRule(): Promise<void> {
    if (closed) return
    const windowId = currentStatus?.windowId
    if (!windowId) return
    setLine(rulesStatus, '')
    try {
      const rule = (await host.sessionRpc(ctx.sessionId, 'setRule', {
        selector: { where: [{ field: 'windowId', op: 'eq', value: windowId }], limit: 1 },
        intervalMs: 1000,
        ttlMs: 60_000,
      })) as WatchRuleView
      if (closed) return
      setLine(rulesStatus, t('cua.rules.started', 'Preview rule {id} started.', { id: rule.id }))
      await refresh({ silent: true })
    } catch (error) {
      if (!closed) {
        setLine(rulesStatus, t('cua.rules.failed', 'Preview rule action failed: {message}', { message: messageOf(error) }), 'error')
      }
    }
  }

  async function deleteRule(ruleId: string): Promise<void> {
    if (closed) return
    setLine(rulesStatus, '')
    try {
      await host.sessionRpc(ctx.sessionId, 'deleteRule', { ruleId })
      if (!closed) await refresh({ silent: true })
    } catch (error) {
      if (!closed) {
        setLine(rulesStatus, t('cua.rules.failed', 'Preview rule action failed: {message}', { message: messageOf(error) }), 'error')
      }
    }
  }

  function streamUrlApi(): typeof URL | null {
    return typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL : null
  }

  function revokeStreamUrl(url: string | null): void {
    if (!url) return
    if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
    try {
      URL.revokeObjectURL(url)
    } catch {
      // Revoking a stale object URL is best effort.
    }
  }

  function clearStreamImage(): void {
    revokeStreamUrl(streamPreviousUrl)
    revokeStreamUrl(streamImageUrl)
    streamPreviousUrl = null
    streamImageUrl = null
    streamImage.removeAttribute('src')
    streamCaption.textContent = ''
    streamViewBox.hidden = true
  }

  function isPanelHidden(): boolean {
    return document.hidden || !panelIntersecting
  }

  function handleStreamFrame(frame: PanelMediaFrameMessage): void {
    if (closed) return
    if (streamSection.hidden || isPanelHidden()) return
    // The first frame can arrive before the streamStart RPC response sets
    // currentStream; accept it while the start request is in flight.
    if (currentStream?.active !== true && !streamStarting) return
    const fpsValue = currentStream?.fps || Number(streamFps.value) || 4
    streamCaption.textContent = t(
      'cua.stream.caption',
      'Live · {fps} fps · {width}×{height} · seq {seq}',
      { fps: fpsValue, width: frame.width, height: frame.height, seq: frame.seq },
    )
    const api = streamUrlApi()
    if (!api || typeof Blob === 'undefined') return
    let url: string
    try {
      const bytes = new Uint8Array(frame.bytes)
      const blob = new Blob([bytes], { type: frame.mimeType || 'image/jpeg' })
      url = api.createObjectURL(blob)
    } catch {
      return
    }
    revokeStreamUrl(streamPreviousUrl)
    streamPreviousUrl = streamImageUrl
    streamImageUrl = url
    streamImage.src = url
    streamViewBox.hidden = false
  }

  function attachPanelMedia(): void {
    if (closed || mediaDisposer || typeof watchMedia !== 'function' || isPanelHidden()) return
    mediaDisposer = watchMedia(ctx.pluginId, ctx.panelId, handleStreamFrame)
  }

  function detachPanelMedia(): void {
    const dispose = mediaDisposer
    mediaDisposer = null
    if (dispose) dispose()
  }

  function renderStreamTargets(): void {
    const displays = currentStatus?.display?.displays ?? []
    const options: Array<{ value: string; label: string }> = [
      { value: 'desktop', label: t('cua.stream.targetDesktop', 'All monitors') },
      ...displays.map((display) => ({
        value: `monitor:${display.id}`,
        label: t('cua.stream.monitorOption', '{name} · {scale}%', {
          name: display.deviceName || display.id,
          scale: Math.round((Number.isFinite(display.scale) ? display.scale : 1) * 100),
        }),
      })),
    ]
    const signature = options.map((option) => `${option.value}=${option.label}`).join('\n')
    const previous = streamTarget.value || 'desktop'
    if (signature !== lastTargetSignature) {
      lastTargetSignature = signature
      streamTarget.replaceChildren(...options.map((option) => {
        const element = h('option', undefined, option.label)
        element.value = option.value
        return element
      }))
    }
    const values = options.map((option) => option.value)
    let selected = values.includes(previous) ? previous : 'desktop'
    const stream = currentStream
    if (stream?.active) {
      const targetValue = stream.target === 'monitor' && stream.monitorId
        ? `monitor:${stream.monitorId}`
        : 'desktop'
      if (values.includes(targetValue)) selected = targetValue
      const fpsKey = String(stream.fps)
      if (fpsKey === '2' || fpsKey === '4' || fpsKey === '8') streamFps.value = fpsKey
    }
    streamTarget.value = selected
  }

  function renderStream(): void {
    const helperStream = currentStatus?.helper?.stream
    const supported = typeof watchMedia === 'function' && helperStream?.supported === true
    streamSection.hidden = !supported
    if (!supported) {
      streamConfirm.hidden = true
      streamStopButton.hidden = true
      streamStartButton.hidden = false
      if (lastStreamActive) clearStreamImage()
      lastStreamActive = false
      setLine(streamStatusLine, '')
      return
    }
    const view = currentStream
    const active = view?.active === true
    renderStreamTargets()
    if (!active && lastStreamActive) clearStreamImage()
    lastStreamActive = active
    streamStartButton.hidden = active
    streamStopButton.hidden = !active
    streamStartButton.disabled = active
    streamStopButton.disabled = !active
    streamTarget.disabled = active
    streamFps.disabled = active
    if (active) {
      streamConfirm.hidden = true
      setLine(streamStatusLine, t('cua.stream.active', 'Streaming'))
    } else if (view) {
      const reason = view.reason ?? (view.state === 'error' ? 'error' : 'stopped')
      const suffix = view.lastError ? ` · ${view.lastError.code}: ${view.lastError.message}` : ''
      setLine(streamStatusLine, `${streamReasonText(reason, t)}${suffix}`, view.state === 'error' ? 'error' : undefined)
    } else {
      setLine(streamStatusLine, '')
    }
  }

  function onStreamStartClick(): void {
    if (closed || currentStream?.active === true || streamStarting) return
    streamConfirm.hidden = false
  }

  function onStreamConfirm(): void {
    streamConfirm.hidden = true
    void startScreenStream()
  }

  async function startScreenStream(): Promise<void> {
    if (closed || streamStarting) return
    const selected = streamTarget.value
    const target: 'desktop' | 'monitor' = selected.startsWith('monitor:') ? 'monitor' : 'desktop'
    const monitorId = target === 'monitor' ? selected.slice('monitor:'.length) : undefined
    const fps = Number(streamFps.value) || 4
    const params: Record<string, unknown> = { target, fps }
    if (monitorId) params.monitorId = monitorId
    setLine(streamStatusLine, '')
    streamStarting = true
    try {
      const view = (await host.sessionRpc(ctx.sessionId, 'streamStart', params)) as ScreenStreamView | null
      if (closed) {
        // The panel unmounted while startStream was in flight: stop the stream
        // it may have just created instead of leaving an unwatched capture.
        void Promise.resolve(host.sessionRpc(ctx.sessionId, 'streamStop')).catch(() => undefined)
        return
      }
      streamConfirm.hidden = true
      currentStream = view && typeof view === 'object' ? view : null
      streamStarting = false
      if (isPanelHidden()) {
        await stopScreenStream()
        return
      }
      renderStream()
      await refresh({ silent: true })
    } catch (error) {
      if (!closed) {
        clearStreamImage()
        setLine(
          streamStatusLine,
          t('cua.stream.startFailed', 'Could not start the screen stream: {message}', { message: messageOf(error) }),
          'error',
        )
      }
    } finally {
      streamStarting = false
    }
  }

  async function stopScreenStream(): Promise<void> {
    if (closed) return
    const previous = currentStream
    if (previous?.active) currentStream = { ...previous, active: false, state: 'stopped', reason: 'user' }
    clearStreamImage()
    lastStreamActive = false
    renderStream()
    try {
      const result = (await host.sessionRpc(ctx.sessionId, 'streamStop')) as {
        ok?: boolean
        stream?: ScreenStreamView | null
      } | null
      if (closed) return
      if (result && typeof result === 'object' && 'stream' in result) {
        currentStream = result.stream ?? null
      }
      renderStream()
      await refresh({ silent: true })
    } catch (error) {
      if (closed) return
      if (previous?.active) currentStream = previous
      renderStream()
      setLine(
        streamStatusLine,
        t('cua.stream.stopFailed', 'Could not stop the screen stream: {message}', { message: messageOf(error) }),
        'error',
      )
    }
  }

  function syncPanelVisibility(): void {
    if (closed) return
    if (isPanelHidden()) {
      // Drop the media subscription while hidden so a hidden panel (tab or
      // side-panel slot) never counts as a viewer keeping a stream alive, then
      // stop any stream it owns.
      detachPanelMedia()
      if (currentStream?.active === true || streamStarting) {
        void stopScreenStream()
        return
      }
      clearStreamImage()
      return
    }
    attachPanelMedia()
  }

  function setPanelIntersecting(intersecting: boolean): void {
    if (closed || panelIntersecting === intersecting) return
    panelIntersecting = intersecting
    syncPanelVisibility()
  }

  function renderDeviceInfo(status: PanelStatus | PanelStreamStatus): void {
    const displayPieces: string[] = []
    const windowDisplay = status.windowDisplay ?? null
    const display = status.display ?? null
    if (windowDisplay) {
      const monitor = windowDisplay.monitor
      if (monitor && typeof monitor.id === 'string' && monitor.id.length > 0) {
        const name = typeof monitor.deviceName === 'string' && monitor.deviceName.length > 0
          ? monitor.deviceName
          : monitor.id
        displayPieces.push(
          name !== monitor.id
            ? t('cua.display.monitorWithId', 'monitor {name} ({id})', { name, id: monitor.id })
            : t('cua.display.monitor', 'monitor {name}', { name: monitor.id }),
        )
      }
      if (monitor && typeof monitor.scale === 'number' && Number.isFinite(monitor.scale)) {
        displayPieces.push(t('cua.display.scale', 'scale {scale}%', { scale: Math.round(monitor.scale * 100) }))
      }
      if (monitor && monitor.primary === true) {
        displayPieces.push(t('cua.display.primary', 'primary'))
      }
      if (typeof windowDisplay.dpi === 'number' && Number.isFinite(windowDisplay.dpi)) {
        displayPieces.push(t('cua.display.dpi', '{dpi} DPI', { dpi: Math.round(windowDisplay.dpi) }))
      }
    }
    if (display) {
      if (typeof display.monitors === 'number' && Number.isFinite(display.monitors)) {
        displayPieces.push(
          display.monitors === 1
            ? t('cua.display.monitorCountOne', '{count} monitor', { count: 1 })
            : t('cua.display.monitorCount', '{count} monitors', { count: display.monitors }),
        )
      }
      if (!windowDisplay && Array.isArray(display.monitorScales) && display.monitorScales.length > 0) {
        const scales = display.monitorScales
          .filter((value) => typeof value === 'number' && Number.isFinite(value))
          .map((value) => `${Math.round(value * 100)}%`)
          .join(', ')
        if (scales.length > 0) displayPieces.push(t('cua.display.scales', 'scales {scales}', { scales }))
      }
      if (!windowDisplay && typeof display.primaryDpi === 'number' && display.primaryDpi > 0) {
        displayPieces.push(t('cua.display.primaryDpi', 'primary {dpi} DPI', { dpi: Math.round(display.primaryDpi) }))
      }
      if (display.mixedDpi === true) {
        displayPieces.push(t('cua.display.mixed', 'mixed DPI'))
      }
    }
    if (displayPieces.length > 0) {
      displayLineEl.textContent = `${t('cua.display.label', 'Display')}: ${displayPieces.join(' · ')}`
      displayLineEl.hidden = false
    } else {
      displayLineEl.textContent = ''
      displayLineEl.hidden = true
    }

    const ime = status.ime ?? null
    if (ime && typeof ime.inputMode === 'string' && ime.inputMode.length > 0) {
      const pieces = [t('cua.ime.inputMode', 'input mode {mode}', { mode: ime.inputMode })]
      if (ime.imeOpen === true) pieces.push(t('cua.ime.open', 'IME open'))
      else if (ime.imeOpen === false) pieces.push(t('cua.ime.closed', 'IME closed'))
      else pieces.push(t('cua.ime.unknown', 'IME state unknown'))
      if (typeof ime.keyboardLayout === 'string' && ime.keyboardLayout.length > 0) {
        pieces.push(t('cua.ime.keyboard', 'keyboard {layout}', { layout: ime.keyboardLayout }))
      }
      imeLineEl.textContent = `${t('cua.ime.label', 'Text input')}: ${pieces.join(' · ')}`
      imeLineEl.hidden = false
    } else {
      imeLineEl.textContent = ''
      imeLineEl.hidden = true
    }

    deviceInfo.hidden = displayLineEl.hidden && imeLineEl.hidden
  }

  function render(status: PanelStatus | PanelStreamStatus): void {
    currentStatus = status
    currentStream = status.stream ?? null
    if (!status.supported) {
      setLine(statusLine, status.problem ?? t('cua.helperUnsupported', 'Helper unavailable'), 'error')
    } else if (status.running && status.helper) {
      const pieces = [
        `${t('cua.helper', 'Helper')}: ${t('cua.helperRunning', 'running ({capture})', { capture: status.helper.capture })} · v${status.helper.version}`,
      ]
      if (!status.helper.interactiveDesktop) {
        pieces.push(t('cua.desktopLocked', 'Desktop was locked or not interactive at the last check.'))
      }
      setLine(statusLine, pieces.join(' · '), status.helper.interactiveDesktop ? undefined : 'warn')
    } else if (status.running) {
      setLine(statusLine, t('cua.helperRunning', 'running ({capture})', { capture: '?' }))
    } else {
      setLine(statusLine, `${t('cua.helper', 'Helper')}: ${t('cua.helperStopped', 'not started')}`)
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

    renderDeviceInfo(status)
    renderDiagnostics(status.diagnostics ?? [])
    renderRules(status.rules ?? [])
    const fullPreview = 'preview' in status ? status.preview : null
    const fullCaptureId = ('previewCaptureId' in status ? status.previewCaptureId : null) ?? status.captureId ?? ''
    const previewRef = 'previewRef' in status
      ? status.previewRef
      : fullPreview
        ? {
            captureId: fullCaptureId,
            mimeType: fullPreview.mimeType,
            width: fullPreview.width,
            height: fullPreview.height,
            capturedAt: fullPreview.capturedAt,
          }
        : null
    if (fullPreview) {
      previewSeq += 1
      previewImage.src = `data:${fullPreview.mimeType};base64,${fullPreview.data}`
      previewCaption.textContent = `${fullCaptureId} · ${fullPreview.width}×${fullPreview.height}`
      previewCaptureId = fullCaptureId || null
      previewBox.hidden = false
      previewEmpty.hidden = true
    } else if (previewRef) {
      previewCaption.textContent = `${previewRef.captureId} · ${previewRef.width}×${previewRef.height}`
      previewBox.hidden = false
      previewEmpty.hidden = true
      if (previewRef.captureId !== previewCaptureId) void loadPreview(previewRef.captureId)
    } else {
      previewSeq += 1
      previewBox.hidden = true
      previewImage.removeAttribute('src')
      previewEmpty.hidden = false
      previewCaptureId = null
    }
    renderStream()
    clearOverlayButton.hidden = status.overlay?.active !== true
    renderActivity(status.activity)
  }

  async function refresh(opts: { silent?: boolean } = {}): Promise<void> {
    if (closed) return
    const seq = ++loadSeq
    const epoch = stateEpoch
    try {
      const [status, apps] = await Promise.all([
        host.sessionRpc(ctx.sessionId, 'status') as Promise<PanelStatus>,
        host.sessionRpc(ctx.sessionId, 'sessionApps') as Promise<SessionAppView[]>,
      ])
      if (closed || seq !== loadSeq || epoch !== stateEpoch) return
      render(status)
      renderSessionApps(apps)
    } catch (error) {
      if (!closed && seq === loadSeq && !opts.silent) setLine(statusLine, messageOf(error), 'error')
    }
  }

  const stopPanelState = host.effect(() => {
    const watch = ctx.services?.watchPanelState
    if (!watch) return () => {}
    return watch(ctx.pluginId, ctx.panelId, (update) => {
      if (closed) return
      const payload = update.state as PanelStreamState | null
      if (!payload || typeof payload !== 'object' || !payload.status) return
      const gap = lastRevision !== null && update.revision > lastRevision + 1
      lastRevision = update.revision
      stateEpoch += 1
      render(payload.status)
      renderSessionApps(Array.isArray(payload.sessionApps) ? payload.sessionApps : [])
      if (gap) void refresh({ silent: true })
    })
  })

  const stopMedia = host.effect(() => {
    attachPanelMedia()
    return () => detachPanelMedia()
  })

  streamImage.addEventListener('load', () => {
    if (streamPreviousUrl) {
      revokeStreamUrl(streamPreviousUrl)
      streamPreviousUrl = null
    }
  })
  const stopVisibility = host.effect(() => {
    document.addEventListener('visibilitychange', syncPanelVisibility)
    return () => document.removeEventListener('visibilitychange', syncPanelVisibility)
  })
  // A hidden keep-alive side-panel slot (or a collapsed host surface) never
  // fires `visibilitychange`; the root stops intersecting instead, which must
  // end the live stream the same way.
  const stopIntersection = host.effect(() => {
    const observer = new IntersectionObserver(
      (entries) => setPanelIntersecting(entries[entries.length - 1].isIntersecting),
      { threshold: 0 },
    )
    observer.observe(root)
    return () => observer.disconnect()
  })

  async function clearOverlay(): Promise<void> {
    if (closed) return
    try {
      await host.sessionRpc(ctx.sessionId, 'clearOverlay', {})
      if (!closed) await refresh({ silent: true })
    } catch (error) {
      if (!closed) setLine(statusLine, messageOf(error), 'error')
    }
  }

  async function revokeSession(app: SessionAppView): Promise<void> {
    if (closed) return
    setLine(authStatus, '')
    try {
      await host.sessionRpc(ctx.sessionId, 'revokeSession', { appId: app.id })
      if (closed) return
      setLine(authStatus, t('cua.auth.revoked', 'Revoked access to {name}.', { name: app.name }))
      await refresh()
    } catch (error) {
      if (!closed) {
        setLine(authStatus, t('cua.auth.revokeFailed', 'Could not revoke access: {message}', { message: messageOf(error) }), 'error')
      }
    }
  }

  const refreshButton = header.querySelector<HTMLButtonElement>('.cua-refresh')
  refreshButton?.addEventListener('click', () => void refresh())

  const stopPolling = host.effect(() => {
    const timer = setInterval(() => {
      if (!closed) void refresh({ silent: true })
    }, streamAvailable ? 30_000 : 3_000)
    return () => clearInterval(timer)
  })

  void refresh()

  return () => {
    closed = true
    if (currentStream?.active === true || streamStarting) {
      void Promise.resolve(host.sessionRpc(ctx.sessionId, 'streamStop')).catch(() => undefined)
    }
    clearStreamImage()
    stopPanelState()
    stopMedia()
    stopVisibility()
    stopIntersection()
    stopPolling()
    root.remove()
  }
}

async function callCommand(
  host: PluginClientHostApi,
  command: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  const result = await host.executeCommand(command, params === undefined ? undefined : { params })
  if (result.type !== 'notification') throw new Error('Unexpected command result')
  const content = result.content
  if (!content || content.kind !== 'text') throw new Error('Unexpected command result')
  const text = content.text
  if (result.level === 'error') {
    let message = text
    try {
      const parsed = JSON.parse(text) as { error?: unknown }
      if (typeof parsed.error === 'string' && parsed.error !== '') message = parsed.error
    } catch {
      // Plain-text error: keep it as-is.
    }
    throw new Error(message || 'Command failed')
  }
  if (text === '') return null
  return JSON.parse(text)
}

// Host settings-page kit (docs/plugin-api/client-ui.md "Settings page UI kit"):
// the host renders the page's own section (manifest title + description); these
// helpers emit the kit's group / row chrome so the page matches host Settings.
function settingsSection(title: string, hint?: string): HTMLElement {
  const section = h('section', 'settings-group')
  const head = h('div', 'settings-group-head')
  head.append(h('h4', undefined, title))
  if (hint) head.append(h('span', 'settings-group-desc', hint))
  section.append(head)
  return section
}

function settingsRow(title: string, hint?: string, control?: HTMLElement): HTMLElement {
  const row = h('div', 'settings-row')
  const text = h('div', 'settings-row-text')
  text.append(h('span', 'settings-row-title', title))
  if (hint) text.append(h('span', 'settings-row-hint', hint))
  row.append(text)
  if (control) {
    const controlBox = h('div', 'settings-row-control')
    controlBox.append(control)
    row.append(controlBox)
  }
  return row
}

function settingsEmptyRow(text: string): HTMLElement {
  const row = h('div', 'settings-row cua-empty')
  row.append(h('span', 'settings-row-hint', text))
  return row
}

/** Swap a group's data rows while keeping its head. */
function replaceRows(section: HTMLElement, rows: HTMLElement[]): void {
  for (const child of Array.from(section.children)) {
    if (child.classList.contains('settings-row')) child.remove()
  }
  section.append(...rows)
}

function auditRow(entry: AuditEntry, t: Translate): HTMLElement {
  const time = h('span', 'settings-row-hint cua-audit-time', formatTime(entry.ts))
  const row = settingsRow(
    `${auditLabel(entry.action, t)} · ${entry.appName}`,
    entry.executablePath || undefined,
    time,
  )
  row.classList.add('cua-audit-row')
  if (entry.sessionId) row.title = entry.sessionId
  return row
}

function appActionRow(
  app: AppGrantView,
  buttonLabel: string,
  onAction: () => void,
): HTMLElement {
  const row = settingsRow(app.name, app.executablePath || undefined, actionButton(buttonLabel, onAction))
  row.classList.add('cua-settings-row')
  return row
}

function mountSettingsPage(host: PluginClientHostApi, container: HTMLElement, ctx: PluginPanelContext): () => void {
  const t = makeT(ctx.services)

  const root = h('div', 'settings-stack cua-settings')

  const toolbar = h('div', 'plugin-settings-toolbar')
  const refreshButton = actionButton(t('cua.refresh', 'Refresh'), () => void refresh())
  refreshButton.classList.add('cua-refresh')
  toolbar.append(refreshButton)

  const statusLine = h('div', 'plugin-settings-status cua-status')
  statusLine.setAttribute('role', 'status')
  const warningLine = h(
    'div',
    'plugin-settings-status u-warn-text cua-settings-warning',
    t('cua.settings.unavailable', 'Permission storage is unavailable; changes last only for this running process.'),
  )
  warningLine.hidden = true

  const allowedSection = settingsSection(
    t('cua.settings.alwaysAllowed', 'Always allowed'),
    t('cua.settings.alwaysAllowedHint', 'Revoking an always grant does not interrupt sessions that already have access.'),
  )
  allowedSection.classList.add('cua-settings-section')
  const blockedSection = settingsSection(
    t('cua.settings.alwaysDenied', 'Always denied'),
    t('cua.settings.alwaysDeniedHint', 'Asking again clears the block without granting access.'),
  )
  blockedSection.classList.add('cua-settings-section')
  const recentSection = settingsSection(t('cua.settings.recent', 'Recent decisions'))
  recentSection.classList.add('cua-settings-section')

  root.append(toolbar, statusLine, warningLine, allowedSection, blockedSection, recentSection)
  container.append(root)

  let closed = false
  let loadSeq = 0
  let busy = false

  function render(state: PermissionStateView): void {
    warningLine.hidden = state.persistent !== false

    replaceRows(
      allowedSection,
      state.allowedApps.length === 0
        ? [settingsEmptyRow(t('cua.settings.alwaysAllowedEmpty', 'No applications are always allowed.'))]
        : state.allowedApps.map((app) =>
            appActionRow(
              app,
              t('cua.auth.revoke', 'Revoke'),
              () => void runAction('revoke-always', app, 'cua.settings.revokedAlways', 'Revoked always-allow for {name}.'),
            ),
          ),
    )

    replaceRows(
      blockedSection,
      state.blockedApps.length === 0
        ? [settingsEmptyRow(t('cua.settings.alwaysDeniedEmpty', 'No applications are always denied.'))]
        : state.blockedApps.map((app) =>
            appActionRow(
              app,
              t('cua.settings.askAgain', 'Ask again'),
              () => void runAction('clear-denied', app, 'cua.settings.clearedDenied', 'Cleared the persistent denial for {name}.'),
            ),
          ),
    )

    const entries = [...state.audit].reverse()
    replaceRows(
      recentSection,
      entries.length === 0
        ? [settingsEmptyRow(t('cua.settings.recentEmpty', 'No decisions recorded yet.'))]
        : entries.map((entry) => auditRow(entry, t)),
    )
  }

  async function refresh(): Promise<boolean> {
    if (closed) return false
    const seq = ++loadSeq
    try {
      const state = (await callCommand(host, 'permissions')) as PermissionStateView
      if (closed || seq !== loadSeq) return false
      render(state)
      setLine(statusLine, '')
      return true
    } catch (error) {
      if (closed || seq !== loadSeq) return false
      setLine(statusLine, t('cua.settings.loadFailed', 'Could not load permissions: {message}', { message: messageOf(error) }), 'error')
      return false
    }
  }

  async function runAction(
    command: 'revoke-always' | 'clear-denied',
    app: AppGrantView,
    successKey: string,
    successFallback: string,
  ): Promise<void> {
    if (closed || busy) return
    busy = true
    setLine(statusLine, '')
    try {
      await callCommand(host, command, { appId: app.id })
      if (closed) return
      const refreshed = await refresh()
      if (closed || !refreshed) return
      setLine(statusLine, t(successKey, successFallback, { name: app.name }))
    } catch (error) {
      if (!closed) {
        setLine(statusLine, t('cua.settings.actionFailed', 'Action failed: {message}', { message: messageOf(error) }), 'error')
      }
    } finally {
      busy = false
    }
  }

  void refresh()

  return () => {
    closed = true
    root.remove()
  }
}

export default {
  activate(host: PluginClientHostApi) {
    const disposePanel = host.registerPanel('computer-use', (container, ctx) => mountPanel(host, container, ctx))
    const disposeSettings = host.registerSettingsPage('permissions', (container, ctx) =>
      mountSettingsPage(host, container, ctx),
    )
    return () => {
      disposePanel()
      disposeSettings()
    }
  },
  deactivate() {},
}