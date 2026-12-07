import { useState } from 'react'
import type { StoredAgentDefinition } from '../../types'
import { useT } from '../../i18n/useT'
import { AgentDefinitionForm } from './AgentDefinitionForm'

export interface AgentDefinitionsSectionProps {
  agents: StoredAgentDefinition[]
  error?: string | null
  disabled?: boolean
  toggleEnabled: (name: string, enabled: boolean) => void
  remove: (name: string) => void
  /** Re-reads the definition list after a create/edit save. */
  refresh: () => void | Promise<void>
}

export function AgentDefinitionsSection({
  agents,
  error,
  disabled,
  toggleEnabled,
  remove,
  refresh,
}: AgentDefinitionsSectionProps) {
  const t = useT('settingsPanel')
  // Which definition the form is editing: `undefined` open for "new",
  // a def for an in-place edit, `null` for the list with no form open.
  const [editDef, setEditDef] = useState<StoredAgentDefinition | undefined | null>(null)

  if (editDef !== null) {
    return (
      <AgentDefinitionForm
        initial={editDef}
        onSaved={() => {
          setEditDef(null)
          void refresh()
        }}
        onCancel={() => setEditDef(null)}
      />
    )
  }

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <div className="settings-group-head-row">
            <h4>{t('panel.agents.title')}</h4>
            <div className="settings-section-head-actions">
              <button className="btn btn-sm" disabled={disabled} onClick={() => setEditDef(undefined)}>
                {t('panel.agents.new')}
              </button>
            </div>
          </div>
          <span className="settings-group-desc">{t('panel.agents.desc')}</span>
        </div>
        <div className="settings-group-body settings-carded-group-body">
          {error && (
            <div className="settings-card-error">
              {t('panel.agents.loadFailed', { error })}
            </div>
          )}

          {agents.length === 0 && !error && (
            <div className="settings-note">{t('panel.agents.empty')}</div>
          )}

          {agents.map((def) => (
            <div key={def.name} className="settings-card">
          <div className="settings-card-head">
            <span className="settings-card-dot" />
            <div className="settings-card-toggle">
              <span className="settings-card-name">{def.name}</span>
              <span className="settings-card-meta">{def.description}</span>
            </div>
            <label>
              <input
                type="checkbox"
                checked={def.enabled}
                disabled={disabled}
                onChange={() => toggleEnabled(def.name, !def.enabled)}
                aria-label={t('panel.agents.enableAria', { name: def.name })}
              />
            </label>
            <button className="btn btn-sm" disabled={disabled} onClick={() => setEditDef(def)}>
              {t('panel.agents.edit')}
            </button>
            <button
              className="btn btn-sm btn-danger"
              disabled={disabled}
              onClick={() => remove(def.name)}
            >
              {t('panel.agents.delete')}
            </button>
          </div>
        </div>
          ))}
        </div>
      </section>
    </div>
  )
}
