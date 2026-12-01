// Declared model capabilities, edited per exact route id inside one provider
// profile card.
//
// Everything the table shows is DERIVED, never cached: the effective values
// come from the same `resolveModelCapabilities` the server runs, against the
// user's in-progress draft. The shipped catalog is a compile-time constant in
// `shared/model-capability`, so the client resolves it directly instead of
// asking the server for a second copy of the same facts — the wire only
// carries the declarations themselves.
//
// "Inherit" is a real state, not a label: an omitted field falls through to
// the shipped catalog and then to the fail-soft default. The Inherit controls
// spell out what they would inherit, so removing a declaration is a visible
// decision instead of a guess.

import { useEffect, useRef, useState } from 'react'
import { AnimatedCollapse } from './AnimatedCollapse'
import { cx } from '../utils/cx'
import { declarationFailures } from './model-capabilities-validation'
import { CLEAN, capApplyLine, capApplyPending, type CapApplyState } from './model-capabilities-apply'
import {
  EFFORT_LEVEL_VALUES,
  resolveModelCapabilities,
  type CapabilityIssue,
  type EffortLevel,
  type ModelCapabilityDeclaration,
} from '../../shared/model-capability'

export interface ModelCapabilitiesSectionProps {
  /** The card's current model ids (the draft, not the saved list). */
  models: readonly string[]
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>
  onChange: (next: Record<string, ModelCapabilityDeclaration>) => void
  /** Add an orphan-declared id to the model list. */
  onAddModel: (id: string) => void
  /** Count of refused saves. The editor validates the draft itself (the same
   *  rules the server runs), so this only decides WHEN to draw the marks: a
   *  card that has never been refused must not be red while being typed. */
  attempts?: number
  /** Where the saved declaration stands relative to the running sessions:
   *  clean / dirty / saved-with-`pending`. The server computes `pending`, so
   *  this card never infers "applied" from a successful write. */
  apply?: CapApplyState
  onRestartSessions?: (ids: readonly string[]) => Promise<void>
  disabled?: boolean
}

type Field = 'thinking' | 'effort' | 'fastMode'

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

/** What a route resolves to with no declaration at all — the value an
 *  "Inherit" control promises. */
