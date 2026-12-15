// Full preset editor: a visual configuration form, the resolved composition
// preview, and the raw YAML as an advanced escape hatch. The visual form is
// the default — users pick tools, skills, MCP servers, model, effort and
// permission mode from controls instead of writing YAML. YAML edits validate
// through POST /presets/validate (parse-only) before PUT /presets/:name.
// Built-in presets are read-only and can be duplicated into a custom preset.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  parseAgentPresetYaml,
  serializeAgentPreset,
  type AgentPresetComposition,
  type AgentPresetDocument,
  type AgentPresetDiagnostic,
  type PresetSummary,
  type ResolvedPreset,
} from '../../../shared/agent-preset'
import type { AgentMcpServerSpec } from '../../../shared/agent-definitions'
import { api } from '../../hooks/useApi'
import { useModelOptions } from '../../hooks/useModelOptions'
import { useT, type TFunction } from '../../i18n/useT'
import { formatError } from '../../utils/format-error'
import { SettingsRow } from '../SettingsRow'
import { AgentPresetConfig } from './AgentPresetConfig'

export interface AgentPresetEditorProps {
  name: string
  /** Known from the catalog card, so the first paint is already read-only. */
  builtin?: boolean
  onSaved: () => void | Promise<void>
  onCancel: () => void
  /** Catalog for the "Based on" picker and duplicate-name feedback. */
  presets?: PresetSummary[]
  /** Project cwd for the project-scoped skill list. */
  cwd?: string
  /** Called after a built-in is duplicated; receives the new custom name. */
  onDuplicated?: (name: string) => void | Promise<void>
}

