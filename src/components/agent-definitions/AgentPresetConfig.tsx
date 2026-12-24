// Visual preset editor: every common field is a control, never a YAML token.
// The YAML tab stays available for advanced fields (hooks, observer, inline
// MCP configs, …), but creating or tuning an agent should not require knowing
// tool names, model ids, permission modes, or skill names by heart.

import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import type {
  AgentPresetComposition,
  AgentPresetDocument,
  AgentPresetThinking,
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
import { Checkbox, Disclosure, Input, Select, Textarea } from '../ui/FormControls'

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

interface CheckOption {
  value: string
  label: string
  hint?: string
}

import { CANONICAL_EFFORT_IDS, reasoningEffortName } from '../../../shared/model-capability'

export interface AgentPresetConfigProps {
  doc: AgentPresetDocument
  readOnly: boolean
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
      <Checkbox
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
  const t = useT('pluginCenter')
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
        <Input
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
          <span className="hint">{allOptions.length === 0 ? emptyText : t('agents.noMatches')}</span>
        ) : (
          filtered.map((option) => (
            <label key={option.value} className="preset-check-item">
              <Checkbox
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
          <Input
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
            {t('agents.add')}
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
  models,
  cwd,
  onChange,
  onCompositionChange,
}: AgentPresetConfigProps) {
  const t = useT('pluginCenter')
  const tCommon = useT('common')
  const effortListId = useId()
  const locale = useLocale()
  const localized = useCallback(
    (value: LocalizedText | undefined) => resolveLocalizedText(value, locale) ?? '',
    [locale],
  )
  const [toolServers, setToolServers] = useState<ToolServerInfo[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerMeta[]>([])
  const [skills, setSkills] = useState<SkillRecord[]>([])
  const [catalogError, setCatalogError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      const [toolsRes, mcpRes, skillsRes] = await Promise.allSettled([
        api.get<{ servers?: ToolServerInfo[] }>('/tool-servers', { signal: controller.signal }),
        api.get<{ servers?: McpServerMeta[] }>('/mcp-config', { signal: controller.signal }),
        api.get<{ skills?: SkillRecord[] }>(
          cwd ? `/skills?cwd=${encodeURIComponent(cwd)}` : '/skills',
          { signal: controller.signal },
        ),
      ])
      if (controller.signal.aborted) return
      const errors: string[] = []
      if (toolsRes.status === 'fulfilled') setToolServers(toolsRes.value?.servers ?? [])
      else errors.push(formatError(toolsRes.reason))
      if (mcpRes.status === 'fulfilled') setMcpServers(mcpRes.value?.servers ?? [])
      else errors.push(formatError(mcpRes.reason))
      if (skillsRes.status === 'fulfilled') setSkills(skillsRes.value?.skills ?? [])
      else errors.push(formatError(skillsRes.reason))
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

  const toolsAll = doc.tools === undefined || doc.tools.includes('*')
  const toolsSelected = toolsAll ? [] : (doc.tools ?? [])
  const skillsAll = doc.skills === undefined
  const skillsSelected = doc.skills ?? []
  const hasInlineMcp = doc.mcpServers?.some((spec) => typeof spec !== 'string') === true
  const mcpAll = doc.mcpServers === undefined
  const mcpSelected = (doc.mcpServers ?? []).filter((spec): spec is string => typeof spec === 'string')

  const composition = doc.composition ?? {}
  const toolServerOverrides = composition.toolServers ?? {}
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
          {t('agents.catalogFailed', { error: catalogError })}
        </div>
      )}

      <ConfigSection title={t('agents.basicSection')}>
        <SettingsRow title={t('agents.name')} hint={t('agents.nameImmutable')} stack>
          <Input type="text" value={doc.name} readOnly aria-label={t('agents.name')} />
        </SettingsRow>
        <SettingsRow title={t('agents.description')} stack>
          <Input
            type="text"
            value={doc.description}
            readOnly={readOnly}
            aria-label={t('agents.description')}
            onChange={(event) => onChange({ description: event.target.value })}
          />
        </SettingsRow>
        <SettingsRow title={t('agents.prompt')} stack>
          <Textarea
            className="preset-prompt"
            rows={8}
            value={doc.prompt}
            readOnly={readOnly}
            aria-label={t('agents.prompt')}
            onChange={(event) => onChange({ prompt: event.target.value })}
          />
        </SettingsRow>
      </ConfigSection>

      <ConfigSection title={t('agents.modelSection')}>
        <SettingsRow title={t('agents.model')} stack>
          <Select
            value={doc.model ?? ''}
            disabled={readOnly}
            aria-label={t('agents.model')}
            onChange={(event) => onChange({ model: event.target.value || undefined })}
          >
            <option value="">{t('agents.inheritDefault')}</option>
            {modelOptions.map((model) => (
              <option key={model.id} value={model.id}>
                {model.displayName ? `${model.displayName} (${model.id})` : model.id}
              </option>
            ))}
          </Select>
        </SettingsRow>
        <SettingsRow title={t('agents.effort')} stack>
          {typeof doc.effort === 'number' ? (
            <div className="preset-inline-row">
              <Input
                type="number"
                step="any"
                value={doc.effort}
                disabled={readOnly}
                aria-label={t('agents.effort')}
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
                {t('agents.usePresetLevels')}
              </button>
            </div>
          ) : (
            <>
              <Input
                type="text"
                list={effortListId}
                value={doc.effort ?? ''}
                disabled={readOnly}
                aria-label={t('agents.effort')}
                placeholder={t('agents.effortPlaceholder')}
                onChange={(event) =>
                  onChange({
                    effort: event.target.value || undefined,
                  })
                }
              />
              <datalist id={effortListId}>
                {CANONICAL_EFFORT_IDS.map((level) => (
                  <option key={level} value={level}>{reasoningEffortName(level)}</option>
                ))}
              </datalist>
            </>
          )}
        </SettingsRow>
        <SettingsRow title={t('agents.permissionMode')} hint={permissionHint} stack>
          <Select
            value={permissionPreset}
            disabled={readOnly}
            aria-label={t('agents.permissionMode')}
            onChange={(event) =>
              onChange({
                permissionMode: event.target.value
                  ? canonicalModeForPreset(event.target.value as PermissionPresetId)
                  : undefined,
              })
            }
          >
            <option value="">{t('agents.inheritDefault')}</option>
            {PERMISSION_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {tCommon(preset.labelKey)}
              </option>
            ))}
          </Select>
        </SettingsRow>
        <SettingsRow title={t('agents.maxTurns')} hint={t('agents.maxTurnsHint')} stack>
          <Input
            type="number"
            min={1}
            value={doc.maxTurns ?? ''}
            disabled={readOnly}
            aria-label={t('agents.maxTurns')}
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

      <ConfigSection title={t('agents.capabilitiesSection')}>
        <SettingsRow title={t('agents.tools')} stack>
          {readOnly ? (
            toolsAll ? (
              <span className="hint">{t('agents.allTools')}</span>
            ) : (
              <SummaryChips items={toolsSelected} fallback={t('agents.previewNone')} />
            )
          ) : (
            <>
              <AllToggle
                checked={toolsAll}
                onChange={(checked) => onChange({ tools: checked ? undefined : [] })}
                label={t('agents.allTools')}
                hint={t('agents.allToolsHint')}
                disabled={readOnly}
                ariaLabel={t('agents.allTools')}
              />
              {!toolsAll && (
                <MultiCheck
                  options={toolOptions}
                  selected={toolsSelected}
                  onChange={(next) => onChange({ tools: next })}
                  readOnly={readOnly}
                  searchPlaceholder={t('agents.searchTools')}
                  addPlaceholder={t('agents.addCustomTool')}
                  emptyText={t('agents.noToolCatalog')}
                />
              )}
            </>
          )}
        </SettingsRow>
        {readOnly ? (
          (doc.disallowedTools?.length ?? 0) > 0 && (
            <SettingsRow title={t('agents.disallowedTools')} stack>
              <SummaryChips
                items={doc.disallowedTools ?? []}
                fallback={t('agents.previewNone')}
              />
            </SettingsRow>
          )
        ) : (
          <Disclosure className="preset-details" summary={t('agents.disallowedTools')}>
            <SettingsRow
              title={t('agents.disallowedTools')}
              hint={t('agents.disallowedToolsHint')}
              stack
            >
              <MultiCheck
                options={toolOptions}
                selected={doc.disallowedTools ?? []}
                onChange={(next) => onChange({ disallowedTools: next.length > 0 ? next : undefined })}
                readOnly={readOnly}
                searchPlaceholder={t('agents.searchTools')}
                addPlaceholder={t('agents.addCustomTool')}
                emptyText={t('agents.noToolCatalog')}
              />
            </SettingsRow>
          </Disclosure>
        )}
        <SettingsRow title={t('agents.skills')} stack>
          {readOnly ? (
            skillsAll ? (
              <span className="hint">{t('agents.allSkills')}</span>
            ) : (
              <SummaryChips items={skillsSelected} fallback={t('agents.previewNone')} />
            )
          ) : (
            <>
              <AllToggle
                checked={skillsAll}
                onChange={(checked) => onChange({ skills: checked ? undefined : [] })}
                label={t('agents.allSkills')}
                hint={t('agents.allSkillsHint')}
                disabled={readOnly}
                ariaLabel={t('agents.allSkills')}
              />
              {!skillsAll && (
                <MultiCheck
                  options={skillOptions}
                  selected={skillsSelected}
                  onChange={(next) => onChange({ skills: next })}
                  readOnly={readOnly}
                  searchPlaceholder={t('agents.searchSkills')}
                  emptyText={t('agents.noSkillCatalog')}
                />
              )}
            </>
          )}
        </SettingsRow>
        <SettingsRow title={t('agents.mcpServers')} stack>
          {hasInlineMcp ? (
            <div className="settings-note">{t('agents.mcpInlineNote')}</div>
          ) : readOnly ? (
            mcpAll ? (
              <span className="hint">{t('agents.allMcp')}</span>
            ) : (
              <SummaryChips items={mcpSelected} fallback={t('agents.previewNone')} />
            )
          ) : (
            <>
              <AllToggle
                checked={mcpAll}
                onChange={(checked) => onChange({ mcpServers: checked ? undefined : [] })}
                label={t('agents.allMcp')}
                hint={t('agents.allMcpHint')}
                disabled={readOnly}
                ariaLabel={t('agents.allMcp')}
              />
              {!mcpAll && (
                <MultiCheck
                  options={mcpOptions}
                  selected={mcpSelected}
                  onChange={(next) => onChange({ mcpServers: next })}
                  readOnly={readOnly}
                  searchPlaceholder={t('agents.searchTools')}
                  emptyText={t('agents.noMcpServers')}
                />
              )}
            </>
          )}
        </SettingsRow>
      </ConfigSection>

      <ConfigSection title={t('agents.compositionSection')}>
        <SettingsRow title={t('agents.toolServers')} hint={t('agents.toolServersHint')} stack>
          {toolServers.length === 0 ? (
            <span className="hint">{t('agents.noToolServers')}</span>
          ) : (
            <div className="preset-inline-list">
              {toolServers.map((server) => {
                const override = toolServerOverrides[server.id]
                const value = override === true ? 'on' : override === false ? 'off' : 'inherit'
                const defaultState =
                  server.defaultEnabled === false
                    ? t('agents.defaultOff')
                    : t('agents.defaultOn')
                return (
                  <div key={server.id} className="preset-inline-row">
                    <div className="preset-inline-row-text">
                      <span>{localized(server.title) || server.id}</span>
                      <span className="hint">
                        {localized(server.description) ? `${localized(server.description)} · ` : ''}
                        {defaultState}
                      </span>
                    </div>
                    <Select
                      value={value}
                      disabled={readOnly}
                      aria-label={`${t('agents.toolServers')}: ${localized(server.title) || server.id}`}
                      onChange={(event) =>
                        setToolServer(
                          server.id,
                          event.target.value as 'inherit' | 'on' | 'off',
                        )
                      }
                    >
                      <option value="inherit">{t('agents.inherit')}</option>
                      <option value="on">{t('agents.on')}</option>
                      <option value="off">{t('agents.off')}</option>
                    </Select>
                  </div>
                )
              })}
            </div>
          )}
        </SettingsRow>
        <SettingsRow
          title={t('agents.compositionMcpServers')}
          hint={t('agents.sessionMcpHint')}
          stack
        >
          <Select
            value={sessionMcpMode}
            disabled={readOnly}
            aria-label={t('agents.compositionMcpServers')}
            onChange={(event) => {
              const next = event.target.value
              if (next === 'inherit') onCompositionChange({ mcpServers: undefined })
              else if (next === 'none') onCompositionChange({ mcpServers: 'none' })
              else onCompositionChange({ mcpServers: sessionMcpSelected })
            }}
          >
            <option value="inherit">{t('agents.modeInherit')}</option>
            <option value="none">{t('agents.modeNone')}</option>
            <option value="only">{t('agents.modeOnly')}</option>
          </Select>
          {sessionMcpMode === 'only' && (
            <MultiCheck
              options={mcpOptions}
              selected={sessionMcpSelected}
              onChange={(next) => onCompositionChange({ mcpServers: next })}
              readOnly={readOnly}
              searchPlaceholder={t('agents.searchTools')}
              emptyText={t('agents.noMcpServers')}
            />
          )}
        </SettingsRow>
        <SettingsRow title={t('agents.thinking')} stack>
          <Select
            value={thinkMode}
            disabled={readOnly}
            aria-label={t('agents.thinking')}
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
            <option value="inherit">{t('agents.thinkingInherit')}</option>
            <option value="adaptive">{t('agents.thinkingAdaptive')}</option>
            <option value="disabled">{t('agents.thinkingDisabled')}</option>
            <option value="enabled">{t('agents.thinkingEnabled')}</option>
          </Select>
          {thinkMode === 'enabled' && (
            <Input
              type="number"
              min={1}
              value={thinkBudget ?? ''}
              disabled={readOnly}
              aria-label={t('agents.thinkingBudget')}
              placeholder={t('agents.thinkingBudget')}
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