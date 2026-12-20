// Declared model capabilities, edited per exact route id inside the model-list
// row that serves it.
//
// Everything shown is DERIVED, never cached: the effective values come from the
// same `resolveModelCapabilities` the server runs, against the user's
// in-progress draft. The shipped catalog is a compile-time constant in
// `shared/model-capability`, so the client resolves it directly instead of
// asking the server for a second copy of the same facts — the wire only carries
// the declarations themselves.
//
// "Inherit" is a real state, not a label: an omitted field falls through to the
// shipped catalog and then to the fail-soft default. The Inherit controls spell
// out what they would inherit, so removing a declaration is a visible decision
// instead of a guess.

import { useState, type ReactNode } from 'react'
import { AnimatedCollapse } from './AnimatedCollapse'
import { HoverHint } from './HoverHint'
import { cx } from '../utils/cx'
import { useT, type TFunction } from '../i18n/useT'
import { IconPencil, IconX } from './icons/ToolIcons'
import { CLEAN, capApplyLine, capApplyPending, type CapApplyState } from './model-capabilities-apply'
import {
  CANONICAL_EFFORT_IDS,
  declarationIssues,
  isValidEffortId,
  normalizeModelCapabilityDeclaration,
  normalizeReasoningWireValue,
  reasoningEffortName,
  resolveModelCapabilities,
  sameCapabilities,
  type CapabilityIssue,
  type ModelCapabilityDeclaration,
  type ModelReasoning,
  type ReasoningEffortId,
  type ReasoningEffortOption,
  type ReasoningWireValue,
} from '../../shared/model-capability'

type Field = 'thinking' | 'reasoningEfforts' | 'defaultEffort' | 'fastMode'
type ResolvedCapabilities = ReturnType<typeof resolveModelCapabilities>

/** What one exact model id resolves to, where that answer came from, and the
 *  declaration the editor writes. Derived on every render from the draft. */
interface CapabilityView {
  caps: ResolvedCapabilities
  inherit: ResolvedCapabilities
  declaration: ModelCapabilityDeclaration | undefined
  /** A declaration that only restates the catalog is a second place to keep in
   *  sync; inheriting expresses the same intent, so the editor says so. */
  redundant: boolean
}

function capabilityView(
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>,
  model: string,
): CapabilityView {
  const caps = resolveModelCapabilities({ modelCapabilities: declarations }, model)
  const inherit = resolveModelCapabilities(undefined, model)
  const declaration = declarations[model]
  const redundant = !!declaration && inherit.source === 'catalog' && sameCapabilities(caps, inherit)
  return { caps, inherit, declaration, redundant }
}

/** Copy-on-write patch of one declaration field. An `undefined` value removes
 *  the field, and a declaration with no fields left removes the model key —
 *  that is exactly how the wire expresses "inherit everything". */
function writeDeclaration(
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>,
  model: string,
  current: ModelCapabilityDeclaration | undefined,
): Record<string, ModelCapabilityDeclaration> {
  const next = { ...declarations }
  if (!current || Object.keys(current).length === 0) delete next[model]
  else next[model] = current
  return next
}

function patchDeclaration(
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>,
  model: string,
  field: 'thinking' | 'fastMode',
  value: boolean | undefined,
): Record<string, ModelCapabilityDeclaration> {
  const next: ModelCapabilityDeclaration = { ...(declarations[model] ?? {}) }
  if (value === undefined) delete next[field]
  else next[field] = value
  return writeDeclaration(declarations, model, next)
}

/** Declared level entries in declaration order (blank wire = send no effort
 *  field). Reads the canonical declaration so legacy arrays and blank wires
 *  have exactly one meaning here and on the server. */
function declaredEntries(declaration: ModelCapabilityDeclaration | undefined): Array<[ReasoningEffortId, string]> {
  const normalized = normalizeModelCapabilityDeclaration(declaration)
  const declared = normalized.reasoningEfforts
  if (declared === false || declared === undefined) return []
  return Object.entries(declared).map(([level, wire]) => [level, wire === null ? '' : wire])
}

