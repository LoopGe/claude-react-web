// Full preset editor: the YAML source plus the resolved composition preview.
//
// The YAML tab validates through POST /presets/validate (parse-only) before
// PUT /presets/:name writes. Error diagnostics disable Save; warnings never
// do. Built-in presets are read-only — no validate/save and a read-only
// textarea. The Preview tab resolves the SAVED preset, so unsaved edits are
// called out instead of silently shown as if they were applied.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type {
  AgentPresetDiagnostic,
  PresetSummary,
  ResolvedPreset,
} from '../../../shared/agent-preset'
import type { AgentMcpServerSpec } from '../../../shared/agent-definitions'
import { api } from '../../hooks/useApi'
import { useT, type TFunction } from '../../i18n/useT'
import { formatError } from '../../utils/format-error'

export interface AgentPresetEditorProps {
  name: string
  /** Known from the catalog card, so the first paint is already read-only. */
  builtin?: boolean
  onSaved: () => void | Promise<void>
  onCancel: () => void
}

type Tab = 'yaml' | 'preview'

interface PresetDetail {
  preset: PresetSummary
  yaml: string
  diagnostics: AgentPresetDiagnostic[]
}

function hasErrors(diagnostics: readonly AgentPresetDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error')
}

function isDiagnostic(value: unknown): value is AgentPresetDiagnostic {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<AgentPresetDiagnostic>
  return (
    typeof candidate.path === 'string' &&
    typeof candidate.message === 'string' &&
    (candidate.severity === 'error' || candidate.severity === 'warning')
  )
}

/** Error responses carry `{ error, diagnostics }`; read the untrusted body. */
function diagnosticsFromError(error: unknown): AgentPresetDiagnostic[] {
  if (typeof error !== 'object' || error === null) return []
  const body = (error as { body?: unknown }).body
  if (typeof body !== 'object' || body === null) return []
  const diagnostics = (body as { diagnostics?: unknown }).diagnostics
  if (!Array.isArray(diagnostics)) return []
  return diagnostics.filter(isDiagnostic)
}

