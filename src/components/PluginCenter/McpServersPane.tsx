// Global MCP server management for the Plugin Center.
//
// Moved here from Global Settings so every extension/tool-server surface lives
// in one place. The pane owns the `/mcp-config` store read, OAuth broadcast /
// settings-sync refreshes, and the add/edit, import/export dialogs.
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { api } from '../../hooks/useApi'
import { useExitPresence } from '../../hooks/useExitPresence'
import { useT } from '../../i18n/useT'
import { subscribeSettingsChanged } from '../../utils/settings-sync'
import type { McpConnectionTestResult, McpServerConfigMeta, McpServerTool } from '../../types'
import { EmptyState } from '../EmptyState'
import { HoverHint } from '../HoverHint'
import { McpToolsList } from '../McpToolsList'
import { IconCheck, IconTerminal, IconX } from '../icons/ToolIcons'
import { FileInput } from '../ui/FormControls'
import { PluginErrorNotice } from './PluginErrorNotice'

// McpInstaller is a heavy modal-within-modal; import/export are on-demand
// dialogs. Lazy-load all three so selecting the pane does not carry their
// weight until opened.
const McpInstaller = lazy(() =>
  import('../McpInstaller').then((m) => ({ default: m.McpInstaller })),
)
const McpExportDialog = lazy(() =>
  import('../McpExportDialog').then((m) => ({ default: m.McpExportDialog })),
)
const McpImportDialog = lazy(() =>
  import('../McpImportDialog').then((m) => ({ default: m.McpImportDialog })),
)

export function McpServersPane() {
  const t = useT('pluginCenter')
  const [servers, setServers] = useState<McpServerConfigMeta[]>([])
  const [showInstaller, setShowInstaller] = useState(false)
  const [installerEdit, setInstallerEdit] = useState<McpServerConfigMeta | undefined>()
  const [showExport, setShowExport] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [importFile, setImportFile] = useState<File | null>(null)
  const importInputRef = useRef<HTMLInputElement>(null)
  const installerPresence = useExitPresence(showInstaller)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    ;(async () => {
      try {
        const r = await api.get<{ servers: McpServerConfigMeta[] }>('/mcp-config', { signal: ac.signal })
        setServers(r.servers)
      } catch { /* no global config is fine */ }
    })()
    return () => { ac.abort() }
  }, [])

  const refresh = useCallback(async () => {
    try {
      const r = await api.get<{ servers: McpServerConfigMeta[] }>('/mcp-config')
      setServers(r.servers)
    } catch { /* no global config is fine */ }
  }, [])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'claude-react-web:mcp-oauth-complete') void refresh()
    }
    const channel = 'BroadcastChannel' in window ? new BroadcastChannel('claude-react-web:mcp-oauth') : null
    channel?.addEventListener('message', () => void refresh())
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('storage', onStorage)
      channel?.close()
    }
  }, [refresh])

  // Another host sharing the state root changed the MCP store.
  useEffect(
    () => subscribeSettingsChanged('mcp', () => { void refresh() }),
    [refresh],
  )

  const deleteServer = async (name: string) => {
    setError(null)
    try {
      await api.delete(`/mcp-config/${encodeURIComponent(name)}`)
      await refresh()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const toggleServer = async (name: string, enabled: boolean) => {
    setError(null)
    try {
      await api.post(`/mcp-config/${encodeURIComponent(name)}/toggle`, { enabled })
      await refresh()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const closeInstaller = () => {
    setShowInstaller(false)
    setInstallerEdit(undefined)
  }

  return (
    <>
      <div className="settings-stack">
        {error && (
          <PluginErrorNotice
            title={t('notice.errorTitle')}
            onDismiss={() => setError(null)}
          >
            {error}
          </PluginErrorNotice>
        )}
        <div className="settings-tab-head">
          <span className="settings-note settings-mcp-count">
            {t.plural('mcp.count', servers.length, { count: servers.length })}
          </span>
          <div className="settings-section-head-actions">
            <button className="btn" onClick={() => importInputRef.current?.click()}>{t('mcp.import')}</button>
            <button className="btn" onClick={() => setShowExport(true)}>{t('mcp.export')}</button>
            <button className="btn" onClick={() => { setInstallerEdit(undefined); setShowInstaller(true) }}>{t('mcp.addServer')}</button>
          </div>
        </div>
        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('mcp.serversTitle')}</h4>
            <span className="settings-group-desc">{t('mcp.serversDesc')}</span>
          </div>
          <div className="settings-group-body settings-carded-group-body">
            {servers.length === 0 && (
              <EmptyState
                icon={<IconTerminal size={16} />}
                title={t('mcp.noServers')}
                body={t('mcp.noServersBody')}
              />
            )}
            {servers.map((srv) => (
              <McpCard
                key={srv.name}
                server={srv}
                onEdit={(s) => { setInstallerEdit(s); setShowInstaller(true) }}
                onDelete={deleteServer}
                onToggle={toggleServer}
                onRefresh={refresh}
              />
            ))}
          </div>
        </section>
      </div>

      {installerPresence.shouldRender && (
        <Suspense fallback={null}>
          <McpInstaller
            open={showInstaller}
            server={installerEdit}
            onSave={() => { closeInstaller(); void refresh() }}
            onClose={closeInstaller}
          />
        </Suspense>
      )}

      {showExport && (
        <Suspense fallback={null}>
          <McpExportDialog
            open={showExport}
            servers={servers}
            onClose={() => setShowExport(false)}
          />
        </Suspense>
      )}

      <FileInput
        ref={importInputRef}
        accept=".json,application/json"
        className="u-hidden"
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) { setImportFile(f); setShowImport(true) }
          e.target.value = ''
        }}
      />
      {showImport && (
        <Suspense fallback={null}>
          <McpImportDialog
            open={showImport}
            file={importFile}
            onClose={() => setShowImport(false)}
            onImported={() => void refresh()}
          />
        </Suspense>
      )}
    </>
  )
}

