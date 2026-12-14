// Settings "Agents" tab: the YAML preset catalog.
//
// Built-in presets are read-only (their toggle is disabled, no edit/delete);
// custom presets expose the enabled switch, a minimal YAML editor (Task 9 adds
// validation/preview on top) and delete. "New preset" creates from the minimal
// name/description/prompt shape the POST route accepts.

import { useEffect, useState } from 'react'
import { api } from '../../hooks/useApi'
import type { CreateMinimalPresetInput, PresetSummary } from '../../hooks/usePresets'
import { useT } from '../../i18n/useT'
import { formatError } from '../../utils/format-error'

type View = { kind: 'list' } | { kind: 'create' } | { kind: 'edit'; name: string }

export interface AgentPresetsSectionProps {
  presets: PresetSummary[]
  error?: string | null
  disabled?: boolean
  toggle: (name: string, enabled: boolean) => void
  remove: (name: string) => void
  /** Re-reads the catalog after a create/edit save. */
  refresh: () => void | Promise<void>
  createMinimal: (input: CreateMinimalPresetInput) => Promise<PresetSummary>
}

export function AgentPresetsSection({
  presets,
  error,
  disabled,
  toggle,
  remove,
  refresh,
  createMinimal,
}: AgentPresetsSectionProps) {
  const t = useT('settingsPanel')
  const [view, setView] = useState<View>({ kind: 'list' })

  if (view.kind === 'create') {
    return (
      <PresetCreateForm
        createMinimal={createMinimal}
        onCreated={() => setView({ kind: 'list' })}
        onCancel={() => setView({ kind: 'list' })}
      />
    )
  }

  if (view.kind === 'edit') {
    return (
      <PresetYamlEditor
        name={view.name}
        onSaved={async () => {
          await refresh()
          setView({ kind: 'list' })
        }}
        onCancel={() => setView({ kind: 'list' })}
      />
    )
  }

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <div className="settings-group-head-row">
            <h4>{t('panel.agents.presetsTitle')}</h4>
            <div className="settings-section-head-actions">
              <button
                className="btn btn-sm"
                disabled={disabled}
                onClick={() => setView({ kind: 'create' })}
              >
                {t('panel.agents.newPreset')}
              </button>
            </div>
          </div>
          <span className="settings-group-desc">{t('panel.agents.presetsDesc')}</span>
        </div>
        <div className="settings-group-body settings-carded-group-body">
          {error && (
            <div className="settings-card-error">
              {t('panel.agents.presetsLoadFailed', { error })}
            </div>
          )}

          {presets.length === 0 && !error && (
            <div className="settings-note">{t('panel.agents.emptyPresets')}</div>
          )}

          {presets.map((preset) => {
            const builtin = preset.source === 'builtin'
            const broken = preset.diagnostics.length > 0
            return (
              <div key={preset.name} className="settings-card">
                <div className="settings-card-head">
                  <span className="settings-card-dot" />
                  <div className="settings-card-toggle">
                    <span className="settings-card-name">{preset.name}</span>
                    <span className="settings-card-meta">{preset.description}</span>
                  </div>
                  <span className={builtin ? 'settings-card-badge built-in' : 'settings-card-badge'}>
                    {builtin ? t('panel.agents.builtin') : t('panel.agents.custom')}
                  </span>
                  {broken && (
                    <span className="settings-card-badge warn">
                      {t('panel.agents.brokenBadge')}
                    </span>
                  )}
                  <label>
                    <input
                      type="checkbox"
                      checked={preset.enabled}
                      disabled={disabled || builtin}
                      onChange={() => toggle(preset.name, !preset.enabled)}
                      aria-label={t('panel.agents.enableAria', { name: preset.name })}
                    />
                  </label>
                  {!builtin && (
                    <>
                      <button
                        className="btn btn-sm"
                        disabled={disabled}
                        onClick={() => setView({ kind: 'edit', name: preset.name })}
                      >
                        {t('panel.agents.edit')}
                      </button>
                      <button
                        className="btn btn-sm btn-danger"
                        disabled={disabled}
                        onClick={() => remove(preset.name)}
                      >
                        {t('panel.agents.delete')}
                      </button>
                    </>
                  )}
                </div>
                {broken && (
                  <div className="settings-card-error">
                    <div>{t('panel.agents.diagnostic')}</div>
                    {preset.diagnostics.map((diagnostic, index) => (
                      <div key={`${diagnostic.path}:${index}`}>
                        {diagnostic.path
                          ? `${diagnostic.path}: ${diagnostic.message}`
                          : diagnostic.message}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}

function PresetCreateForm({
  createMinimal,
  onCreated,
  onCancel,
}: {
  createMinimal: (input: CreateMinimalPresetInput) => Promise<PresetSummary>
  onCreated: () => void
  onCancel: () => void
}) {
  const t = useT('settingsPanel')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [prompt, setPrompt] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (!name.trim() || !description.trim()) {
      setError(t('panel.agents.createRequired'))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await createMinimal({
        name: name.trim(),
        description: description.trim(),
        prompt: prompt.trim(),
      })
      onCreated()
    } catch (e) {
      setError(t('panel.agents.createFailed', { error: formatError(e) }))
      setSaving(false)
    }
  }

  return (
    <div className="agent-def-form" role="dialog" aria-label={t('panel.agents.newPresetTitle')}>
      <div className="settings-section-head">
        <h4>{t('panel.agents.newPresetTitle')}</h4>
        <div className="settings-section-head-actions">
          <button className="btn btn-sm" onClick={onCancel} disabled={saving}>
            {t('action.cancel')}
          </button>
          <button
            className="btn btn-sm btn-primary"
            onClick={() => void submit()}
            disabled={saving}
          >
            {t('panel.agents.createMinimal')}
          </button>
        </div>
      </div>

      {error && <div className="settings-card-error">{error}</div>}

      <fieldset className="settings-section">
        <legend>{t('panel.agents.basic')}</legend>
        <label className="settings-field">
          <span>{t('panel.agents.name')}</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="settings-field">
          <span>{t('panel.agents.description')}</span>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label className="settings-field">
          <span>{t('panel.agents.promptOptional')}</span>
          <textarea
            rows={4}
            value={prompt}
            placeholder={t('panel.agents.promptHint')}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>
      </fieldset>
    </div>
  )
}

function PresetYamlEditor({
  name,
  onSaved,
  onCancel,
}: {
  name: string
  onSaved: () => void | Promise<void>
  onCancel: () => void
}) {
  const t = useT('settingsPanel')
  const [yaml, setYaml] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void api
      .get<{ yaml: string }>(`/presets/${encodeURIComponent(name)}`)
      .then((r) => {
        if (!cancelled) setYaml(r.yaml)
      })
      .catch((e) => {
        if (!cancelled) {
          setYaml('')
          setError(t('panel.agents.loadYamlFailed', { error: formatError(e) }))
        }
      })
    return () => {
      cancelled = true
    }
  }, [name, t])

  const save = async () => {
    if (yaml === null) return
    setSaving(true)
    setError(null)
    try {
      await api.put(`/presets/${encodeURIComponent(name)}`, { yaml })
      await onSaved()
    } catch (e) {
      setError(t('panel.agents.saveYamlFailed', { error: formatError(e) }))
      setSaving(false)
    }
  }

  return (
    <div
      className="agent-def-form"
      role="dialog"
      aria-label={t('panel.agents.editTitle', { name })}
    >
      <div className="settings-section-head">
        <h4>{t('panel.agents.editTitle', { name })}</h4>
        <div className="settings-section-head-actions">
          <button className="btn btn-sm" onClick={onCancel} disabled={saving}>
            {t('action.cancel')}
          </button>
          <button
            className="btn btn-sm btn-primary"
            onClick={() => void save()}
            disabled={saving || yaml === null}
          >
            {t('panel.agents.save')}
          </button>
        </div>
      </div>

      {error && <div className="settings-card-error">{error}</div>}

      <fieldset className="settings-section">
        <legend>{t('panel.agents.yamlEditor')}</legend>
        {yaml === null ? (
          <div className="settings-note">{t('panel.agents.loadingYaml')}</div>
        ) : (
          <label className="settings-field">
            <span>{t('panel.agents.yamlEditor')}</span>
            <textarea
              rows={18}
              spellCheck={false}
              value={yaml}
              onChange={(e) => setYaml(e.target.value)}
            />
          </label>
        )}
      </fieldset>
    </div>
  )
}