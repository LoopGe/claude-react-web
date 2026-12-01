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

import { useState } from 'react'
import { AnimatedCollapse } from './AnimatedCollapse'
import { cx } from '../utils/cx'
import {
  EFFORT_LEVEL_VALUES,
  resolveModelCapabilities,
  type EffortLevel,
  type ModelCapabilityDeclaration,
} from '../../shared/model-capability'

/** One refusal echoed by `PUT /profiles/:id` (400 body `issues`). Mirrors
 *  `CapabilityIssue` in `server/profiles.ts`; the client cannot import server
 *  code, so the shape is restated here and kept deliberately small. */
export interface CapabilityIssueView {
  model: string
  field?: 'thinking' | 'effort' | 'fastMode'
  reason: string
  detail?: string
}

export interface ModelCapabilitiesSectionProps {
  /** The card's current model ids (the draft, not the saved list). */
  models: readonly string[]
  declarations: Readonly<Record<string, ModelCapabilityDeclaration>>
  onChange: (next: Record<string, ModelCapabilityDeclaration>) => void
  /** Add an orphan-declared id to the model list. */
  onAddModel: (id: string) => void
  /** Refusals from the last failed save, rendered onto the offending row. */
  issues?: readonly CapabilityIssueView[]
  /** Live sessions still holding the previous declaration (server census). */
  staleSessions?: readonly string[]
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

function issueText(issue: CapabilityIssueView): string {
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
            disabled={disabled || value === undefined}
          >
            {level}
          </button>
        ))}
      </div>
      {value === undefined && (
        <span className="hint settings-cap-field-hint">
          Pick a level to start an explicit list; the first pick replaces the inherited set.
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
  issues = [],
  staleSessions = [],
  onRestartSessions,
  disabled = false,
}: ModelCapabilitiesSectionProps) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const [confirmRestore, setConfirmRestore] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [jsonOpen, setJsonOpen] = useState(false)
  const [jsonDraft, setJsonDraft] = useState('')
  const [jsonError, setJsonError] = useState<string | null>(null)

  // A card with no models cannot serve anything: the section would be a table
  // of zero rows with no possible keys.
  if (models.length === 0) return null

  const declaredCount = models.filter((m) => declarations[m] !== undefined).length
  const orphans = Object.keys(declarations).filter((m) => !models.includes(m))
  const issuesFor = (model: string) => issues.filter((i) => i.model === model)
  const fieldIssue = (model: string, field: Field) =>
    issues.some((i) => i.model === model && i.field === field)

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
      await onRestartSessions(staleSessions)
    } finally {
      setRestarting(false)
    }
  }

  return (
    <section className="settings-profile-section settings-cap-section">
      <h4 className="settings-profile-section-label">Model capabilities</h4>
      <span className="hint">
        What this app will send to each model id. An undeclared route falls back to the shipped
        catalog, then to a fail-soft default (no thinking, no effort, no fast mode). Declarations
        are keyed by the exact id — a gateway prefix is a different route.
      </span>

      <div className="settings-cap-summary">
        <span className="settings-cap-count">
          {models.length} model{models.length === 1 ? '' : 's'} · {declaredCount} declared ·{' '}
          {models.length - declaredCount} inherited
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

      {staleSessions.length > 0 && (
        <div className="settings-cap-stale">
          <span>
            {staleSessions.length} running session{staleSessions.length === 1 ? '' : 's'} still
            use{staleSessions.length === 1 ? 's' : ''} the previous declaration — a session keeps
            the profile it spawned with. Restarting applies the saved values; until then the chips
            and the request stay consistent with the old set.
          </span>
          {onRestartSessions && (
            <button
              className="btn btn-xs"
              onClick={() => void restart()}
              disabled={disabled || restarting}
            >
              {restarting ? 'Restarting...' : 'Restart them'}
            </button>
          )}
        </div>
      )}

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
          const open = expanded === model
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

      {orphans.length > 0 && (
        <div className="settings-cap-orphans">
          <span className="hint">
            Declarations for models not in this list — they cannot apply until the id is served.
          </span>
          {orphans.map((model) => (
            <div className="settings-cap-row-wrap" key={model}>
              <div className="settings-cap-row" data-capability-orphan={model}>
                <span className="settings-cap-model" title={model}>{model}</span>
                <span className="settings-cap-cell settings-cap-orphan-note">not in list</span>
                <button className="btn btn-xs" onClick={() => onAddModel(model)} disabled={disabled}>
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
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
