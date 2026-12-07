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
import { useT } from '../i18n/useT'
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

function levelsLabel(effort: readonly EffortLevel[]): string {
  if (effort.length === 0) return 'none'
  return effort.length === 1 ? `1 level` : `${effort.length} levels`
}

function issueText(issue: CapabilityIssue): string {
  switch (issue.reason) {
    case 'empty-model-id':
      return 'empty model id'
    case 'not-an-object':
      return 'declaration must be an object'
    case 'unknown-field':
      return `unknown field ${issue.detail ?? ''}`
    case 'thinking-not-boolean':
      return 'thinking must be true or false'
    case 'fastMode-not-boolean':
      return 'fast mode must be true or false'
    case 'effort-not-array':
      return 'effort must be a list of levels'
    case 'invalid-effort':
      return `unknown level ${issue.detail ?? ''}`
    default:
      return issue.reason
  }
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
          <span className="settings-model-cap-key">Thinking</span>
          <span className="settings-model-cap-value">{view.caps.thinking ? 'on' : 'off'}</span>
        </span>
        <span className="settings-model-cap">
          <span className="settings-model-cap-key">Effort</span>
          <span className="settings-model-cap-value">{levelsLabel(view.caps.effort)}</span>
        </span>
        <span className="settings-model-cap">
          <span className="settings-model-cap-key">Fast</span>
          <span className="settings-model-cap-value">{view.caps.fastMode ? 'on' : 'off'}</span>
        </span>
        <span className={cx('settings-cap-source', `is-${view.caps.source}`)}>{view.caps.source}</span>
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
          Inherit ({inheritedValue ? 'on' : 'off'})
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={value === true}
          className={cx('settings-cap-seg-btn', value === true && 'is-active')}
          onClick={() => onChange(true)}
          disabled={disabled}
        >
          On
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={value === false}
          className={cx('settings-cap-seg-btn', value === false && 'is-active')}
          onClick={() => onChange(false)}
          disabled={disabled}
        >
          Off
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
  const selected = value ?? []
  return (
    <div className={cx('settings-cap-field', invalid && 'is-invalid')}>
      <span className="settings-cap-field-label">Effort</span>
      <div className="settings-cap-chips" role="group" aria-label="Effort levels">
        <button
          type="button"
          aria-pressed={value === undefined}
          className={cx('settings-cap-chip-btn', value === undefined && 'is-active')}
          onClick={() => onChange(undefined)}
          disabled={disabled}
        >
          Inherit ({levelsLabel(inheritedLevels)})
        </button>
        <button
          type="button"
          aria-pressed={value !== undefined && value.length === 0}
          className={cx('settings-cap-chip-btn', value !== undefined && value.length === 0 && 'is-active')}
          onClick={() => onChange([])}
          disabled={disabled}
        >
          None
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
          Inheriting {levelsLabel(inheritedLevels)}. Pick a level to start an explicit list — the
          first pick replaces the inherited set with just that level.
        </span>
      )}
    </div>
  )
}

/** The expandable half of the row: controls for the three declared fields, the
 *  context-window override, and the notes a declaration needs before saving. */
