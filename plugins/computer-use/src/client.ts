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
  PanelStatus,
  PermissionStateView,
  SessionAppView,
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
`

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string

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

  const root = h('div', 'cua-root')
  root.append(styleNode())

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

  const authSection = h('div', 'cua-section cua-auth')
  const authTitle = h('div', 'cua-section-title', t('cua.auth.sessionTitle', 'Authorized apps in this session'))
  const authStatus = h('div', 'cua-status')
  const authList = h('div', 'cua-list')
  authSection.append(authTitle, authStatus, authList)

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

  root.append(header, safety, statusLine, targetLine, authSection, previewBox, previewEmpty, activitySection)
  container.append(root)

  let closed = false
  let loadSeq = 0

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

  function render(status: PanelStatus): void {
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
    if (closed) return
    const seq = ++loadSeq
    try {
      const [status, apps] = await Promise.all([
        host.sessionRpc(ctx.sessionId, 'status') as Promise<PanelStatus>,
        host.sessionRpc(ctx.sessionId, 'sessionApps') as Promise<SessionAppView[]>,
      ])
      if (closed || seq !== loadSeq) return
      render(status)
      renderSessionApps(apps)
    } catch (error) {
      if (!closed && seq === loadSeq && !opts.silent) setLine(statusLine, messageOf(error), 'error')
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
    }, 3_000)
    return () => clearInterval(timer)
  })

  void refresh()

  return () => {
    closed = true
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