function entriesToMap(
  entries: readonly (readonly [ReasoningEffortId, string])[],
): Readonly<Record<ReasoningEffortId, ReasoningWireValue>> {
  const map: Record<ReasoningEffortId, ReasoningWireValue> = {}
  for (const [level, wire] of entries) map[level] = normalizeReasoningWireValue(wire) ?? null
  return map
}

function levelsLabel(
  efforts: readonly (ReasoningEffortOption | { id: ReasoningEffortId; name?: string })[],
  t: TFunction<'settings'>,
): string {
  if (efforts.length === 0) return t('profiles.caps.levelsNone')
  return efforts.map((e) => e.name ?? reasoningEffortName(e.id)).join(' / ')
}

/** Row/preview summary: offered display names plus the default when one is
 *  resolved, so a default override is visible without opening the editor. */
function reasoningSummary(reasoning: ModelReasoning, t: TFunction<'settings'>): string {
  const levels = levelsLabel(reasoning.efforts, t)
  if (reasoning.defaultEffort === undefined) return levels
  return `${levels} · ${t('profiles.caps.defaultSummary', { level: reasoningEffortName(reasoning.defaultEffort) })}`
}

function issueText(issue: CapabilityIssue, t: TFunction<'settings'>): string {
  switch (issue.reason) {
    case 'empty-model-id':
      return t('profiles.caps.issue.emptyModelId')
    case 'not-an-object':
      return t('profiles.caps.issue.notAnObject')
    case 'unknown-field':
      return t('profiles.caps.issue.unknownField', { field: issue.detail ?? '' })
    case 'thinking-not-boolean':
      return t('profiles.caps.issue.thinkingNotBoolean')
    case 'fastMode-not-boolean':
      return t('profiles.caps.issue.fastModeNotBoolean')
    case 'effort-not-array':
      return t('profiles.caps.issue.effortNotArray')
    case 'invalid-effort':
      return t('profiles.caps.issue.invalidEffort', { level: issue.detail ?? '' })
    case 'effort-conflict':
      return t('profiles.caps.issue.effortConflict')
    case 'reasoning-efforts-not-object':
      return t('profiles.caps.issue.reasoningNotObject')
    case 'reasoning-efforts-empty':
      return t('profiles.caps.issue.reasoningEmpty')
    case 'invalid-reasoning-level':
      return t('profiles.caps.issue.invalidReasoningLevel', { level: issue.detail ?? '' })
    case 'invalid-reasoning-wire':
      return t('profiles.caps.issue.invalidReasoningValue', { level: issue.detail ?? '' })
    case 'default-effort-invalid':
      return t('profiles.caps.issue.defaultInvalid')
    case 'default-effort-not-offered':
      return t('profiles.caps.issue.defaultNotOffered', { level: issue.detail ?? '' })
    default:
      return issue.reason
  }
}

const SOURCE_KEYS: Record<ResolvedCapabilities['source'], 'profiles.caps.sourceDeclared' | 'profiles.caps.sourceCatalog' | 'profiles.caps.sourceDefault'> = {
  declared: 'profiles.caps.sourceDeclared',
  catalog: 'profiles.caps.sourceCatalog',
  default: 'profiles.caps.sourceDefault',
}

/** Fast mode is an Anthropic wire feature (`speed: 'fast'` + beta header);
 *  the wrong route answers 400 and kills the turn, so flag it before saving. */
function fastModeSuspect(model: string): boolean {
  return !/^(anthropic\/)?claude-opus/.test(model)
}

/** What the app would send to this id, where the answer came from, and the
 *  editor toggle — the row's always-visible capability line. The labels travel
 *  with the values so the row does not depend on a separate table header. */