export function AgentPresetEditor({
  name,
  builtin = false,
  onSaved,
  onCancel,
}: AgentPresetEditorProps) {
  const t = useT('settingsPanel')
  const [tab, setTab] = useState<Tab>('yaml')
  const [yaml, setYaml] = useState<string | null>(null)
  const [savedYaml, setSavedYaml] = useState<string | null>(null)
  const [validatedYaml, setValidatedYaml] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [source, setSource] = useState<'builtin' | 'custom'>(builtin ? 'builtin' : 'custom')
  const [diagnostics, setDiagnostics] = useState<AgentPresetDiagnostic[]>([])
  const [error, setError] = useState<string | null>(null)
  const [validating, setValidating] = useState(false)
  const [saving, setSaving] = useState(false)

  const [preview, setPreview] = useState<ResolvedPreset | null>(null)
  const [previewDiagnostics, setPreviewDiagnostics] = useState<AgentPresetDiagnostic[]>([])
  const [previewError, setPreviewError] = useState<string | null>(null)

  // The load effect must not re-run on a locale switch: that would clobber
  // unsaved YAML. The error message still needs the current translator.
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])

  useEffect(() => {
    let cancelled = false
    void api
      .get<PresetDetail>(`/presets/${encodeURIComponent(name)}`)
      .then((detail) => {
        if (cancelled) return
        setYaml(detail.yaml)
        setSavedYaml(detail.yaml)
        // The server parsed the stored YAML to answer this request, so the
        // loaded draft starts out validated and saveable without a re-validate.
        setValidatedYaml(detail.yaml)
        setDiagnostics(detail.diagnostics ?? [])
        setLoadFailed(false)
        setError(null)
        if (detail.preset?.source) setSource(detail.preset.source)
      })
      .catch((cause) => {
        if (cancelled) return
        setYaml('')
        setSavedYaml('')
        setValidatedYaml(null)
        setDiagnostics([])
        setLoadFailed(true)
        setError(tRef.current('panel.agents.loadYamlFailed', { error: formatError(cause) }))
      })
    return () => {
      cancelled = true
    }
  }, [name])

  // The resolver only sees persisted YAML, so re-read it on every visit to the
  // tab: a save elsewhere (or on this editor) is reflected on the next visit.
  useEffect(() => {
    if (tab !== 'preview') return
    let cancelled = false
    void api
      .get<{ preset: ResolvedPreset }>(`/presets/${encodeURIComponent(name)}/resolved`)
      .then((result) => {
        if (cancelled) return
        setPreview(result.preset)
        setPreviewDiagnostics(result.preset.diagnostics ?? [])
        setPreviewError(null)
      })
      .catch((cause) => {
        if (cancelled) return
        setPreview(null)
        setPreviewDiagnostics(diagnosticsFromError(cause))
        setPreviewError(formatError(cause))
      })
    return () => {
      cancelled = true
    }
  }, [tab, name])

  const readOnly = source === 'builtin'
  const blocked = hasErrors(diagnostics)
  const saveAllowed =
    yaml !== null && !loadFailed && yaml === validatedYaml && !blocked
  const dirty = yaml !== null && savedYaml !== null && yaml !== savedYaml

  const validate = async () => {
    if (yaml === null) return
    setValidating(true)
    setError(null)
    try {
      const result = await api.post<{ diagnostics: AgentPresetDiagnostic[] }>(
        '/presets/validate',
        { yaml },
      )
      setDiagnostics(result.diagnostics ?? [])
      setValidatedYaml(yaml)
    } catch (cause) {
      setError(t('panel.agents.validateFailed', { error: formatError(cause) }))
    } finally {
      setValidating(false)
    }
  }

  const save = async () => {
    if (!saveAllowed || readOnly) return
    setSaving(true)
    setError(null)
    try {
      await api.put(`/presets/${encodeURIComponent(name)}`, { yaml })
      setSavedYaml(yaml)
      await onSaved()
    } catch (cause) {
      const bodyDiagnostics = diagnosticsFromError(cause)
      if (bodyDiagnostics.length > 0) setDiagnostics(bodyDiagnostics)
      setError(t('panel.agents.saveYamlFailed', { error: formatError(cause) }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="agent-def-form" role="dialog" aria-label={t('panel.agents.editTitle', { name })}>
      <div className="settings-section-head">
        <h4>{t('panel.agents.editTitle', { name })}</h4>
        <div className="settings-section-head-actions">
          <button className="btn btn-sm" onClick={onCancel} disabled={saving}>
            {t('action.cancel')}
          </button>
          {!readOnly && (
            <button
              className="btn btn-sm"
              onClick={() => void validate()}
              disabled={validating || saving || yaml === null}
            >
              {validating ? t('panel.agents.validating') : t('panel.agents.validate')}
            </button>
          )}
          {!readOnly && (
            <button
              className="btn btn-sm btn-primary"
              onClick={() => void save()}
              disabled={saving || validating || !saveAllowed}
            >
              {t('panel.agents.save')}
            </button>
          )}
        </div>
      </div>

      {error && <div className="settings-card-error">{error}</div>}

      <div
        className="global-settings-tabs"
        role="tablist"
        aria-label={t('panel.agents.editTitle', { name })}
      >
        <button
          role="tab"
          aria-selected={tab === 'yaml'}
          className={`global-settings-tab${tab === 'yaml' ? ' active' : ''}`}
          onClick={() => setTab('yaml')}
        >
          {t('panel.agents.yamlTab')}
        </button>
        <button
          role="tab"
          aria-selected={tab === 'preview'}
          className={`global-settings-tab${tab === 'preview' ? ' active' : ''}`}
          onClick={() => setTab('preview')}
        >
          {t('panel.agents.previewTab')}
        </button>
      </div>

      {tab === 'yaml' ? (
        <div role="tabpanel" aria-label={t('panel.agents.yamlTab')}>
          <fieldset className="settings-section">
            <legend>{t('panel.agents.yamlEditor')}</legend>
            {readOnly && (
              <div className="settings-note">{t('panel.agents.builtinReadOnly')}</div>
            )}
            {yaml === null ? (
              <div className="settings-note">{t('panel.agents.loadingYaml')}</div>
            ) : (
              <label className="settings-field">
                <span>{t('panel.agents.yamlEditor')}</span>
                <textarea
                  aria-label={t('panel.agents.yamlEditor')}
                  rows={18}
                  spellCheck={false}
                  readOnly={readOnly}
                  value={yaml}
                  onChange={(e) => {
                    setYaml(e.target.value)
                    setValidatedYaml(null)
                    setDiagnostics([])
                  }}
                />
              </label>
            )}
          </fieldset>
          {diagnostics.length > 0 && <DiagnosticList diagnostics={diagnostics} />}
        </div>
      ) : (
        <div role="tabpanel" aria-label={t('panel.agents.previewTab')}>
          {dirty && !readOnly && (
            <div className="settings-note">{t('panel.agents.previewDirty')}</div>
          )}
          {previewError !== null ? (
            <div className="settings-card-error">
              {t('panel.agents.previewFailed', { error: previewError })}
            </div>
          ) : preview === null ? (
            <div className="settings-note">{t('panel.agents.previewLoading')}</div>
          ) : (
            <ResolvedPreview preset={preview} />
          )}
          {previewDiagnostics.length > 0 && (
            <DiagnosticList diagnostics={previewDiagnostics} />
          )}
        </div>
      )}
    </div>
  )
}

function diagnosticText(
  diagnostic: AgentPresetDiagnostic,
  t: TFunction<'settingsPanel'>,
): string {
  const parts: string[] = []
  if (diagnostic.severity === 'warning') parts.push(t('panel.agents.warning'))
  if (diagnostic.line !== undefined) {
    parts.push(
      diagnostic.column !== undefined
        ? t('panel.agents.diagnosticLineColumn', {
            line: diagnostic.line,
            column: diagnostic.column,
          })
        : t('panel.agents.diagnosticLine', { line: diagnostic.line }),
    )
  }
  parts.push(
    diagnostic.path ? `${diagnostic.path}: ${diagnostic.message}` : diagnostic.message,
  )
  return parts.join(' · ')
}

function DiagnosticList({ diagnostics }: { diagnostics: AgentPresetDiagnostic[] }) {
  const t = useT('settingsPanel')
  const errors = hasErrors(diagnostics)
  return (
    <div className={errors ? 'settings-card-error' : 'settings-note'} role="status">
      <div>{t('panel.agents.diagnostic')}</div>
      {diagnostics.map((diagnostic, index) => (
        <div key={`${diagnostic.path}:${diagnostic.message}:${index}`}>
          {diagnosticText(diagnostic, t)}
        </div>
      ))}
    </div>
  )
}

function PreviewRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="settings-field">
      <span>{label}</span>
      <div>{children}</div>
    </div>
  )
}