type Tab = 'configure' | 'preview' | 'yaml'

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
  onDuplicated,
  presets = [],
  cwd,
}: AgentPresetEditorProps) {
  const t = useT('settingsPanel')
  const [tab, setTab] = useState<Tab>('configure')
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

  const { models } = useModelOptions('', true)
  const [copyName, setCopyName] = useState(`${name}-copy`)
  const [copying, setCopying] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)

  const parsed = useMemo(
    () => (yaml === null ? null : parseAgentPresetYaml(yaml)),
    [yaml],
  )
  const doc = parsed?.doc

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
    yaml !== null && !loadFailed && yaml === validatedYaml && !blocked && doc !== undefined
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

  /** Visual form edits serialize straight into the YAML draft, so the YAML
   *  tab always shows the same document and Save needs no separate validate. */
  const updateDoc = (patch: Partial<AgentPresetDocument>) => {
    if (!doc || readOnly) return
    const next: AgentPresetDocument = { ...doc, ...patch, enabled: true }
    const nextYaml = serializeAgentPreset(next)
    setYaml(nextYaml)
    setValidatedYaml(nextYaml)
    setDiagnostics([])
    setError(null)
  }

  const updateComposition = (patch: Partial<AgentPresetComposition>) => {
    if (!doc || readOnly) return
    const merged = { ...(doc.composition ?? {}), ...patch }
    const cleaned = Object.fromEntries(
      Object.entries(merged).filter(([, value]) => value !== undefined),
    ) as AgentPresetComposition
    updateDoc({ composition: Object.keys(cleaned).length > 0 ? cleaned : undefined })
  }

  const duplicate = async () => {
    if (!doc || !copyName.trim()) {
      setCopyError(t('panel.agents.copyNameRequired'))
      return
    }
    setCopying(true)
    setCopyError(null)
    try {
      const nextName = copyName.trim()
      const copyYaml = serializeAgentPreset({ ...doc, name: nextName })
      await api.post('/presets', { yaml: copyYaml })
      await (onDuplicated ?? onSaved)(nextName)
    } catch (cause) {
      setCopyError(t('panel.agents.copyFailed', { error: formatError(cause) }))
    } finally {
      setCopying(false)
    }
  }

  const title = readOnly
    ? t('panel.agents.viewTitle', { name })
    : t('panel.agents.editTitle', { name })
  const saveDisabled = saving || validating || !saveAllowed || !dirty

  return (
    <div className="agent-def-form preset-editor" role="dialog" aria-label={title}>
      <div className="settings-section-head">
        <h4>
          {title}
          {readOnly && (
            <span className="settings-card-badge built-in">{t('panel.agents.builtin')}</span>
          )}
        </h4>
        <div className="settings-section-head-actions">
          <button className="btn btn-sm" onClick={onCancel} disabled={saving || copying}>
            {readOnly ? t('action.close') : t('action.cancel')}
          </button>
          {!readOnly && tab === 'yaml' && (
            <button
              className="btn btn-sm"
              onClick={() => void validate()}
              disabled={validating || saving || yaml === null}
            >
              {validating ? t('panel.agents.validating') : t('panel.agents.validate')}
            </button>
          )}
          {!readOnly && tab !== 'preview' && (
            <button
              className="btn btn-sm btn-primary"
              onClick={() => void save()}
              disabled={saveDisabled}
            >
              {t('panel.agents.save')}
            </button>
          )}
        </div>
      </div>

      {error && <div className="settings-card-error">{error}</div>}

      <div className="global-settings-tabs" role="tablist" aria-label={title}>
        <button
          role="tab"
          aria-selected={tab === 'configure'}
          className={`global-settings-tab${tab === 'configure' ? ' active' : ''}`}
          onClick={() => setTab('configure')}
        >
          {t('panel.agents.configureTab')}
        </button>
        <button
          role="tab"
          aria-selected={tab === 'preview'}
          className={`global-settings-tab${tab === 'preview' ? ' active' : ''}`}
          onClick={() => setTab('preview')}
        >
          {t('panel.agents.previewTab')}
        </button>
        <button
          role="tab"
          aria-selected={tab === 'yaml'}
          className={`global-settings-tab${tab === 'yaml' ? ' active' : ''}`}
          onClick={() => setTab('yaml')}
        >
          {t('panel.agents.yamlTab')}
        </button>
      </div>

      {tab === 'configure' ? (
        <div role="tabpanel" aria-label={t('panel.agents.configureTab')} className="preset-tabpanel">
          {yaml === null ? (
            <div className="settings-note">{t('panel.agents.loadingYaml')}</div>
          ) : doc === undefined ? (
            <div className="preset-config-broken">
              <div className="settings-card-error">{t('panel.agents.yamlBrokenConfigure')}</div>
              <button className="btn btn-sm" onClick={() => setTab('yaml')}>
                {t('panel.agents.fixInYaml')}
              </button>
            </div>
          ) : (
            <>
              <div className="settings-note preset-config-hint">
                {readOnly ? t('panel.agents.builtinReadOnly') : t('panel.agents.configHint')}
              </div>
              <AgentPresetConfig
                doc={doc}
                readOnly={readOnly}
                presets={presets}
                models={models}
                cwd={cwd}
                onChange={updateDoc}
                onCompositionChange={updateComposition}
              />
              {readOnly && (
                <section className="preset-config-group">
                  <h4>{t('panel.agents.copyToCustom')}</h4>
                  <SettingsRow
                    title={t('panel.agents.copyName')}
                    hint={t('panel.agents.copyToCustomHint')}
                    stack
                  >
                    <input
                      type="text"
                      value={copyName}
                      aria-label={t('panel.agents.copyName')}
                      onChange={(e) => setCopyName(e.target.value)}
                    />
                    <button
                      className="btn btn-sm btn-primary"
                      onClick={() => void duplicate()}
                      disabled={copying || !copyName.trim()}
                    >
                      {copying ? t('panel.agents.copying') : t('panel.agents.copyToCustomAction')}
                    </button>
                    {copyError && <div className="settings-card-error">{copyError}</div>}
                  </SettingsRow>
                </section>
              )}
            </>
          )}
        </div>
      ) : tab === 'preview' ? (
        <div role="tabpanel" aria-label={t('panel.agents.previewTab')} className="preset-tabpanel">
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
      ) : (
        <div role="tabpanel" aria-label={t('panel.agents.yamlTab')} className="preset-tabpanel">
          <section className="settings-section">
            <div className="settings-note">
              {readOnly ? t('panel.agents.builtinReadOnly') : t('panel.agents.yamlHint')}
            </div>
            {yaml === null ? (
              <div className="settings-note">{t('panel.agents.loadingYaml')}</div>
            ) : (
              <textarea
                className="preset-yaml"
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
            )}
          </section>
          {diagnostics.length > 0 && <DiagnosticList diagnostics={diagnostics} />}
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
    <SettingsRow title={label} stack>
      {children}
    </SettingsRow>
  )
}

function Chips({ items, fallback }: { items?: string[]; fallback: string }) {
  if (!items || items.length === 0) return <span className="hint">{fallback}</span>
  return (
    <span className="preset-chips">
      {items.map((item) => (
        <span key={item} className="settings-card-badge">
          <code>{item}</code>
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
    <span className="preset-chips">
      {entries.map(([server, enabled]) => (
        <span key={server} className="settings-card-badge">
          <code>{server}</code> {enabled ? t('panel.agents.previewOn') : t('panel.agents.previewOff')}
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
      <section className="preset-preview-group">
        <h4>{t('panel.agents.previewPersona')}</h4>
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
      </section>

      <section className="preset-preview-group">
        <h4>{t('panel.agents.previewCapabilities')}</h4>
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
      </section>

      <section className="preset-preview-group">
        <h4>{t('panel.agents.previewComposition')}</h4>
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
      </section>
    </>
  )
}