export function ModelCapabilityRowHeader({
  model,
  declarations,
  open,
  onToggle,
  disabled,
  trailing,
}: {
  model: string
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>
  open: boolean
  onToggle: () => void
  disabled: boolean
  /** Extra read-only per-model facts rendered at the end of the summary line
   *  (the context size). Editing them lives inside the editor below. */
  trailing?: ReactNode
}) {
  const t = useT('settings')
  const view = capabilityView(declarations, model)
  return (
    <>
      <div className="settings-model-caps">
        <span className="settings-model-cap">
          <span className="settings-model-cap-key">{t('profiles.caps.thinking')}</span>
          <span className="settings-model-cap-value">
            {view.caps.thinking ? t('profiles.caps.on') : t('profiles.caps.off')}
          </span>
        </span>
        <span className="settings-model-cap">
          <span className="settings-model-cap-key">{t('profiles.caps.effort')}</span>
          <span className="settings-model-cap-value">{reasoningSummary(view.caps.reasoning, t)}</span>
        </span>
        <span className="settings-model-cap">
          <span className="settings-model-cap-key">{t('profiles.caps.fast')}</span>
          <span className="settings-model-cap-value">
            {view.caps.fastMode ? t('profiles.caps.on') : t('profiles.caps.off')}
          </span>
        </span>
        <span className={cx('settings-cap-source', `is-${view.caps.source}`)}>
          {t(SOURCE_KEYS[view.caps.source])}
        </span>
        {trailing}
      </div>
      <HoverHint label={open ? t('profiles.capHide') : t('profiles.capEdit')} side="top">
        <button
          type="button"
          className="btn-icon-sm settings-model-action settings-model-cap-toggle"
          aria-expanded={open}
          aria-label={open ? t('profiles.capHide') : t('profiles.capEdit')}
          onClick={onToggle}
          disabled={disabled}
        >
          <IconPencil size={12} />
        </button>
      </HoverHint>
    </>
  )
}

function TriState({ label, value, inheritedValue, onChange, disabled, invalid }: {
  label: string
  value: boolean | undefined
  inheritedValue: boolean
  onChange: (next: boolean | undefined) => void
  disabled: boolean
  invalid: boolean
}) {
  const t = useT('settings')
  return (
    <div className={cx('settings-cap-field', invalid && 'is-invalid')}>
      <span className="settings-cap-field-label">{label}</span>
      <div className="segmented settings-cap-mode-toggle" role="radiogroup" aria-label={label}>
        <button
          type="button"
          role="radio"
          aria-checked={value === undefined}
          className={cx('segmented-btn', value === undefined && 'active')}
          onClick={() => onChange(undefined)}
          disabled={disabled}
        >
          {t('profiles.caps.inherit', {
            state: inheritedValue ? t('profiles.caps.on') : t('profiles.caps.off'),
          })}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={value === true}
          className={cx('segmented-btn', value === true && 'active')}
          onClick={() => onChange(true)}
          disabled={disabled}
        >
          {t('profiles.caps.onLabel')}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={value === false}
          className={cx('segmented-btn', value === false && 'active')}
          onClick={() => onChange(false)}
          disabled={disabled}
        >
          {t('profiles.caps.offLabel')}
        </button>
      </div>
    </div>
  )
}

const INITIAL_REASONING_LEVELS: readonly ReasoningEffortId[] = ['low', 'medium', 'high']

/** Free-form level-id input. Types locally and commits on blur/Enter when the
 *  id is valid and not already used by another row, so crossing an existing id
 *  while typing never rewrites the declaration or gets trapped. */
function LevelIdInput({
  level,
  index,
  used,
  disabled,
  onCommit,
}: {
  level: ReasoningEffortId
  index: number
  used: ReadonlySet<ReasoningEffortId>
  disabled: boolean
  onCommit: (next: ReasoningEffortId) => void
}) {
  const t = useT('settings')
  const [text, setText] = useState(level)
  const [error, setError] = useState<string | null>(null)

  const validate = (next: string): string | null => {
    if (!isValidEffortId(next)) return t('profiles.caps.invalidLevelId', { level: next })
    if (used.has(next)) return t('profiles.caps.duplicateLevel', { level: next })
    return null
  }

  const commit = (): void => {
    if (text === level) {
      setError(null)
      return
    }
    const invalid = validate(text)
    if (invalid !== null) {
      setText(level)
      setError(null)
      return
    }
    setError(null)
    onCommit(text)
  }

  return (
    <div className="settings-cap-level-id">
      <input
        className="input settings-cap-level-input"
        type="text"
        aria-label={`${t('profiles.caps.level')} ${index + 1}`}
        aria-invalid={error !== null}
        value={text}
        placeholder={t('profiles.caps.levelPlaceholder')}
        disabled={disabled}
        onChange={(event) => {
          setText(event.target.value)
          setError(validate(event.target.value))
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit()
        }}
      />
      {error !== null && (
        <span className="hint settings-cap-field-hint is-invalid" role="alert">{error}</span>
      )}
    </div>
  )
}