function Chips({ items, fallback }: { items?: string[]; fallback: string }) {
  if (!items || items.length === 0) return <span className="hint">{fallback}</span>
  return (
    <span>
      {items.map((item, index) => (
        <span key={item} className="settings-card-badge">
          <code>{item}</code>
          {index < items.length - 1 ? ' ' : ''}
        </span>
      ))}
    </span>
  )
}

/** `undefined` inherits the session default; `[]` explicitly disables. */
function SelectionChips({
  items,
  inherit,
  none,
}: {
  items?: string[]
  inherit: string
  none: string
}) {
  if (items === undefined) return <span className="hint">{inherit}</span>
  if (items.length === 0) return <span className="hint">{none}</span>
  return <Chips items={items} fallback={none} />
}

function ToolServers({ servers }: { servers?: Record<string, boolean> }) {
  const t = useT('settingsPanel')
  if (servers === undefined) {
    return <span className="hint">{t('panel.agents.previewInherit')}</span>
  }
  const entries = Object.entries(servers)
  if (entries.length === 0) {
    return <span className="hint">{t('panel.agents.previewNone')}</span>
  }
  return (
    <span>
      {entries.map(([server, enabled], index) => (
        <span key={server} className="settings-card-badge">
          <code>{server}</code> {enabled ? t('panel.agents.previewOn') : t('panel.agents.previewOff')}
          {index < entries.length - 1 ? ' ' : ''}
        </span>
      ))}
    </span>
  )
}