export function ModelCapabilityEditor({
  open,
  model,
  declarations,
  issues,
  onChange,
  disabled,
  contextSize,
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
}) {
  const { declaration, inherit, caps, redundant } = capabilityView(declarations, model)
  const fieldIssue = (field: Field) => issues.some((i) => i.field === field)
  return (
    <AnimatedCollapse open={open} className="settings-model-cap-collapse">
      <div className="settings-cap-body">
        <TriState
          label="Thinking"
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
          label="Fast mode"
          value={declaration?.fastMode}
          inheritedValue={inherit.fastMode}
          onChange={(v) => onChange(patchDeclaration(declarations, model, 'fastMode', v))}
          disabled={disabled}
          invalid={fieldIssue('fastMode')}
        />

        {contextSize}

        <div className="settings-cap-preview">
          <span className="settings-cap-preview-label">Session chips</span>
          <span className={cx('settings-cap-chip', !caps.thinking && 'is-off')}>
            Thinking {caps.thinking ? 'on' : 'off'}
          </span>
          <span className={cx('settings-cap-chip', caps.effort.length === 0 && 'is-off')}>
            Effort {caps.effort.length > 0 ? levelsLabel(caps.effort) : 'off'}
          </span>
          <span className={cx('settings-cap-chip', !caps.fastMode && 'is-off')}>
            Fast {caps.fastMode ? 'on' : 'off'}
          </span>
        </div>

        {redundant && (
          <span className="settings-cap-note">
            Same as the shipped catalog — inheriting already resolves to this.
          </span>
        )}
        {declaration?.fastMode === true && fastModeSuspect(model) && (
          <span className="settings-cap-note is-warning">
            Fast mode is an Anthropic opus-family wire feature; other routes usually
            answer 400. Declare it only if this route really supports it.
          </span>
        )}

        {issues.length > 0 && (
          <div className="settings-cap-issues">
            {issues.map((issue, i) => (
              <span key={`${issue.reason}-${issue.field ?? 'entry'}-${i}`}>
                {issue.field ? `${issue.field}: ` : ''}{issueText(issue)}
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
            Remove declaration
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
      setJsonError(e instanceof Error ? e.message : 'Invalid JSON')
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      setJsonError('Expected an object keyed by exact model id')
      return
    }
    // Shape self-check only. PUT stays the authority: it answers 400 with
    // per-entry issues instead of silently dropping what it refuses.
    const next: Record<string, ModelCapabilityDeclaration> = {}
    for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        setJsonError(`"${model}" must be an object`)
        return
      }
      next[model] = value as ModelCapabilityDeclaration
    }
    onChange(next)
    setJsonOpen(false)
  }

  return (
    <>
      <span className="hint">
        What this app will send to each model id. An undeclared route falls back to the shipped
        catalog, then to a fail-soft default (no thinking, no effort, no fast mode). Declarations
        are keyed by the exact id — a gateway prefix is a different route.
      </span>

      <div className="settings-cap-summary">
        <span className="settings-cap-count">
          {models.length > 0
            ? `${models.length} model${models.length === 1 ? '' : 's'} · ${declaredCount} declared · ${models.length - declaredCount} inherited`
            : 'no models in this list'}
        </span>
        <div className="settings-cap-toolbar">
          {leadingActions}
          <button className="btn btn-xs" onClick={openJson} disabled={disabled || jsonOpen}>
            Edit JSON
          </button>
          {declaredCount > 0 && (confirmRestore ? (
            <>
              <button
                className="btn btn-xs btn-danger"
                onClick={() => { onChange({}); setConfirmRestore(false) }}
                disabled={disabled}
              >
                Confirm
              </button>
              <button className="btn btn-xs" onClick={() => setConfirmRestore(false)}>Cancel</button>
            </>
          ) : (
            <button
              className="btn btn-xs"
              onClick={() => setConfirmRestore(true)}
              disabled={disabled}
            >
              Restore defaults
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
            aria-label="modelCapabilities JSON"
          />
          {jsonError && <span className="settings-cap-json-error">{jsonError}</span>}
          <div className="settings-cap-json-actions">
            <button className="btn btn-xs btn-primary" onClick={applyJson}>Apply</button>
            <button className="btn btn-xs" onClick={() => setJsonOpen(false)}>Cancel</button>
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
  const [restarting, setRestarting] = useState(false)
  const pending = capApplyPending(apply)
  const line = capApplyLine(apply)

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
          {restarting ? 'Restarting...' : `Restart ${pending.length === 1 ? 'it' : 'them'}`}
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
  const orphans = Object.keys(declarations).filter((m) => !models.includes(m))
  const issuesFor = (model: string) => failures.filter((i) => i.model === model)

  return (
    <>
      {models.length === 0 && (
        <span className="hint">
          This profile serves no models yet. Declarations are still editable below; each one only
          takes effect once its id is in the model list.
        </span>
      )}

      {orphans.length > 0 && (
        <div className="settings-cap-orphans">
          <span className="hint">
            Declarations for models not in this list — they cannot apply until the id is served.
          </span>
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
                    {model || '(empty id)'}
                  </span>
                  <span className="settings-cap-cell settings-cap-orphan-note">not in list</span>
                  <button className="btn btn-xs" onClick={() => onAddModel(model)} disabled={disabled || !model}>
                    Add to model list
                  </button>
                  <button
                    className="btn btn-xs btn-danger"
                    onClick={() => onChange(Object.fromEntries(Object.entries(declarations).filter(([id]) => id !== model)))}
                    disabled={disabled}
                  >
                    Remove
                  </button>
                </div>
                {modelIssues.length > 0 && (
                  <div className="settings-cap-issues">
                    {modelIssues.map((issue, i) => (
                      <span key={`${issue.reason}-${i}`}>
                        {issue.field ? `${issue.field}: ` : ''}{issueText(issue)}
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