function ReasoningLevelsEditor({
  declaration,
  inheritedReasoning,
  onChange,
  disabled,
  issues,
}: {
  declaration: ModelCapabilityDeclaration | undefined
  inheritedReasoning: ReturnType<typeof resolveModelCapabilities>['reasoning']
  onChange: (next: ModelCapabilityDeclaration | undefined) => void
  disabled: boolean
  issues: readonly CapabilityIssue[]
}) {
  const t = useT('settings')
  const normalized = normalizeModelCapabilityDeclaration(declaration)
  const isNone = normalized.reasoningEfforts === false
  const entries = declaredEntries(normalized)
  const isCustom = !isNone && normalized.reasoningEfforts !== undefined
  const state: 'inherit' | 'custom' | 'none' = isNone ? 'none' : isCustom ? 'custom' : 'inherit'
  const fieldIssue = (field: Field) => issues.some(issue => issue.field === field)
  const wireIssue = (level: ReasoningEffortId) =>
    issues.some(issue => issue.reason === 'invalid-reasoning-wire' && issue.detail === level)
  const invalid = fieldIssue('reasoningEfforts') || fieldIssue('defaultEffort')
  const defaultEffort = normalized.defaultEffort
  const used = new Set(entries.map(([level]) => level))
  const validEntries = entries.filter(([level]) => isValidEffortId(level))

  const copy = (): ModelCapabilityDeclaration => ({ ...normalized })
  const setState = (nextState: 'inherit' | 'custom' | 'none'): void => {
    if (nextState === state) return
    const next = copy()
    if (nextState === 'inherit') {
      delete next.reasoningEfforts
      delete next.defaultEffort
    } else if (nextState === 'none') {
      next.reasoningEfforts = false
      delete next.defaultEffort
    } else {
      const seed = inheritedReasoning.efforts.length > 0
        ? inheritedReasoning.efforts.map(e => [e.id, e.wire ?? ''] as const)
        : INITIAL_REASONING_LEVELS.map(level => [level, level] as const)
      next.reasoningEfforts = entriesToMap(seed)
      if (next.defaultEffort !== undefined && !seed.some(([level]) => level === next.defaultEffort)) {
        delete next.defaultEffort
      }
    }
    onChange(next)
  }
  const applyEntries = (
    nextEntries: readonly (readonly [ReasoningEffortId, string])[],
    nextDefault = defaultEffort,
  ): void => {
    const next = copy()
    if (nextEntries.length === 0) {
      next.reasoningEfforts = false
      delete next.defaultEffort
    } else {
      next.reasoningEfforts = entriesToMap(nextEntries)
      const offered = new Set(nextEntries.map(([level]) => level).filter(isValidEffortId))
      if (nextDefault !== undefined && offered.has(nextDefault)) next.defaultEffort = nextDefault
      else delete next.defaultEffort
    }
    onChange(next)
  }
  const changeLevel = (index: number, to: ReasoningEffortId): void => {
    const entry = entries[index]
    if (!entry) return
    const [oldLevel, wire] = entry
    const nextEntries = entries.map((item, i) => (
      i === index ? [to, wire !== oldLevel ? wire : to] as const : item
    ))
    const nextDefault = defaultEffort === oldLevel ? to : defaultEffort
    applyEntries(nextEntries, isValidEffortId(nextDefault ?? '') ? nextDefault : undefined)
  }
  const editWire = (index: number, text: string): void => {
    const nextEntries = entries.map((item, i) => i === index ? [item[0], text] as const : item)
    applyEntries(nextEntries)
  }
  const removeLevel = (index: number): void => {
    const removed = entries[index]
    const nextEntries = entries.filter((_, i) => i !== index)
    applyEntries(nextEntries, removed && defaultEffort === removed[0] ? undefined : defaultEffort)
  }
  const addLevel = (): void => {
    let level = CANONICAL_EFFORT_IDS.find(candidate => !used.has(candidate))
    if (level === undefined) {
      let n = 1
      while (used.has(`level-${n}`)) n += 1
      level = `level-${n}`
    }
    applyEntries([...entries, [level, level] as const])
  }
  const addOff = (): void => {
    if (used.has('off')) return
    applyEntries([...entries, ['off', ''] as const])
  }
  const setDefault = (value: string): void => {
    const next = copy()
    if (value === '') delete next.defaultEffort
    else next.defaultEffort = value
    onChange(next)
  }
  const defaultOptions = state === 'inherit' ? inheritedReasoning.efforts : validEntries.map(([level]) => ({ id: level }))
  const defaultField = (
    <label className="settings-cap-field">
      <span className="settings-cap-field-label">{t('profiles.caps.defaultLevel')}</span>
      <select
        className="input"
        aria-label={t('profiles.caps.defaultLevel')}
        value={defaultEffort !== undefined && defaultOptions.some(option => option.id === defaultEffort) ? defaultEffort : ''}
        disabled={disabled || defaultOptions.length === 0}
        onChange={(event) => setDefault(event.target.value)}
      >
        <option value="">
          {t('profiles.caps.defaultInherit', {
            state: inheritedReasoning.defaultEffort === undefined
              ? t('profiles.caps.defaultNone')
              : reasoningEffortName(inheritedReasoning.defaultEffort),
          })}
        </option>
        {defaultOptions.map((option) => (
          <option key={option.id} value={option.id}>{reasoningEffortName(option.id)}</option>
        ))}
      </select>
    </label>
  )

  return (
    <div className={cx('settings-cap-field', 'settings-cap-effort', invalid && 'is-invalid')}>
      <span className="settings-cap-field-label">{t('profiles.caps.effort')}</span>
      <div className="segmented settings-cap-mode-toggle" role="group" aria-label={t('profiles.caps.effortLevels')}>
        <button
          type="button"
          aria-pressed={state === 'inherit'}
          className={cx('segmented-btn', state === 'inherit' && 'active')}
          onClick={() => setState('inherit')}
          disabled={disabled}
        >
          {t('profiles.caps.inherit', { state: levelsLabel(inheritedReasoning.efforts, t) })}
        </button>
        <button
          type="button"
          aria-pressed={state === 'custom'}
          className={cx('segmented-btn', state === 'custom' && 'active')}
          onClick={() => setState('custom')}
          disabled={disabled}
        >
          {t('profiles.caps.custom')}
        </button>
        <button
          type="button"
          aria-pressed={state === 'none'}
          className={cx('segmented-btn', state === 'none' && 'active')}
          onClick={() => setState('none')}
          disabled={disabled}
        >
          {t('profiles.caps.none')}
        </button>
      </div>
      {state === 'custom' && (
        <>
          <div className="settings-cap-levels">
            <div className="settings-cap-level-head" aria-hidden="true">
              <span>{t('profiles.caps.level')}</span>
              <span>{t('profiles.caps.apiValue')}</span>
              <span />
            </div>
            <div className="settings-cap-rows" role="group" aria-label={t('profiles.caps.reasoningRows')}>
              {entries.map(([level, wire], index) => (
                <div key={level} className="settings-cap-level-row">
                  <LevelIdInput
                    level={level}
                    index={index}
                    used={new Set([...used].filter(id => id !== level))}
                    disabled={disabled}
                    onCommit={(next) => changeLevel(index, next)}
                  />
                  <input
                    className="input settings-cap-level-input"
                    type="text"
                    aria-label={`${reasoningEffortName(level) || t('profiles.caps.level')} ${t('profiles.caps.apiValue')}`}
                    aria-invalid={wireIssue(level)}
                    value={wire}
                    placeholder={t('profiles.caps.apiValuePlaceholder')}
                    disabled={disabled}
                    onChange={(event) => editWire(index, event.target.value)}
                  />
                  <button
                    type="button"
                    className="icon-btn settings-cap-level-remove"
                    aria-label={`${t('profiles.caps.removeLevel')} ${reasoningEffortName(level) || index + 1}`}
                    title={t('profiles.caps.removeLevel')}
                    disabled={disabled}
                    onClick={() => removeLevel(index)}
                  >
                    <IconX size={14} />
                  </button>
                </div>
              ))}
            </div>
            <div className="settings-cap-level-actions">
              <button
                type="button"
                className="btn btn-xs"
                onClick={addLevel}
                disabled={disabled}
              >
                {t('profiles.caps.addLevel')}
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={addOff}
                disabled={disabled || used.has('off')}
              >
                {t('profiles.caps.addOff')}
              </button>
            </div>
          </div>
          {defaultField}
          <span className="hint settings-cap-field-hint">{t('profiles.caps.reasoningHint')}</span>
        </>
      )}
      {state === 'inherit' && (
        <>
          <span className="hint settings-cap-field-hint">
            {t('profiles.caps.inheritHint', { levels: levelsLabel(inheritedReasoning.efforts, t) })}
          </span>
          {defaultField}
        </>
      )}
      {state === 'none' && (
        <span className="hint settings-cap-field-hint">{t('profiles.caps.noneHint')}</span>
      )}
    </div>
  )
}