function mcpServerName(spec: AgentMcpServerSpec): string {
  return typeof spec === 'string' ? spec : Object.keys(spec).join(', ')
}

function ResolvedPreview({ preset }: { preset: ResolvedPreset }) {
  const t = useT('settingsPanel')
  const { definition, session } = preset
  return (
    <>
      <fieldset className="settings-section">
        <legend>{t('panel.agents.previewPersona')}</legend>
        <PreviewRow label={t('panel.agents.description')}>
          {definition.description || <span className="hint">{t('panel.agents.previewNone')}</span>}
        </PreviewRow>
        <PreviewRow label={t('panel.agents.prompt')}>
          {definition.prompt ? (
            <pre className="diag-stderr">{definition.prompt}</pre>
          ) : (
            <span className="hint">{t('panel.agents.previewNone')}</span>
          )}
        </PreviewRow>
      </fieldset>

      <fieldset className="settings-section">
        <legend>{t('panel.agents.previewCapabilities')}</legend>
        <PreviewRow label={t('panel.agents.tools')}>
          <Chips items={definition.tools} fallback={t('panel.agents.default')} />
        </PreviewRow>
        {definition.disallowedTools !== undefined && definition.disallowedTools.length > 0 && (
          <PreviewRow label={t('panel.agents.disallowedTools')}>
            <Chips items={definition.disallowedTools} fallback={t('panel.agents.previewNone')} />
          </PreviewRow>
        )}
        <PreviewRow label={t('panel.agents.skills')}>
          <Chips items={definition.skills} fallback={t('panel.agents.previewNone')} />
        </PreviewRow>
        <PreviewRow label={t('panel.agents.mcpServers')}>
          <Chips
            items={definition.mcpServers?.map(mcpServerName)}
            fallback={t('panel.agents.previewNone')}
          />
        </PreviewRow>
        <PreviewRow label={t('panel.agents.model')}>
          {definition.model ?? <span className="hint">{t('panel.agents.default')}</span>}
        </PreviewRow>
        <PreviewRow label={t('panel.agents.effort')}>
          {definition.effort === undefined ? (
            <span className="hint">{t('panel.agents.default')}</span>
          ) : (
            String(definition.effort)
          )}
        </PreviewRow>
        <PreviewRow label={t('panel.agents.permissionMode')}>
          {definition.permissionMode ?? (
            <span className="hint">{t('panel.agents.permissionInherit')}</span>
          )}
        </PreviewRow>
      </fieldset>

      <fieldset className="settings-section">
        <legend>{t('panel.agents.previewComposition')}</legend>
        <PreviewRow label={t('panel.agents.toolServers')}>
          <ToolServers servers={session.firstPartyTools} />
        </PreviewRow>
        <PreviewRow label={t('panel.agents.contributionSources')}>
          <SelectionChips
            items={session.enabledPlugins}
            inherit={t('panel.agents.previewInherit')}
            none={t('panel.agents.previewNone')}
          />
        </PreviewRow>
        <PreviewRow label={t('panel.agents.compositionMcpServers')}>
          <SelectionChips
            items={session.enabledMcpServers}
            inherit={t('panel.agents.previewInherit')}
            none={t('panel.agents.previewNone')}
          />
        </PreviewRow>
      </fieldset>
    </>
  )
}