function McpCard({
  server, onEdit, onDelete, onToggle, onRefresh,
}: {
  server: McpServerConfigMeta
  onEdit: (s: McpServerConfigMeta) => void
  onDelete: (name: string) => void
  onToggle: (name: string, enabled: boolean) => void
  onRefresh: () => void | Promise<void>
}) {
  const t = useT('pluginCenter')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [testing, setTesting] = useState(false)
  const [authBusy, setAuthBusy] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [testResult, setTestResult] = useState<McpConnectionTestResult | null>(null)

  const isRemote = server.type !== 'stdio'
  const currentTools = testResult?.tools ?? []
  const status = testResult?.status ?? (server.enabled === false ? 'disabled' : server.oauthAuthorized ? 'authorized' : 'idle')
  const statusColor = status === 'connected'
    ? 'var(--ok)'
    : status === 'needs-auth'
      ? 'var(--warn)'
      : status === 'failed'
        ? 'var(--danger)'
        : server.enabled !== false
          ? 'var(--plugin-active)'
          : 'var(--plugin-inactive)'

  const runTest = async () => {
    setTesting(true)
    try {
      const r = await api.post<{ result: McpConnectionTestResult }>(
        `/mcp-config/${encodeURIComponent(server.name)}/test`,
        undefined,
        { timeoutMs: 15_000 },
      )
      setTestResult(r.result)
    } catch (e) {
      setTestResult({
        success: false,
        status: 'failed',
        error: (e as Error).message,
      })
    } finally {
      setTesting(false)
    }
  }

  const listTools = async () => {
    setTesting(true)
    setToolsOpen(true)
    try {
      const r = await api.get<{ result: McpConnectionTestResult; tools: McpServerTool[] }>(
        `/mcp-config/${encodeURIComponent(server.name)}/tools`,
        { timeoutMs: 15_000 },
      )
      setTestResult({ ...r.result, tools: r.tools, toolCount: r.tools.length })
    } catch (e) {
      setTestResult({
        success: false,
        status: 'failed',
        tools: [],
        toolCount: 0,
        error: (e as Error).message,
      })
    } finally {
      setTesting(false)
    }
  }

  const startAuth = async () => {
    setAuthBusy(true)
    try {
      const r = await api.post<{ authorizationUrl: string }>(
        `/mcp-config/${encodeURIComponent(server.name)}/auth/start`,
        undefined,
        { timeoutMs: 15_000 },
      )
      window.open(r.authorizationUrl, '_blank', 'noopener,noreferrer')
      setTestResult({
        success: false,
        status: 'needs-auth',
        authRequired: true,
        error: t('mcp.authWindowOpened'),
      })
    } catch (e) {
      setTestResult({ success: false, status: 'failed', error: (e as Error).message })
    } finally {
      setAuthBusy(false)
    }
  }

  const clearAuth = async () => {
    setAuthBusy(true)
    try {
      await api.delete(`/mcp-config/${encodeURIComponent(server.name)}/auth`)
      await onRefresh()
      setTestResult(null)
    } catch (e) {
      setTestResult({ success: false, status: 'failed', error: (e as Error).message })
    } finally {
      setAuthBusy(false)
    }
  }

  return (
    <div className="settings-card settings-mcp-card">
      <div className="settings-card-head settings-mcp-card-head">
        <span className="settings-card-dot" style={{ '--dot': statusColor } as CSSProperties} />
        <span className="settings-card-name">
          {server.name}
        </span>
        <span className="settings-card-badge">
          {server.type}
        </span>
        {server.oauthAuthorized && <span className="settings-card-badge global">{t('mcp.authBadge')}</span>}
        {testResult?.toolCount != null && (
          <span className="settings-card-meta">{testResult.toolCount} {t.plural('mcp.toolSuffix', testResult.toolCount)}</span>
        )}
        <div className="settings-mcp-actions">
          <button className="btn" onClick={() => void runTest()} disabled={testing || authBusy}>
            {testing ? t('mcp.testing') : t('mcp.test')}
          </button>
          <button className="btn" onClick={() => void listTools()} disabled={testing || authBusy}>
            {t('mcp.listTools')}
          </button>
          {isRemote && (
            <button className="btn" onClick={() => void startAuth()} disabled={testing || authBusy}>
              {authBusy ? t('mcp.authBusy') : server.oauthAuthorized ? t('mcp.reauth') : t('mcp.auth')}
            </button>
          )}
          {isRemote && server.oauthAuthorized && (
            <button className="btn btn-danger" onClick={() => void clearAuth()} disabled={testing || authBusy}>
              {t('mcp.clearAuth')}
            </button>
          )}
          <HoverHint label={server.enabled !== false ? t('mcp.disable') : t('mcp.enable')} side="top">
            <button
              className="btn"
              onClick={() => onToggle(server.name, server.enabled === false)}
            >
              {server.enabled !== false ? t('state.on') : t('state.off')}
            </button>
          </HoverHint>
          <button className="btn" onClick={() => onEdit(server)}>
            {t('mcp.edit')}
          </button>
          {!confirmDelete ? (
            <button className="btn btn-danger" onClick={() => setConfirmDelete(true)}>
              {t('mcp.deleteShort')}
            </button>
          ) : (
            <div className="settings-mcp-confirm">
              <button
                className="btn btn-danger"
                onClick={() => { onDelete(server.name); setConfirmDelete(false) }}
              >
                {t('mcp.confirm')}
              </button>
              <button className="btn" onClick={() => setConfirmDelete(false)} aria-label={t('action.cancel')}>
                <IconX size={12} />
              </button>
            </div>
          )}
        </div>
      </div>
      {(server.command || server.url) && (
        <HoverHint
          label={server.type === 'stdio' ? `${server.command} ${(server.args ?? []).join(' ')}` : server.url}
          side="top"
        >
          <div className="settings-card-path settings-mcp-path">
            {server.type === 'stdio'
              ? `${server.command} ${(server.args ?? []).join(' ')}`
              : server.url}
          </div>
        </HoverHint>
      )}
      {testResult && (
        <div className={`settings-mcp-result status-${testResult.status}`}>
          {testResult.success ? (
            <>
              <span><IconCheck size={12} /> {t('mcp.connected')}</span>
              {testResult.serverInfo?.name && <span>{testResult.serverInfo.name}</span>}
              {testResult.serverInfo?.version && <span>{testResult.serverInfo.version}</span>}
            </>
          ) : (
            <>
              <span>{testResult.status === 'needs-auth' ? t('mcp.authRequired') : t('mcp.connectionFailed')}</span>
              {testResult.error && <span className="settings-mcp-result-error">{testResult.error}</span>}
            </>
          )}
        </div>
      )}
      {toolsOpen && (
        <McpToolsList tools={currentTools} loading={testing} onClose={() => setToolsOpen(false)} />
      )}
    </div>
  )
}