/** The expandable half of the row: controls for the three declared fields, the
 *  context-window and output-cap overrides, and the notes a declaration needs
 *  before saving. */
export function ModelCapabilityEditor({
  open,
  model,
  declarations,
  issues,
  onChange,
  disabled,
  contextSize,
  outputCap,
}: {
  open: boolean
  model: string
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>
  issues: readonly CapabilityIssue[]
  onChange: (next: Record<string, ModelCapabilityDeclaration>) => void
  disabled: boolean
  /** The context-window field — a model-level fact rather than a declaration,
   *  so the caller owns its state and passes the editor's field markup in. */
  contextSize: ReactNode
  /** The per-request output-cap override; same caller-owned contract. */
  outputCap: ReactNode
}) {
  const t = useT('settings')
  const { declaration, inherit, caps, redundant } = capabilityView(declarations, model)
  const fieldIssue = (field: Field) => issues.some((i) => i.field === field)
  return (
    <AnimatedCollapse open={open} className="settings-model-cap-collapse">
      <div className="settings-cap-body">
        <TriState
          label={t('profiles.caps.thinking')}
          value={declaration?.thinking}
          inheritedValue={inherit.thinking}
          onChange={(v) => onChange(patchDeclaration(declarations, model, 'thinking', v))}
          disabled={disabled}
          invalid={fieldIssue('thinking')}
        />
        <ReasoningLevelsEditor
          declaration={declaration}
          inheritedReasoning={inherit.reasoning}
          onChange={(next) => onChange(writeDeclaration(declarations, model, next))}
          disabled={disabled}
          issues={issues}
        />
        <TriState
          label={t('profiles.caps.fastMode')}
          value={declaration?.fastMode}
          inheritedValue={inherit.fastMode}
          onChange={(v) => onChange(patchDeclaration(declarations, model, 'fastMode', v))}
          disabled={disabled}
          invalid={fieldIssue('fastMode')}
        />

        {contextSize}
        {outputCap}

        <div className="settings-cap-preview">
          <span className="settings-cap-preview-label">{t('profiles.caps.sessionChips')}</span>
          <span className={cx('settings-cap-chip', !caps.thinking && 'is-off')}>
            {t('profiles.caps.chipThinking', {
              state: caps.thinking ? t('profiles.caps.on') : t('profiles.caps.off'),
            })}
          </span>
          <span className={cx('settings-cap-chip', caps.reasoning.efforts.length === 0 && 'is-off')}>
            {t('profiles.caps.chipEffort', {
              levels: caps.reasoning.efforts.length > 0 ? reasoningSummary(caps.reasoning, t) : t('profiles.caps.off'),
            })}
          </span>
          <span className={cx('settings-cap-chip', !caps.fastMode && 'is-off')}>
            {t('profiles.caps.chipFast', {
              state: caps.fastMode ? t('profiles.caps.on') : t('profiles.caps.off'),
            })}
          </span>
        </div>

        {redundant && (
          <span className="settings-cap-note">
            {t('profiles.caps.redundant')}
          </span>
        )}
        {declaration?.fastMode === true && fastModeSuspect(model) && (
          <span className="settings-cap-note is-warning">
            {t('profiles.caps.fastWarning')}
          </span>
        )}

        {issues.length > 0 && (
          <div className="settings-cap-issues">
            {issues.map((issue, i) => (
              <span key={`${issue.reason}-${issue.field ?? 'entry'}-${i}`}>
                {issue.field ? `${issue.field}: ` : ''}{issueText(issue, t)}
              </span>
            ))}
          </div>
        )}

        {declaration && (
          <button
            className="btn btn-xs"
            onClick={() => onChange(Object.fromEntries(
              Object.entries(declarations).filter(([id]) => id !== model),
            ))}
            disabled={disabled}
          >
            {t('profiles.caps.removeDeclaration')}
          </button>
        )}
      </div>
    </AnimatedCollapse>
  )
}

