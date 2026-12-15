// Visual preset editor: every common field is a control, never a YAML token.
// The YAML tab stays available for advanced fields (hooks, observer, inline
// MCP configs, …), but creating or tuning an agent should not require knowing
// tool names, model ids, permission modes, or skill names by heart.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type {
  AgentPresetComposition,
  AgentPresetDocument,
  AgentPresetThinking,
  PresetSummary,
} from '../../../shared/agent-preset'
import type { SkillRecord } from '../../../shared/skills'
import { resolveLocalizedText, type LocalizedText } from '../../../shared/app-plugins/localized-text'
import type { ModelOption } from '../../hooks/useModelOptions'
import {
  PERMISSION_PRESETS,
  canonicalModeForPreset,
  presetForMode,
  type PermissionPresetId,
} from '../../../shared/permission-modes'
import { NATIVE_TOOL_OPTIONS } from '../../../shared/native-tool-options'
import { mcpToolFqn } from '../../../shared/mcp-fqn'
import { api } from '../../hooks/useApi'
import { useLocale, useT } from '../../i18n/useT'
import { formatError } from '../../utils/format-error'
import { SettingsRow } from '../SettingsRow'

interface ToolServerInfo {
  id: string
  title?: LocalizedText
  description?: LocalizedText
  defaultEnabled?: boolean
  tools?: Array<{ name: string; description?: string }>
}

interface McpServerMeta {
  name: string
  enabled?: boolean
}

interface ContributionSourceInfo {
  sourceId: string
  name: string
  description?: string
  selectionKey?: string
}

interface CheckOption {
  value: string
  label: string
  hint?: string
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export interface AgentPresetConfigProps {
  doc: AgentPresetDocument
  readOnly: boolean
  presets: PresetSummary[]
  models: ModelOption[]
  cwd?: string
  onChange: (patch: Partial<AgentPresetDocument>) => void
  onCompositionChange: (patch: Partial<AgentPresetComposition>) => void
}

function ConfigSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="preset-config-group">
      <h4>{title}</h4>
      {children}
    </section>
  )
}

function SummaryChips({ items, fallback }: { items: string[]; fallback: string }) {
  if (items.length === 0) return <span className="hint">{fallback}</span>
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

/** Master "all" checkbox: checked means the field is omitted (inherit/all). */
function AllToggle({
  checked,
  onChange,
  label,
  hint,
  disabled,
  ariaLabel,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  label: string
  hint: string
  disabled: boolean
  ariaLabel: string
}) {
  return (
    <label className="preset-check-all">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        <span className="preset-check-all-label">{label}</span>
        <span className="hint">{hint}</span>
      </span>
    </label>
  )
}

/** Searchable checkbox list with an optional "add a custom value" row. */
function MultiCheck({
  options,
  selected,
  onChange,
  readOnly,
  searchPlaceholder,
  addPlaceholder,
  emptyText,
}: {
  options: CheckOption[]
  selected: string[]
  onChange: (next: string[]) => void
  readOnly: boolean
  searchPlaceholder: string
  addPlaceholder?: string
  emptyText: string
}) {
  const t = useT('settingsPanel')
  const [query, setQuery] = useState('')
  const [draft, setDraft] = useState('')
  const selectedSet = useMemo(() => new Set(selected), [selected])

  const allOptions = useMemo(() => {
    const known = new Set(options.map((option) => option.value))
    const extras: CheckOption[] = selected
      .filter((value) => !known.has(value))
      .map((value) => ({ value, label: value }))
    return [...options, ...extras]
  }, [options, selected])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return allOptions
    return allOptions.filter(
      (option) =>
        option.label.toLowerCase().includes(q) ||
        option.value.toLowerCase().includes(q) ||
        (option.hint ?? '').toLowerCase().includes(q),
    )
  }, [allOptions, query])

  const toggle = (value: string, checked: boolean) => {
    onChange(checked ? [...selected, value] : selected.filter((item) => item !== value))
  }

  const addCustom = () => {
    const value = draft.trim()
    if (!value) return
    if (!selectedSet.has(value)) onChange([...selected, value])
    setDraft('')
  }

  return (
    <div className="preset-check-wrap">
      {allOptions.length > 6 && (
        <input
          type="text"
          className="preset-check-search"
          value={query}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <div className="preset-check-list" role="group">
        {filtered.length === 0 ? (
          <span className="hint">{allOptions.length === 0 ? emptyText : t('panel.agents.noMatches')}</span>
        ) : (
          filtered.map((option) => (
            <label key={option.value} className="preset-check-item">
              <input
                type="checkbox"
                checked={selectedSet.has(option.value)}
                disabled={readOnly}
                onChange={(event) => toggle(option.value, event.target.checked)}
              />
              <span className="preset-check-text">
                <span className="preset-check-label">{option.label}</span>
                {option.hint && <span className="hint">{option.hint}</span>}
              </span>
            </label>
          ))
        )}
      </div>
      {!readOnly && addPlaceholder && (
        <div className="preset-custom-add">
          <input
            type="text"
            value={draft}
            placeholder={addPlaceholder}
            aria-label={addPlaceholder}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                addCustom()
              }
            }}
          />
          <button type="button" className="btn btn-sm" onClick={addCustom} disabled={!draft.trim()}>
            {t('panel.agents.add')}
          </button>
        </div>
      )}
    </div>
  )
}

