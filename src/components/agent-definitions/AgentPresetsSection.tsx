// Settings "Agents" tab: the YAML preset catalog.
//
// Built-in presets are read-only (view only, no edit/delete); custom presets
// expose the editor and delete. Both sources can open the editor — built-in
// presets land in its read-only mode. "New preset" either creates from the
// minimal name/description/prompt shape or copies an existing preset's full
// document into a new standalone preset.

import { useEffect, useRef, useState } from 'react'
import type { CreateMinimalPresetInput } from '../../hooks/usePresets'
import {
  parseAgentPresetYaml,
  serializeAgentPreset,
  type AgentPresetDiagnostic,
  type AgentPresetDocument,
  type PresetSummary,
} from '../../../shared/agent-preset'
import { api } from '../../hooks/useApi'
import { useT } from '../../i18n/useT'
import { formatError } from '../../utils/format-error'
import { AgentPresetEditor } from './AgentPresetEditor'
import { Input, Select, Textarea } from '../ui/FormControls'

type View = { kind: 'list' } | { kind: 'create' } | { kind: 'edit'; name: string }

export interface AgentPresetsSectionProps {
  presets: PresetSummary[]
  error?: string | null
  disabled?: boolean
  remove: (name: string) => void
  /** Re-reads the catalog after a create/edit save. */
  refresh: () => void | Promise<void>
  createMinimal: (input: CreateMinimalPresetInput) => Promise<PresetSummary>
  createFromYaml: (yaml: string) => Promise<PresetSummary>
  /** Reports whether the list is replaced by the create/edit sub-view. */
  onSubviewChange?: (open: boolean) => void
  /** Project cwd passed to the editor's skill catalog. */
  cwd?: string
}