/** Counts, the JSON door and the whole-map reset — the parts of the old
 *  capability section that are not tied to one row. */
export function ModelCapabilitiesTools({
  models,
  declarations,
  onChange,
  disabled = false,
  leadingActions,
}: {
  models: readonly string[]
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>
  onChange: (next: Record<string, ModelCapabilityDeclaration>) => void
  disabled?: boolean
  leadingActions?: ReactNode
}) {
  const t = useT('settings')
  const [confirmRestore, setConfirmRestore] = useState(false)
  const [jsonOpen, setJsonOpen] = useState(false)
  const [jsonDraft, setJsonDraft] = useState('')
  const [jsonError, setJsonError] = useState<string | null>(null)

  const declaredCount = models.filter((m) => declarations[m] !== undefined).length

  const openJson = () => {
    setJsonDraft(JSON.stringify(declarations, null, 2))
    setJsonError(null)
    setJsonOpen(true)
  }

  const applyJson = () => {
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonDraft || '{}')
    } catch (e) {
      setJsonError(e instanceof Error ? e.message : t('profiles.caps.json.invalid'))
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      setJsonError(t('profiles.caps.json.notObject'))
      return
    }
    // Same shared rules as the server; PUT stays the final authority, but the
    // door refuses a malformed draft here instead of parking an unflagged entry
    // in the editor where it only surfaces after a failed save.
    const next: Record<string, ModelCapabilityDeclaration> = {}
    for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        setJsonError(t('profiles.caps.json.entryNotObject', { model }))
        return
      }
      const issues = declarationIssues(model, value)
      if (issues.length > 0) {
        const text = issueText(issues[0]!, t)
        setJsonError(model ? `${model}: ${text}` : text)
        return
      }
      next[model] = normalizeModelCapabilityDeclaration(value as Record<string, unknown>)
    }
    onChange(next)
    setJsonOpen(false)
  }

  return (
    <>
      <span className="hint">{t('profiles.caps.intro')}</span>

      <div className="settings-cap-summary">
        <span className="settings-cap-count">
          {models.length > 0 ? (
            <>
              {t.plural('profiles.caps.models', models.length)} ·{' '}
              {t('profiles.caps.declared', { count: declaredCount })} ·{' '}
              {t('profiles.caps.inherited', { count: models.length - declaredCount })}
            </>
          ) : (
            t('profiles.caps.noModels')
          )}
        </span>
        <div className="settings-cap-toolbar">
          {leadingActions}
          <button className="btn btn-xs" onClick={openJson} disabled={disabled || jsonOpen}>
            {t('profiles.caps.editJson')}
          </button>
          {declaredCount > 0 && (confirmRestore ? (
            <>
              <button
                className="btn btn-xs btn-danger"
                onClick={() => { onChange({}); setConfirmRestore(false) }}
                disabled={disabled}
              >
                {t('profiles.confirm')}
              </button>
              <button className="btn btn-xs" onClick={() => setConfirmRestore(false)}>
                {t('action.cancel')}
              </button>
            </>
          ) : (
            <button
              className="btn btn-xs"
              onClick={() => setConfirmRestore(true)}
              disabled={disabled}
            >
              {t('profiles.caps.restoreDefaults')}
            </button>
          ))}
        </div>
      </div>

      {jsonOpen && (
        <div className="settings-cap-json">
          <textarea
            className="input settings-cap-json-input"
            value={jsonDraft}
            onChange={(e) => setJsonDraft(e.target.value)}
            spellCheck={false}
            aria-label={t('profiles.caps.jsonAria')}
          />
          {jsonError && <span className="settings-cap-json-error">{jsonError}</span>}
          <div className="settings-cap-json-actions">
            <button className="btn btn-xs btn-primary" onClick={applyJson}>
              {t('profiles.caps.apply')}
            </button>
            <button className="btn btn-xs" onClick={() => setJsonOpen(false)}>
              {t('action.cancel')}
            </button>
          </div>
        </div>
      )}
    </>
  )
}