function thinkingMode(value: AgentPresetThinking | undefined): 'inherit' | 'adaptive' | 'disabled' | 'enabled' {
  if (value === undefined) return 'inherit'
  if (value === 'adaptive') return 'adaptive'
  if (value.type === 'adaptive') return 'adaptive'
  if (value.type === 'disabled') return 'disabled'
  return 'enabled'
}

function thinkingBudget(value: AgentPresetThinking | undefined): number | undefined {
  return typeof value === 'object' && value.type === 'enabled' ? value.budgetTokens : undefined
}

export function AgentPresetConfig({
  doc,
  readOnly,
  presets,
  models,
  cwd,
  onChange,
  onCompositionChange,
}: AgentPresetConfigProps) {
  const t = useT('settingsPanel')
  const tCommon = useT('common')
  const locale = useLocale()
  const localized = useCallback(
    (value: LocalizedText | undefined) => resolveLocalizedText(value, locale) ?? '',
    [locale],
  )
  const [toolServers, setToolServers] = useState<ToolServerInfo[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerMeta[]>([])
  const [skills, setSkills] = useState<SkillRecord[]>([])
  const [sources, setSources] = useState<ContributionSourceInfo[]>([])
  const [catalogError, setCatalogError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      const [toolsRes, mcpRes, skillsRes, sourcesRes] = await Promise.allSettled([
        api.get<{ servers?: ToolServerInfo[] }>('/tool-servers', { signal: controller.signal }),
        api.get<{ servers?: McpServerMeta[] }>('/mcp-config', { signal: controller.signal }),
        api.get<{ skills?: SkillRecord[] }>(
          cwd ? `/skills?cwd=${encodeURIComponent(cwd)}` : '/skills',
          { signal: controller.signal },
        ),
        api.get<{ sources?: ContributionSourceInfo[] }>('/contribution-sources', {
          signal: controller.signal,
        }),
      ])
      if (controller.signal.aborted) return
      const errors: string[] = []
      if (toolsRes.status === 'fulfilled') setToolServers(toolsRes.value?.servers ?? [])
      else errors.push(formatError(toolsRes.reason))
      if (mcpRes.status === 'fulfilled') setMcpServers(mcpRes.value?.servers ?? [])
      else errors.push(formatError(mcpRes.reason))
      if (skillsRes.status === 'fulfilled') setSkills(skillsRes.value?.skills ?? [])
      else errors.push(formatError(skillsRes.reason))
      if (sourcesRes.status === 'fulfilled') setSources(sourcesRes.value?.sources ?? [])
      else errors.push(formatError(sourcesRes.reason))
      setCatalogError(errors.length > 0 ? errors.join('; ') : null)
    }
    void load()
    return () => controller.abort()
  }, [cwd])

  const toolOptions = useMemo<CheckOption[]>(() => {
    const native: CheckOption[] = NATIVE_TOOL_OPTIONS.map((tool) => ({
      value: tool.name,
      label: tool.name,
      hint: tool.description,
    }))
    const serverTools: CheckOption[] = toolServers.flatMap((server) =>
      (server.tools ?? []).map((tool) => ({
        value: mcpToolFqn(server.id, tool.name),
        label: `${localized(server.title) || server.id} · ${tool.name}`,
        hint: tool.description,
      })),
    )
    return [...native, ...serverTools]
  }, [localized, toolServers])

  const skillOptions = useMemo<CheckOption[]>(() => {
    const seen = new Set<string>()
    const options: CheckOption[] = []
    for (const skill of skills) {
      if (skill.valid === false || seen.has(skill.name)) continue
      seen.add(skill.name)
      options.push({ value: skill.name, label: skill.name, hint: skill.description })
    }
    return options
  }, [skills])

  const mcpOptions = useMemo<CheckOption[]>(
    () => mcpServers.map((server) => ({ value: server.name, label: server.name })),
    [mcpServers],
  )

  const sourceOptions = useMemo<CheckOption[]>(
    () =>
      sources
        .filter((source) => typeof source.selectionKey === 'string')
        .map((source) => ({
          value: source.selectionKey!,
          label: source.name,
          hint: source.description,
        })),
    [sources],
  )

  const hasAlwaysOnSources = sources.some((source) => typeof source.selectionKey !== 'string')

  const toolsAll = doc.tools === undefined || doc.tools.includes('*')
  const toolsSelected = toolsAll ? [] : (doc.tools ?? [])
  const skillsAll = doc.skills === undefined
  const skillsSelected = doc.skills ?? []
  const hasInlineMcp = doc.mcpServers?.some((spec) => typeof spec !== 'string') === true
  const mcpAll = doc.mcpServers === undefined
  const mcpSelected = (doc.mcpServers ?? []).filter((spec): spec is string => typeof spec === 'string')

  const composition = doc.composition ?? {}
  const extendsValue = composition.extends ?? ''
  const toolServerOverrides = composition.toolServers ?? {}
  const sourceSelection = composition.contributionSources
  const sourceMode =
    sourceSelection === undefined || sourceSelection === 'inherit'
      ? 'inherit'
      : sourceSelection === 'none'
        ? 'none'
        : 'only'
  const sourceSelected = Array.isArray(sourceSelection) ? sourceSelection : []
  // With no source plugins installed (e.g. claude-plugins removed) the field
  // has nothing to choose; keep it only when a preset explicitly references it
  // so an old YAML selection can still be cleared.
  const hasExplicitSourceSelection =
    sourceSelection !== undefined && sourceSelection !== 'inherit'
  const showContributionSources = sourceOptions.length > 0 || hasExplicitSourceSelection
  const sessionMcpSelection = composition.mcpServers
  const sessionMcpMode =
    sessionMcpSelection === undefined || sessionMcpSelection === 'inherit'
      ? 'inherit'
      : sessionMcpSelection === 'none'
        ? 'none'
        : 'only'
  const sessionMcpSelected = Array.isArray(sessionMcpSelection) ? sessionMcpSelection : []
  const thinkMode = thinkingMode(composition.thinking)
  const thinkBudget = thinkingBudget(composition.thinking)

  const basePresets = presets.filter((preset) => preset.name !== doc.name)

  const permissionPreset = doc.permissionMode ? presetForMode(doc.permissionMode) : ''
  const permissionHint = permissionPreset
    ? tCommon(PERMISSION_PRESETS.find((preset) => preset.id === permissionPreset)!.descriptionKey)
    : undefined

  const modelOptions =
    doc.model && !models.some((model) => model.id === doc.model)
      ? [{ id: doc.model, displayName: doc.model }, ...models]
      : models

  const setToolServer = (serverId: string, value: 'inherit' | 'on' | 'off') => {
    const next = { ...toolServerOverrides }
    if (value === 'inherit') delete next[serverId]
    else next[serverId] = value === 'on'
    onCompositionChange({ toolServers: Object.keys(next).length > 0 ? next : undefined })
  }

  return (
    <div className="preset-config">
      {catalogError && (
        <div className="settings-note preset-catalog-error">
          {t('panel.agents.catalogFailed', { error: catalogError })}
        </div>
      )}

      <ConfigSection title={t('panel.agents.basicSection')}>
        <SettingsRow title={t('panel.agents.name')} hint={t('panel.agents.nameImmutable')} stack>
          <input type="text" value={doc.name} readOnly aria-label={t('panel.agents.name')} />
        </SettingsRow>
        <SettingsRow title={t('panel.agents.description')} stack>
          <input
            type="text"
            value={doc.description}
            readOnly={readOnly}
            aria-label={t('panel.agents.description')}
            onChange={(event) => onChange({ description: event.target.value })}
          />
        </SettingsRow>
        <SettingsRow title={t('panel.agents.prompt')} stack>
          <textarea
            className="preset-prompt"
            rows={8}
            value={doc.prompt}
            readOnly={readOnly}
            aria-label={t('panel.agents.prompt')}
            onChange={(event) => onChange({ prompt: event.target.value })}
          />
        </SettingsRow>
      </ConfigSection>

      <ConfigSection title={t('panel.agents.modelSection')}>
        <SettingsRow title={t('panel.agents.model')} stack>
          <select
            value={doc.model ?? ''}
            disabled={readOnly}
            aria-label={t('panel.agents.model')}
            onChange={(event) => onChange({ model: event.target.value || undefined })}
          >
            <option value="">{t('panel.agents.inheritDefault')}</option>
            {modelOptions.map((model) => (
              <option key={model.id} value={model.id}>
                {model.displayName ? `${model.displayName} (${model.id})` : model.id}
              </option>
            ))}
          </select>
        </SettingsRow>
        <SettingsRow title={t('panel.agents.effort')} stack>
          {typeof doc.effort === 'number' ? (
            <div className="preset-inline-row">
              <input
                type="number"
                step="any"
                value={doc.effort}
                disabled={readOnly}
                aria-label={t('panel.agents.effort')}
                onChange={(event) =>
                  onChange({
                    effort: event.target.value === '' ? undefined : Number(event.target.value),
                  })
                }
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={readOnly}
                onClick={() => onChange({ effort: undefined })}
              >
                {t('panel.agents.usePresetLevels')}
              </button>
            </div>
          ) : (
            <select
              value={doc.effort ?? ''}
              disabled={readOnly}
              aria-label={t('panel.agents.effort')}
              onChange={(event) =>
                onChange({
                  effort: (event.target.value || undefined) as AgentPresetDocument['effort'],
                })
              }
            >
              <option value="">{t('panel.agents.inheritDefault')}</option>
              {EFFORT_LEVELS.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          )}
        </SettingsRow>
        <SettingsRow title={t('panel.agents.permissionMode')} hint={permissionHint} stack>
          <select
            value={permissionPreset}
            disabled={readOnly}
            aria-label={t('panel.agents.permissionMode')}
            onChange={(event) =>
              onChange({
                permissionMode: event.target.value
                  ? canonicalModeForPreset(event.target.value as PermissionPresetId)
                  : undefined,
              })
            }
          >
            <option value="">{t('panel.agents.inheritDefault')}</option>
            {PERMISSION_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {tCommon(preset.labelKey)}
              </option>
            ))}
          </select>
        </SettingsRow>
        <SettingsRow title={t('panel.agents.maxTurns')} hint={t('panel.agents.maxTurnsHint')} stack>
          <input
            type="number"
            min={1}
            value={doc.maxTurns ?? ''}
            disabled={readOnly}
            aria-label={t('panel.agents.maxTurns')}
            onChange={(event) => {
              const raw = event.target.value
              const value = raw === '' ? undefined : Number(raw)
              onChange({
                maxTurns: value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined,
              })
            }}
          />
        </SettingsRow>
      </ConfigSection>

      <ConfigSection title={t('panel.agents.capabilitiesSection')}>
        <SettingsRow title={t('panel.agents.tools')} stack>
          {readOnly ? (
            toolsAll ? (
              <span className="hint">{t('panel.agents.allTools')}</span>
            ) : (
              <SummaryChips items={toolsSelected} fallback={t('panel.agents.previewNone')} />
            )
          ) : (
            <>
              <AllToggle
                checked={toolsAll}
                onChange={(checked) => onChange({ tools: checked ? undefined : [] })}
                label={t('panel.agents.allTools')}
                hint={t('panel.agents.allToolsHint')}
                disabled={readOnly}
                ariaLabel={t('panel.agents.allTools')}
              />
              {!toolsAll && (
                <MultiCheck
                  options={toolOptions}
                  selected={toolsSelected}
                  onChange={(next) => onChange({ tools: next })}
                  readOnly={readOnly}
                  searchPlaceholder={t('panel.agents.searchTools')}
                  addPlaceholder={t('panel.agents.addCustomTool')}
                  emptyText={t('panel.agents.noToolCatalog')}
                />
              )}
            </>
          )}
        </SettingsRow>
        {readOnly ? (
          (doc.disallowedTools?.length ?? 0) > 0 && (
            <SettingsRow title={t('panel.agents.disallowedTools')} stack>
              <SummaryChips
                items={doc.disallowedTools ?? []}
                fallback={t('panel.agents.previewNone')}
              />
            </SettingsRow>
          )
        ) : (
          <details className="preset-details">
            <summary>{t('panel.agents.disallowedTools')}</summary>
            <SettingsRow
              title={t('panel.agents.disallowedTools')}
              hint={t('panel.agents.disallowedToolsHint')}
              stack
            >
              <MultiCheck
                options={toolOptions}
                selected={doc.disallowedTools ?? []}
                onChange={(next) => onChange({ disallowedTools: next.length > 0 ? next : undefined })}
                readOnly={readOnly}
                searchPlaceholder={t('panel.agents.searchTools')}
                addPlaceholder={t('panel.agents.addCustomTool')}
                emptyText={t('panel.agents.noToolCatalog')}
              />
            </SettingsRow>
          </details>
        )}
        <SettingsRow title={t('panel.agents.skills')} stack>
          {readOnly ? (
            skillsAll ? (
              <span className="hint">{t('panel.agents.allSkills')}</span>
            ) : (
              <SummaryChips items={skillsSelected} fallback={t('panel.agents.previewNone')} />
            )
          ) : (
            <>
              <AllToggle
                checked={skillsAll}
                onChange={(checked) => onChange({ skills: checked ? undefined : [] })}
                label={t('panel.agents.allSkills')}
                hint={t('panel.agents.allSkillsHint')}
                disabled={readOnly}
                ariaLabel={t('panel.agents.allSkills')}
              />
              {!skillsAll && (
                <MultiCheck
                  options={skillOptions}
                  selected={skillsSelected}
                  onChange={(next) => onChange({ skills: next })}
                  readOnly={readOnly}
                  searchPlaceholder={t('panel.agents.searchSkills')}
                  emptyText={t('panel.agents.noSkillCatalog')}
                />
              )}
            </>
          )}
        </SettingsRow>
        <SettingsRow title={t('panel.agents.mcpServers')} stack>
          {hasInlineMcp ? (
            <div className="settings-note">{t('panel.agents.mcpInlineNote')}</div>
          ) : readOnly ? (
            mcpAll ? (
              <span className="hint">{t('panel.agents.allMcp')}</span>
            ) : (
              <SummaryChips items={mcpSelected} fallback={t('panel.agents.previewNone')} />
            )
          ) : (
            <>
              <AllToggle
                checked={mcpAll}
                onChange={(checked) => onChange({ mcpServers: checked ? undefined : [] })}
                label={t('panel.agents.allMcp')}
                hint={t('panel.agents.allMcpHint')}
                disabled={readOnly}
                ariaLabel={t('panel.agents.allMcp')}
              />
              {!mcpAll && (
                <MultiCheck
                  options={mcpOptions}
                  selected={mcpSelected}
                  onChange={(next) => onChange({ mcpServers: next })}
                  readOnly={readOnly}
                  searchPlaceholder={t('panel.agents.searchTools')}
                  emptyText={t('panel.agents.noMcpServers')}
                />
              )}
            </>
          )}
        </SettingsRow>
      </ConfigSection>

      <ConfigSection title={t('panel.agents.compositionSection')}>
        <SettingsRow title={t('panel.agents.extends')} hint={t('panel.agents.extendsHint')} stack>
          <select
            value={extendsValue}
            disabled={readOnly}
            aria-label={t('panel.agents.extends')}
            onChange={(event) =>
              onCompositionChange({ extends: event.target.value || undefined })
            }
          >
            <option value="">{t('panel.agents.extendsNone')}</option>
            {basePresets.map((preset) => (
              <option key={preset.name} value={preset.name}>
                {preset.name}
              </option>
            ))}
          </select>
        </SettingsRow>
        <SettingsRow title={t('panel.agents.toolServers')} hint={t('panel.agents.toolServersHint')} stack>
          {toolServers.length === 0 ? (
            <span className="hint">{t('panel.agents.noToolServers')}</span>
          ) : (
            <div className="preset-inline-list">
              {toolServers.map((server) => {
                const override = toolServerOverrides[server.id]
                const value = override === true ? 'on' : override === false ? 'off' : 'inherit'
                const defaultState =
                  server.defaultEnabled === false
                    ? t('panel.agents.defaultOff')
                    : t('panel.agents.defaultOn')
                return (
                  <div key={server.id} className="preset-inline-row">
                    <div className="preset-inline-row-text">
                      <span>{localized(server.title) || server.id}</span>
                      <span className="hint">
                        {localized(server.description) ? `${localized(server.description)} · ` : ''}
                        {defaultState}
                      </span>
                    </div>
                    <select
                      value={value}
                      disabled={readOnly}
                      aria-label={`${t('panel.agents.toolServers')}: ${localized(server.title) || server.id}`}
                      onChange={(event) =>
                        setToolServer(
                          server.id,
                          event.target.value as 'inherit' | 'on' | 'off',
                        )
                      }
                    >
                      <option value="inherit">{t('panel.agents.inherit')}</option>
                      <option value="on">{t('panel.agents.on')}</option>
                      <option value="off">{t('panel.agents.off')}</option>
                    </select>
                  </div>
                )
              })}
            </div>
          )}
        </SettingsRow>
        {showContributionSources && (
          <SettingsRow
            title={t('panel.agents.contributionSources')}
            hint={t('panel.agents.contributionSourcesHint')}
            stack
          >
            <select
              value={sourceMode}
              disabled={readOnly}
              aria-label={t('panel.agents.contributionSources')}
              onChange={(event) => {
                const next = event.target.value
                if (next === 'inherit') onCompositionChange({ contributionSources: undefined })
                else if (next === 'none') onCompositionChange({ contributionSources: 'none' })
                else onCompositionChange({ contributionSources: sourceSelected })
              }}
            >
              <option value="inherit">{t('panel.agents.modeInherit')}</option>
              <option value="none">{t('panel.agents.modeNone')}</option>
              <option value="only">{t('panel.agents.modeOnly')}</option>
            </select>
            {sourceMode === 'only' && (
              <MultiCheck
                options={sourceOptions}
                selected={sourceSelected}
                onChange={(next) => onCompositionChange({ contributionSources: next })}
                readOnly={readOnly}
                searchPlaceholder={t('panel.agents.searchSources')}
                emptyText={t('panel.agents.noContributionSources')}
              />
            )}
            {hasAlwaysOnSources && <span className="hint">{t('panel.agents.alwaysOnSources')}</span>}
          </SettingsRow>
        )}
        <SettingsRow
          title={t('panel.agents.compositionMcpServers')}
          hint={t('panel.agents.sessionMcpHint')}
          stack
        >
          <select
            value={sessionMcpMode}
            disabled={readOnly}
            aria-label={t('panel.agents.compositionMcpServers')}
            onChange={(event) => {
              const next = event.target.value
              if (next === 'inherit') onCompositionChange({ mcpServers: undefined })
              else if (next === 'none') onCompositionChange({ mcpServers: 'none' })
              else onCompositionChange({ mcpServers: sessionMcpSelected })
            }}
          >
            <option value="inherit">{t('panel.agents.modeInherit')}</option>
            <option value="none">{t('panel.agents.modeNone')}</option>
            <option value="only">{t('panel.agents.modeOnly')}</option>
          </select>
          {sessionMcpMode === 'only' && (
            <MultiCheck
              options={mcpOptions}
              selected={sessionMcpSelected}
              onChange={(next) => onCompositionChange({ mcpServers: next })}
              readOnly={readOnly}
              searchPlaceholder={t('panel.agents.searchTools')}
              emptyText={t('panel.agents.noMcpServers')}
            />
          )}
        </SettingsRow>
        <SettingsRow title={t('panel.agents.thinking')} stack>
          <select
            value={thinkMode}
            disabled={readOnly}
            aria-label={t('panel.agents.thinking')}
            onChange={(event) => {
              const next = event.target.value
              if (next === 'inherit') onCompositionChange({ thinking: undefined })
              else if (next === 'adaptive') onCompositionChange({ thinking: 'adaptive' })
              else if (next === 'disabled') onCompositionChange({ thinking: { type: 'disabled' } })
              else
                onCompositionChange({
                  thinking: {
                    type: 'enabled',
                    ...(thinkBudget !== undefined ? { budgetTokens: thinkBudget } : {}),
                  },
                })
            }}
          >
            <option value="inherit">{t('panel.agents.thinkingInherit')}</option>
            <option value="adaptive">{t('panel.agents.thinkingAdaptive')}</option>
            <option value="disabled">{t('panel.agents.thinkingDisabled')}</option>
            <option value="enabled">{t('panel.agents.thinkingEnabled')}</option>
          </select>
          {thinkMode === 'enabled' && (
            <input
              type="number"
              min={1}
              value={thinkBudget ?? ''}
              disabled={readOnly}
              aria-label={t('panel.agents.thinkingBudget')}
              placeholder={t('panel.agents.thinkingBudget')}
              onChange={(event) => {
                const raw = event.target.value
                const budget = raw === '' ? undefined : Number(raw)
                onCompositionChange({
                  thinking: {
                    type: 'enabled',
                    ...(budget !== undefined && Number.isFinite(budget) && budget > 0
                      ? { budgetTokens: budget }
                      : {}),
                  },
                })
              }}
            />
          )}
        </SettingsRow>
      </ConfigSection>
    </div>
  )
}