// Session Settings → MCP tab: provenance boxes over session/global MCP servers,
// available-global-server add actions, and the Manage entry point.

import type { McpServerStatus, SessionInfo } from '../../../types'
import { useT } from '../../../i18n/useT'
import { EmptyState } from '../../EmptyState'
import { Skeleton } from '../../Skeleton'
import { IconTerminal } from '../../icons/ToolIcons'
import { McpServerCard } from '../../SettingsPanelSections'

export interface McpSettingsTabProps {
  session: SessionInfo
  busy: boolean
  globalNamesSettled: boolean
  globalNamesError: boolean
  mcpStatusLoading: boolean
  effectiveMcpWithOverride: readonly McpServerStatus[]
  globalMcpServers: readonly McpServerStatus[]
  sessionMcpServers: readonly McpServerStatus[]
  availableMcpNames: readonly string[]
  pendingMcp: ReadonlySet<string>
  onManage: () => void
  onReconnect: (name: string) => Promise<void>
  onToggle: (name: string, enabled: boolean) => Promise<void>
  onAdd: (name: string) => Promise<void>
}

export function McpSettingsTab({
  session,
  busy,
  globalNamesSettled,
  globalNamesError,
  mcpStatusLoading,
  effectiveMcpWithOverride,
  globalMcpServers,
  sessionMcpServers,
  availableMcpNames,
  pendingMcp,
  onManage,
  onReconnect,
  onToggle,
  onAdd,
}: McpSettingsTabProps) {
  const t = useT('settingsPanel')
  const mcpBoxes: Array<{ title: string; desc: string; servers: readonly McpServerStatus[]; isGlobal: boolean }> = [
    { title: t('panel.mcp.globalBox'), desc: t('panel.mcp.globalBoxDesc'), servers: globalMcpServers, isGlobal: true },
    { title: t('panel.mcp.sessionBox'), desc: t('panel.mcp.sessionBoxDesc'), servers: sessionMcpServers, isGlobal: false },
  ]
  return (
    <div className="settings-stack">
      <div className="settings-tab-head">
        <h4>{t('panel.mcp.title')}</h4>
        <div className="settings-section-head-actions">
          <button
            className="btn btn-sm"
            onClick={onManage}
          >
            {t('panel.mcp.manage')}
          </button>
        </div>
      </div>
      {/* One boxed group per provenance (empty boxes stay unrendered), so a
          card's source is readable from its container alone; the per-card
          badges remain as the per-entry confirmation. The boxes wait for
          the global-names read to settle: partitioning before that would
          flash global servers as "Session only" (no source marker yet,
          membership unknown). The read is a local store fetch bounded at
          3s — normally milliseconds; a wedged backend degrades to the
          error fallback box, never an unbounded skeleton. */}
      {(!globalNamesSettled || (mcpStatusLoading && effectiveMcpWithOverride.length === 0)) && <Skeleton rows={2} />}
      {globalNamesSettled && !mcpStatusLoading && effectiveMcpWithOverride.length === 0 && <EmptyState icon={<IconTerminal size={16} />} title={t('panel.mcp.noServers')} />}
      {globalNamesSettled && !globalNamesError && mcpBoxes.filter((box) => box.servers.length > 0).map((box) => (
        <section className="settings-group" key={box.title}>
          <div className="settings-group-head">
            <h4>{box.title}</h4>
            <span className="settings-group-desc">{box.desc}</span>
          </div>
          <div className="settings-group-body settings-carded-group-body">
            {box.servers.map((srv) => (
              <McpServerCard
                key={srv.name}
                server={srv}
                isGlobal={box.isGlobal}
                onReconnect={onReconnect}
                onToggle={onToggle}
                pending={pendingMcp.has(srv.name)}
                disabled={busy || session.terminated}
              />
            ))}
          </div>
        </section>
      ))}
      {/* Store-read failure fallback: provenance is unknown, so render one
          neutral ungrouped box (no session badges — they would be guesses)
          instead of partitioning on empty global-name sets. */}
      {globalNamesSettled && globalNamesError && effectiveMcpWithOverride.length > 0 && (
        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.mcp.allServers')}</h4>
            <span className="settings-group-desc">
              {t('panel.mcp.storeUnavailable')}
            </span>
          </div>
          <div className="settings-group-body settings-carded-group-body">
            {effectiveMcpWithOverride.map((srv) => (
              <McpServerCard
                key={srv.name}
                server={srv}
                isGlobal={false}
                provenanceKnown={false}
                onReconnect={onReconnect}
                onToggle={onToggle}
                pending={pendingMcp.has(srv.name)}
                disabled={busy || session.terminated}
              />
            ))}
          </div>
        </section>
      )}
      {/* Live sessions only: Add POSTs setMcpServers, which the server
          rejects for non-live sessions — the global-names fetch is now
          unconditional, so without this gate the buttons would render on
          dormant sessions and every click would toast an error. */}
      {session.running && availableMcpNames.length > 0 && (
        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.mcp.available')}</h4>
            <span className="settings-group-desc">{t('panel.mcp.availableDesc')}</span>
          </div>
          <div className="settings-group-body settings-carded-group-body">
            {availableMcpNames.map((name) => (
              <div key={name} className="settings-mcp-available-row">
                <span className="settings-mcp-available-name">{name}</span>
                <button
                  className="btn btn-sm"
                  onClick={() => void onAdd(name)}
                  disabled={busy || session.terminated}
                >
                  {t('panel.mcp.add')}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