/** "Saved" and "in effect" are two facts; only the server reports the second
 *  one, so the line renders whatever state the profile card holds. */
export function ModelCapabilitiesStatus({
  apply = CLEAN,
  onRestartSessions,
  disabled = false,
}: {
  apply?: CapApplyState
  onRestartSessions?: (ids: readonly string[]) => Promise<void>
  disabled?: boolean
}) {
  const t = useT('settings')
  const [restarting, setRestarting] = useState(false)
  const pending = capApplyPending(apply)
  const line = capApplyLine(apply, t)

  const restart = async () => {
    if (!onRestartSessions) return
    setRestarting(true)
    try {
      await onRestartSessions(pending)
    } finally {
      setRestarting(false)
    }
  }

  return (
    <div className={cx('settings-cap-apply', `is-${line.tone}`)}>
      <span>{line.text}</span>
      {pending.length > 0 && onRestartSessions && (
        <button
          className="btn btn-xs"
          onClick={() => void restart()}
          disabled={disabled || restarting}
        >
          {restarting
            ? t('profiles.caps.restarting')
            : pending.length === 1
              ? t('profiles.caps.restartOne')
              : t('profiles.caps.restartMany')}
        </button>
      )}
    </div>
  )
}

/** Declarations that no longer match a served id, plus the empty-list note.
 *  They cannot apply yet, so they stay visible with their own add/remove
 *  actions instead of silently disappearing. */