function inherited(model: string) {
  return resolveModelCapabilities(undefined, model)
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

export function ModelCapabilitiesSection({
  models,
  declarations,
  onChange,
  onAddModel,
  attempts = 0,
  apply = CLEAN,
  onRestartSessions,
  disabled = false,
}: ModelCapabilitiesSectionProps) {
  const [expanded, setExpanded] = useState<string | null | undefined>(undefined)
  const [confirmRestore, setConfirmRestore] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [jsonOpen, setJsonOpen] = useState(false)
  const [jsonDraft, setJsonDraft] = useState('')
  const [jsonError, setJsonError] = useState<string | null>(null)
  const rootRef = useRef<HTMLElement | null>(null)

  // Recomputed every render from the DRAFT, exactly like the server's own rules
  // (`declarationIssues` is shared). A mark therefore disappears the moment the
  // offending control is corrected, instead of waiting for another save. The
  // `attempts` gate keeps the card quiet until a save has actually been refused.
  const failures = attempts > 0 ? declarationFailures(declarations) : []

  // A refusal that sits in a folded row is invisible, so the first offending
  // row opens ITSELF until the user makes an explicit open/close choice
  // (`expanded === undefined` = no choice yet). Derived, not a setState in an
  // effect: the commit that raises `attempts` already renders the row open,
  // which is what lets the focus below land on a control that exists.
  const autoOpenModel = attempts > 0 ? failures[0]?.model : undefined
  const openModel = expanded === undefined ? autoOpenModel : expanded

  useEffect(() => {
    if (attempts === 0) return
    const first = failures[0]
    if (!first) return
    // After the collapse opens: the control only exists once the row is expanded.
    const timer = setTimeout(() => {
      const row = rootRef.current?.querySelector<HTMLElement>(
        `[data-capability-row="${first.model}"]`,
      )
      row?.scrollIntoView?.({ block: 'center' })
      row?.parentElement
        ?.querySelector<HTMLElement>('.settings-cap-body .settings-cap-seg-btn, .settings-cap-body .settings-cap-chip-btn')
        ?.focus()
    }, 0)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the refused-save counter; `failures` is derived from the draft of THIS render
  }, [attempts])

  // A card with no models can still hold declarations (an id that is not served
  // here yet) and those must stay visible and removable — the section only
  // drops its table, never its toolbar or its orphan block.
  const pending = capApplyPending(apply)
  const applyLine = capApplyLine(apply)

  const declaredCount = models.filter((m) => declarations[m] !== undefined).length
  const orphans = Object.keys(declarations).filter((m) => !models.includes(m))
  const issuesFor = (model: string) => failures.filter((i) => i.model === model)
  const fieldIssue = (model: string, field: Field) =>
    failures.some((i) => i.model === model && i.field === field)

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
    <section className="settings-profile-section settings-cap-section" ref={rootRef}>
      <h4 className="settings-profile-section-label">Model capabilities</h4>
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

      <div className={cx('settings-cap-apply', `is-${applyLine.tone}`)}>
        <span>{applyLine.text}</span>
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

      {models.length === 0 ? (
        <span className="hint">
          This profile serves no models yet. Declarations are still editable below; each one only
          takes effect once its id is in the model list.
        </span>
      ) : (
        <div className="settings-cap-table">
          <div className="settings-cap-head" aria-hidden>
            <span>Model</span>
            <span>Thinking</span>
            <span>Effort</span>
            <span>Fast</span>
            <span>Source</span>
            <span />
          </div>
          {models.map((model) => {
            const caps = resolveModelCapabilities({ modelCapabilities: declarations }, model)
            const inherit = inherited(model)
            const declaration = declarations[model]
            const modelIssues = issuesFor(model)
            const open = openModel === model
            // Declaring exactly what the catalog already says only creates a
            // second place to keep in sync; inheriting expresses the same intent.
            const redundant = !!declaration && inherit.source === 'catalog' &&
              (declaration.thinking === undefined || declaration.thinking === inherit.thinking) &&
              (declaration.fastMode === undefined || declaration.fastMode === inherit.fastMode) &&
              (declaration.effort === undefined ||
                JSON.stringify(declaration.effort) === JSON.stringify(inherit.effort))
            return (
              <div className="settings-cap-row-wrap" key={model}>
                <div
                  className={cx('settings-cap-row', modelIssues.length > 0 && 'is-invalid')}
                  data-capability-row={model}
                >
                  <span className="settings-cap-model" title={model}>{model}</span>
                  <span className="settings-cap-cell">{caps.thinking ? 'on' : 'off'}</span>
                  <span className="settings-cap-cell">{levelsLabel(caps.effort)}</span>
                  <span className="settings-cap-cell">{caps.fastMode ? 'on' : 'off'}</span>
                  <span className={cx('settings-cap-source', `is-${caps.source}`)}>{caps.source}</span>
                  <button
                    className="btn btn-xs"
                    aria-expanded={open}
                    onClick={() => setExpanded(open ? null : model)}
                    disabled={disabled}
                  >
                    {open ? 'Hide' : 'Edit'}
                  </button>
                </div>
  
                <AnimatedCollapse open={open}>
                  <div className="settings-cap-body">
                    <TriState
                      label="Thinking"
                      value={declaration?.thinking}
                      inheritedValue={inherit.thinking}
                      onChange={(v) => onChange(patchDeclaration(declarations, model, 'thinking', v))}
                      disabled={disabled}
                      invalid={fieldIssue(model, 'thinking')}
                    />
                    <EffortEditor
                      value={declaration?.effort}
                      inheritedLevels={inherit.effort}
                      onChange={(v) => onChange(patchDeclaration(declarations, model, 'effort', v))}
                      disabled={disabled}
                      invalid={fieldIssue(model, 'effort')}
                    />
                    <TriState
                      label="Fast mode"
                      value={declaration?.fastMode}
                      inheritedValue={inherit.fastMode}
                      onChange={(v) => onChange(patchDeclaration(declarations, model, 'fastMode', v))}
                      disabled={disabled}
                      invalid={fieldIssue(model, 'fastMode')}
                    />
  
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
  
                    {modelIssues.length > 0 && (
                      <div className="settings-cap-issues">
                        {modelIssues.map((issue, i) => (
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
              </div>
            )
          })}
        </div>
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
    </section>
  )
}