export function AgentPresetsSection({
  presets,
  error,
  disabled,
  remove,
  refresh,
  createMinimal,
  createFromYaml,
  onSubviewChange,
  cwd,
}: AgentPresetsSectionProps) {
  const t = useT('settingsPanel')
  const [view, setView] = useState<View>({ kind: 'list' })

  useEffect(() => {
    onSubviewChange?.(view.kind !== 'list')
  }, [onSubviewChange, view])
  useEffect(() => () => onSubviewChange?.(false), [onSubviewChange])

  if (view.kind === 'create') {
    return (
      <PresetCreateForm
        presets={presets}
        createMinimal={createMinimal}
        createFromYaml={createFromYaml}
        onCreated={(created) => {
          void refresh()
          setView({ kind: 'edit', name: created.name })
        }}
        onCancel={() => setView({ kind: 'list' })}
      />
    )
  }

  if (view.kind === 'edit') {
    const preset = presets.find((candidate) => candidate.name === view.name)
    return (
      <AgentPresetEditor
        name={view.name}
        builtin={preset?.source === 'builtin'}
        cwd={cwd}
        onSaved={async () => {
          await refresh()
          setView({ kind: 'list' })
        }}
        onCancel={() => setView({ kind: 'list' })}
        onDuplicated={async (duplicatedName) => {
          await refresh()
          setView({ kind: 'edit', name: duplicatedName })
        }}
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
                className="btn btn-sm btn-primary"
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
            const hasErrors = preset.diagnostics.some(
              (diagnostic) => diagnostic.severity === 'error',
            )
            const hasWarnings = !hasErrors && preset.diagnostics.length > 0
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
                  {hasErrors && (
                    <span className="settings-card-badge warn">
                      {t('panel.agents.brokenBadge')}
                    </span>
                  )}
                  {hasWarnings && (
                    <span className="settings-card-badge">
                      {t('panel.agents.warningsBadge')}
                    </span>
                  )}
                  {builtin ? (
                    <button
                      className="btn btn-sm"
                      disabled={disabled}
                      onClick={() => setView({ kind: 'edit', name: preset.name })}
                    >
                      {t('panel.agents.view')}
                    </button>
                  ) : (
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
                {preset.diagnostics.length > 0 && (
                  <div className={hasErrors ? 'settings-card-error' : 'settings-note'}>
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
  presets,
  createMinimal,
  createFromYaml,
  onCreated,
  onCancel,
}: {
  presets: PresetSummary[]
  createMinimal: (input: CreateMinimalPresetInput) => Promise<PresetSummary>
  createFromYaml: (yaml: string) => Promise<PresetSummary>
  onCreated: (created: PresetSummary) => void
  onCancel: () => void
}) {
  const t = useT('settingsPanel')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [prompt, setPrompt] = useState('')
  const [baseName, setBaseName] = useState('')
  const [baseDoc, setBaseDoc] = useState<AgentPresetDocument | null>(null)
  const [loadingBase, setLoadingBase] = useState(false)
  const [baseError, setBaseError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const baseRequestRef = useRef(0)

  useEffect(() => () => {
    baseRequestRef.current += 1
  }, [])

  const selectBase = async (next: string) => {
    const requestId = ++baseRequestRef.current
    setBaseName(next)
    setBaseDoc(null)
    setBaseError(null)
    setError(null)
    setName('')
    setDescription('')
    setPrompt('')
    if (!next) {
      setLoadingBase(false)
      return
    }
    setLoadingBase(true)
    try {
      const detail = await api.get<{ yaml: string; diagnostics?: AgentPresetDiagnostic[] }>(
        `/presets/${encodeURIComponent(next)}`,
      )
      if (requestId !== baseRequestRef.current) return
      const errors = (detail.diagnostics ?? []).filter(
        (diagnostic) => diagnostic.severity === 'error',
      )
      if (errors.length > 0) {
        setBaseName('')
        setBaseError(t('panel.agents.createFromFailed', { error: errors[0].message }))
        return
      }
      const parsed = parseAgentPresetYaml(detail.yaml)
      if (!parsed.doc) {
        setBaseName('')
        setBaseError(
          t('panel.agents.createFromFailed', {
            error: parsed.diagnostics[0]?.message ?? '',
          }),
        )
        return
      }
      setBaseDoc(parsed.doc)
      setName(`${parsed.doc.name}-copy`)
      setDescription(parsed.doc.description)
      setPrompt(parsed.doc.prompt)
    } catch (cause) {
      if (requestId !== baseRequestRef.current) return
      setBaseName('')
      setBaseError(t('panel.agents.createFromFailed', { error: formatError(cause) }))
    } finally {
      if (requestId === baseRequestRef.current) setLoadingBase(false)
    }
  }

  const submit = async () => {
    if (!name.trim() || !description.trim() || (baseDoc && !prompt.trim())) {
      setError(
        t(baseDoc ? 'panel.agents.createRequiredPrompt' : 'panel.agents.createRequired'),
      )
      return
    }
    setSaving(true)
    setError(null)
    try {
      const created = baseDoc
        ? await createFromYaml(
            serializeAgentPreset({
              ...baseDoc,
              name: name.trim(),
              description: description.trim(),
              prompt: prompt.trim(),
            }),
          )
        : await createMinimal({
            name: name.trim(),
            description: description.trim(),
            prompt: prompt.trim(),
          })
      onCreated(created)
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
            disabled={saving || loadingBase || (baseName !== '' && !baseDoc)}
          >
            {t('panel.agents.createMinimal')}
          </button>
        </div>
      </div>

      {error && <div className="settings-card-error">{error}</div>}

      <div className="settings-note">{t('panel.agents.createHint')}</div>

      <fieldset className="settings-section">
        <legend>{t('panel.agents.basic')}</legend>
        <label className="settings-field">
          <span>{t('panel.agents.createFrom')}</span>
          <Select
            value={baseName}
            disabled={saving || loadingBase}
            aria-label={t('panel.agents.createFrom')}
            onChange={(e) => void selectBase(e.target.value)}
          >
            <option value="">{t('panel.agents.createFromBlank')}</option>
            {presets.map((preset) => (
              <option key={preset.name} value={preset.name}>
                {preset.name}
              </option>
            ))}
          </Select>
          <span className="hint">
            {loadingBase
              ? t('panel.agents.loadingYaml')
              : t('panel.agents.createFromHint')}
          </span>
          {baseError && <div className="settings-card-error">{baseError}</div>}
        </label>
        <label className="settings-field">
          <span>{t('panel.agents.name')}</span>
          <Input
            type="text"
            value={name}
            disabled={loadingBase || saving}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="settings-field">
          <span>{t('panel.agents.description')}</span>
          <Input
            type="text"
            value={description}
            disabled={loadingBase || saving}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label className="settings-field">
          <span>{baseDoc ? t('panel.agents.prompt') : t('panel.agents.promptOptional')}</span>
          <Textarea
            rows={4}
            value={prompt}
            disabled={loadingBase || saving}
            onChange={(e) => setPrompt(e.target.value)}
          />
          {!baseDoc && <span className="hint">{t('panel.agents.promptHint')}</span>}
        </label>
      </fieldset>
    </div>
  )
}