export function ModelCapabilitiesTail({
  models,
  declarations,
  failures,
  onChange,
  onAddModel,
  disabled = false,
}: {
  models: readonly string[]
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>
  failures: readonly CapabilityIssue[]
  onChange: (next: Record<string, ModelCapabilityDeclaration>) => void
  onAddModel: (id: string) => void
  disabled?: boolean
}) {
  const t = useT('settings')
  const orphans = Object.keys(declarations).filter((m) => !models.includes(m))
  const issuesFor = (model: string) => failures.filter((i) => i.model === model)

  return (
    <>
      {models.length === 0 && (
        <span className="hint">{t('profiles.caps.emptyList')}</span>
      )}

      {orphans.length > 0 && (
        <div className="settings-cap-orphans">
          <span className="hint">{t('profiles.caps.orphans')}</span>
          {orphans.map((model) => {
            // An orphan row has no editor, so a refusal on it has nowhere to
            // land: the reason is printed under the row and the only fixes are
            // Remove or the JSON door. (An entry can only be malformed here if
            // it was typed into that door: the controls cannot produce one.)
            const modelIssues = issuesFor(model)
            return (
              <div className="settings-cap-row-wrap" key={model || '(empty id)'}>
                <div
                  className={cx('settings-cap-row', 'settings-cap-row--orphan', modelIssues.length > 0 && 'is-invalid')}
                  data-capability-orphan={model}
                >
                  <span className="settings-cap-model" title={model}>
                    {model || t('profiles.caps.emptyId')}
                  </span>
                  <span className="settings-cap-cell settings-cap-orphan-note">
                    {t('profiles.caps.notInList')}
                  </span>
                  <button className="btn btn-xs" onClick={() => onAddModel(model)} disabled={disabled || !model}>
                    {t('profiles.caps.addToList')}
                  </button>
                  <button
                    className="btn btn-xs btn-danger"
                    onClick={() => onChange(Object.fromEntries(Object.entries(declarations).filter(([id]) => id !== model)))}
                    disabled={disabled}
                  >
                    {t('profiles.caps.remove')}
                  </button>
                </div>
                {modelIssues.length > 0 && (
                  <div className="settings-cap-issues">
                    {modelIssues.map((issue, i) => (
                      <span key={`${issue.reason}-${i}`}>
                        {issue.field ? `${issue.field}: ` : ''}{issueText(issue, t)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
