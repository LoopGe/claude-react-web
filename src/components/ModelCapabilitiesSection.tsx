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
import { IconPencil } from './icons/ToolIcons'
import { CLEAN, capApplyLine, capApplyPending, type CapApplyState } from './model-capabilities-apply'
import {
  EFFORT_LEVEL_VALUES,
  resolveModelCapabilities,
  type CapabilityIssue,
  type EffortLevel,
  type ModelCapabilityDeclaration,
} from '../../shared/model-capability'

type Field = 'thinking' | 'effort' | 'fastMode'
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
  const redundant = !!declaration && inherit.source === 'catalog' &&
    (declaration.thinking === undefined || declaration.thinking === inherit.thinking) &&
    (declaration.fastMode === undefined || declaration.fastMode === inherit.fastMode) &&
    (declaration.effort === undefined ||
      JSON.stringify(declaration.effort) === JSON.stringify(inherit.effort))
  return { caps, inherit, declaration, redundant }
}

/** Copy-on-write patch of one declaration field. An `undefined` value removes
 *  the field, and a declaration with no fields left removes the model key —
 *  that is exactly how the wire expresses "inherit everything". */
function patchDeclaration(
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>,
  model: string,
  field: Field,
  value: boolean | readonly EffortLevel[] | undefined,
): Record<string, ModelCapabilityDeclaration> {
  const current: { thinking?: boolean; effort?: readonly EffortLevel[]; fastMode?: boolean } = {
    ...(declarations[model] ?? {}),
  }
  if (value === undefined) delete current[field]
  else if (field === 'effort') current.effort = value as readonly EffortLevel[]
  else current[field] = value as boolean
  const next = { ...declarations }
  if (Object.keys(current).length === 0) delete next[model]
  else next[model] = current
  return next
}

/** Keep the level chips in the API's ladder order regardless of click order. */
function toggleLevel(selected: readonly EffortLevel[], level: EffortLevel): readonly EffortLevel[] {
  if (selected.includes(level)) return selected.filter((l) => l !== level)
  return EFFORT_LEVEL_VALUES.filter((l) => l === level || selected.includes(l))
}

function levelsLabel(effort: readonly EffortLevel[], t: TFunction<'settings'>): string {
  if (effort.length === 0) return t('profiles.caps.levelsNone')
  return t.plural('profiles.caps.levels', effort.length)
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
          <span className="settings-model-cap-value">{levelsLabel(view.caps.effort, t)}</span>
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
      <div className="settings-cap-seg" role="radiogroup" aria-label={label}>
        <button
          type="button"
          role="radio"
          aria-checked={value === undefined}
          className={cx('settings-cap-seg-btn', value === undefined && 'is-active')}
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
          className={cx('settings-cap-seg-btn', value === true && 'is-active')}
          onClick={() => onChange(true)}
          disabled={disabled}
        >
          {t('profiles.caps.onLabel')}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={value === false}
          className={cx('settings-cap-seg-btn', value === false && 'is-active')}
          onClick={() => onChange(false)}
          disabled={disabled}
        >
          {t('profiles.caps.offLabel')}
        </button>
      </div>
    </div>
  )
}

function EffortEditor({ value, inheritedLevels, onChange, disabled, invalid }: {
  value: readonly EffortLevel[] | undefined
  inheritedLevels: readonly EffortLevel[]
  onChange: (next: readonly EffortLevel[] | undefined) => void
  disabled: boolean
  invalid: boolean
}) {
  const t = useT('settings')
  const selected = value ?? []
  return (
    <div className={cx('settings-cap-field', invalid && 'is-invalid')}>
      <span className="settings-cap-field-label">{t('profiles.caps.effort')}</span>
      <div className="settings-cap-chips" role="group" aria-label={t('profiles.caps.effortLevels')}>
        <button
          type="button"
          aria-pressed={value === undefined}
          className={cx('settings-cap-chip-btn', value === undefined && 'is-active')}
          onClick={() => onChange(undefined)}
          disabled={disabled}
        >
          {t('profiles.caps.inherit', { state: levelsLabel(inheritedLevels, t) })}
        </button>
        <button
          type="button"
          aria-pressed={value !== undefined && value.length === 0}
          className={cx('settings-cap-chip-btn', value !== undefined && value.length === 0 && 'is-active')}
          onClick={() => onChange([])}
          disabled={disabled}
        >
          {t('profiles.caps.none')}
        </button>
        {EFFORT_LEVEL_VALUES.map((level) => (
          <button
            key={level}
            type="button"
            aria-pressed={selected.includes(level)}
            className={cx('settings-cap-chip-btn', selected.includes(level) && 'is-active')}
            onClick={() => onChange(toggleLevel(selected, level))}
            disabled={disabled}
          >
            {level}
          </button>
        ))}
      </div>
      {value === undefined && (
        <span className="hint settings-cap-field-hint">
          {t('profiles.caps.inheritHint', { levels: levelsLabel(inheritedLevels, t) })}
        </span>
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
        <EffortEditor
          value={declaration?.effort}
          inheritedLevels={inherit.effort}
          onChange={(v) => onChange(patchDeclaration(declarations, model, 'effort', v))}
          disabled={disabled}
          invalid={fieldIssue('effort')}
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
          <span className={cx('settings-cap-chip', caps.effort.length === 0 && 'is-off')}>
            {t('profiles.caps.chipEffort', {
              levels: caps.effort.length > 0 ? levelsLabel(caps.effort, t) : t('profiles.caps.off'),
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
    // Shape self-check only. PUT stays the authority: it answers 400 with
    // per-entry issues instead of silently dropping what it refuses.
    const next: Record<string, ModelCapabilityDeclaration> = {}
    for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        setJsonError(t('profiles.caps.json.entryNotObject', { model }))
        return
      }
      next[model] = value as ModelCapabilityDeclaration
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
