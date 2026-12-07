import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../hooks/useApi'
import { useWsHub } from '../hooks/useWsHub'
import type { SessionInfo } from '../types'
import {
  SUPPORTED_HOOK_EVENTS,
  NATIVE_NO_TRIGGER_HOOK_EVENTS,
  type HookEvent,
  type HookMatcherConfig,
  type HookRunRecord,
  type HookRuntimeEvent,
  type SessionHooksConfig,
} from '../../shared/hooks'
import { AnimatedDetails } from './AnimatedCollapse'
import { EmptyState } from './EmptyState'
import { IconZap, IconClock } from './icons/ToolIcons'
import { HoverHint } from './HoverHint'
import { useT } from '../i18n/useT'
import { formatError } from '../utils/format-error'

// ── Event categories ──────────────────────────────────────────────────
type HookCategoryKey =
  | 'panel.hooks.category.tool'
  | 'panel.hooks.category.session'
  | 'panel.hooks.category.agent'
  | 'panel.hooks.category.permissionInput'
  | 'panel.hooks.category.lifecycleConfig'

interface EventCategory {
  labelKey: HookCategoryKey
  events: HookEvent[]
}

const EVENT_CATEGORIES: EventCategory[] = [
  { labelKey: 'panel.hooks.category.tool', events: ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] },
  { labelKey: 'panel.hooks.category.session', events: ['SessionStart', 'SessionEnd', 'Stop', 'StopFailure', 'Setup'] },
  { labelKey: 'panel.hooks.category.agent', events: ['SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact', 'TeammateIdle'] },
  { labelKey: 'panel.hooks.category.permissionInput', events: ['PermissionRequest', 'PermissionDenied', 'UserPromptSubmit', 'Notification', 'Elicitation', 'ElicitationResult'] },
  { labelKey: 'panel.hooks.category.lifecycleConfig', events: ['TaskCreated', 'TaskCompleted', 'ConfigChange', 'WorktreeCreate', 'WorktreeRemove', 'InstructionsLoaded', 'CwdChanged', 'FileChanged'] },
]

/** Hook-status words and raw config field names: identifiers, not copy. */
const STATUS_KEYS = {
  started: 'panel.hooks.status.started',
  progress: 'panel.hooks.status.progress',
  success: 'panel.hooks.status.success',
  error: 'panel.hooks.status.error',
  cancelled: 'panel.hooks.status.cancelled',
} as const

const HOOK_FIELD_NAMES = {
  command: 'command',
  url: 'url',
  prompt: 'prompt',
  timeout: 'timeout',
  shell: 'shell',
} as const

// Layer-2 events: accepted in a native session's hooks config but with no
// native trigger mechanism, so hooks on them never fire. Surfaced as a
// passive note, NOT a validation rejection — the same config stays valid on
// both providers. The list lives in shared/hooks.ts (single source the
// settings-file bridge derives from too) and must track the engine.

// Status → dot color and CSS class mapping
const STATUS_META: Record<string, { color: string; cls: string }> = {
  started:   { color: 'var(--accent)', cls: 'running' },
  progress:  { color: 'var(--accent)', cls: 'running' },
  success:   { color: 'var(--ok)',     cls: 'success' },
  error:     { color: 'var(--danger)', cls: 'error' },
  cancelled: { color: 'var(--fg-muted)', cls: 'cancelled' },
}

// ── Helpers ───────────────────────────────────────────────────────────
function formatHooks(config: SessionHooksConfig): string {
  return JSON.stringify(config, null, 2)
}

function upsertRun(runs: HookRunRecord[], event: HookRuntimeEvent): HookRunRecord[] {
  const next = runs.slice()
  const idx = next.findIndex((run) => run.id === event.run.id)
  if (idx >= 0) next[idx] = event.run
  else next.unshift(event.run)
  return next.slice(0, 100)
}

function totalHookCount(matchers: HookMatcherConfig[] | undefined): number {
  if (!matchers) return 0
  return matchers.reduce((sum, m) => sum + (m.hooks?.length ?? 0), 0)
}

function allConfiguredHookCount(config: SessionHooksConfig): number {
  let total = 0
  for (const event of SUPPORTED_HOOK_EVENTS) {
    total += totalHookCount(config[event])
  }
  return total
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

// ── Component ─────────────────────────────────────────────────────────
interface Props {
  session: SessionInfo
  disabled?: boolean
  onSessionUpdate: (session: SessionInfo) => void
}

interface HooksResponse {
  hooks: SessionHooksConfig
  runs: HookRunRecord[]
}

export function HooksPanel({ session, disabled, onSessionUpdate }: Props) {
  const t = useT('settingsPanel')
  const [text, setText] = useState('{}')
  const [runs, setRuns] = useState<HookRunRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const hub = useWsHub()

  // Parse config from JSON text for structured display
  const parsedConfig = useMemo((): SessionHooksConfig | null => {
    try {
      return JSON.parse(text) as SessionHooksConfig
    } catch {
      return null
    }
  }, [text])

  // Count hooks per category
  const categoryCounts = useMemo(() => {
    const config = parsedConfig ?? {}
    return EVENT_CATEGORIES.map((cat) => ({
      labelKey: cat.labelKey,
      total: cat.events.reduce((sum, ev) => sum + totalHookCount(config[ev]), 0),
    }))
  }, [parsedConfig])

  // Gather all configured hook entries for the card list
  const configuredEntries = useMemo(() => {
    if (!parsedConfig) return []
    const entries: { event: HookEvent; matcherIdx: number; matcher: HookMatcherConfig }[] = []
    for (const event of SUPPORTED_HOOK_EVENTS) {
      const matchers = parsedConfig[event]
      if (!matchers) continue
      matchers.forEach((matcher, idx) => {
        if (matcher.hooks.length > 0) {
          entries.push({ event, matcherIdx: idx, matcher })
        }
      })
    }
    return entries
  }, [parsedConfig])

  const totalConfigured = useMemo(() => allConfiguredHookCount(parsedConfig ?? {}), [parsedConfig])

  // Configured layer-2 events on a native session — the passive no-trigger
  // note. "Configured" matches the panel's own semantics (totalHookCount > 0):
  // an empty matcher placeholder holds no hook that could fire.
  const noTriggerEvents = useMemo(() => {
    if (session.provider !== 'native' || !parsedConfig) return []
    return NATIVE_NO_TRIGGER_HOOK_EVENTS.filter((event) => totalHookCount(parsedConfig[event]) > 0)
  }, [session.provider, parsedConfig])

  // ── Fetch + WS ──────────────────────────────────────────────────
  useEffect(() => {
    const ac = new AbortController()
    api.get<HooksResponse>(`/sessions/${session.id}/hooks`, { signal: ac.signal })
      .then((data) => {
        setText(formatHooks(data.hooks ?? {}))
        setRuns((data.runs ?? []).slice().reverse())
        setDirty(false)
      })
      .catch((err) => {
        if (!ac.signal.aborted) setError(formatError(err))
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false)
      })
    return () => { ac.abort() }
  }, [session.id])

  useEffect(() => {
    const unsubscribe = hub.subscribe(session.id)
    const removeListener = hub.addSessionListener(session.id, (frame) => {
      if (frame.kind !== 'hook-run') return
      setRuns((prev) => upsertRun(prev, frame.event))
    })
    return () => {
      removeListener()
      unsubscribe()
    }
  }, [hub, session.id])

  // ── Actions ─────────────────────────────────────────────────────
  const applyConfig = useCallback(async (configText: string) => {
    let hooks: unknown
    try {
      hooks = JSON.parse(configText)
    } catch (err) {
      setError(t('panel.hooks.invalidJson', { message: formatError(err) }))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const result = await api.put<{ session: SessionInfo; hooks: SessionHooksConfig }>(
        `/sessions/${session.id}/hooks`,
        { hooks },
      )
      setText(formatHooks(result.hooks ?? {}))
      setDirty(false)
      onSessionUpdate(result.session)
    } catch (err) {
      setError(formatError(err))
    } finally {
      setSaving(false)
    }
  }, [onSessionUpdate, session.id, t])

  const handleTextChange = useCallback((value: string) => {
    setText(value)
    setDirty(true)
  }, [])

  const toggleEvent = useCallback((event: HookEvent) => {
    try {
      const parsed = JSON.parse(text) as SessionHooksConfig
      if (parsed[event] && parsed[event]!.length > 0) {
        delete parsed[event]
      } else {
        parsed[event] = [{ hooks: [] }]
      }
      setText(formatHooks(parsed))
      setDirty(true)
      setError(null)
    } catch (err) {
      setError(t('panel.hooks.invalidJson', { message: formatError(err) }))
    }
  }, [text, t])

  const removeMatcher = useCallback((event: HookEvent, matcherIdx: number) => {
    try {
      const parsed = JSON.parse(text) as SessionHooksConfig
      const matchers = parsed[event]
      if (!matchers) return
      matchers.splice(matcherIdx, 1)
      if (matchers.length === 0) delete parsed[event]
      setText(formatHooks(parsed))
      setDirty(true)
      setError(null)
    } catch (err) {
      setError(t('panel.hooks.invalidJson', { message: formatError(err) }))
    }
  }, [text, t])

  const insertTemplate = useCallback(() => {
    setText(formatHooks({
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{
            type: 'command',
            command: 'echo "PreToolUse: $CLAUDE_TOOL_NAME"',
            timeout: 10,
            // Optional per-hook field: onFailure: 'continue' | 'block' —
            // what a failure (non-0/2 exit, timeout, invalid JSON output)
            // does. 'continue' (default) reports and proceeds; 'block'
            // counts as exit code 2 and stops the guarded action. Ignored
            // for async hooks and on Stop/SubagentStop/TaskCompleted/
            // TeammateIdle.
          }],
        },
      ],
    }))
    setDirty(true)
    setError(null)
  }, [])

  if (loading) {
    // .settings-stack wrapper: the panel content has no padding of its own —
    // only a root stack gets it (messages.css `.settings-panel-content >
    // .settings-stack`), so a bare node would render flush to the edge.
    return (
      <div className="settings-stack">
        <div className="settings-note">{t('panel.hooks.loading')}</div>
      </div>
    )
  }

  return (
    <div className="settings-stack">
      {/* ── Configured Hooks ──────────────────────────────────────── */}
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.hooks.configuredTitle')}</h4>
          <span className="settings-group-desc">{t('panel.hooks.configuredDesc')}</span>
        </div>
        <div className="settings-group-body">
          {session.provider === 'native' && (
            <div className="settings-note hooks-native-source-note">
              {t('panel.hooks.nativeSourceNote')}
            </div>
          )}
          {noTriggerEvents.length > 0 && (
            <div className="settings-note hooks-no-trigger-note">
              {t('panel.hooks.noTrigger', { events: noTriggerEvents.join(', ') })}
            </div>
          )}
          {configuredEntries.length > 0 ? (
            <div className="hooks-config-list">
            {configuredEntries.map(({ event, matcherIdx, matcher }) => (
              <div key={`${event}-${matcherIdx}`} className="hooks-config-card">
                <div className="hooks-config-head">
                  <span className="hooks-event-tag">{event}</span>
                  {matcher.matcher && (
                    <HoverHint label={matcher.matcher} side="bottom" align="start">
                      <span className="hooks-matcher">
                        {matcher.matcher}
                      </span>
                    </HoverHint>
                  )}
                  <span style={{ display: 'flex', gap: 3, flex: 1 }}>
                    {matcher.hooks.map((hook, hi) => (
                      <span key={hi} className="hooks-type-badge">{hook.type}</span>
                    ))}
                  </span>
                  <div className="hooks-config-actions">
                    <HoverHint label={t('panel.hooks.removeMatcherHint')} side="top">
                      <button
                        className="btn btn-xs"
                        onClick={() => removeMatcher(event, matcherIdx)}
                        disabled={disabled || saving}
                      >
                        {t('panel.hooks.remove')}
                      </button>
                    </HoverHint>
                  </div>
                </div>
                <div className="hooks-config-detail">
                  {matcher.hooks.map((hook, hi) => (
                    <div key={hi}>
                      {'command' in hook && hook.command && (
                        <div className="hooks-detail-row">
                          <span className="hooks-detail-label">{HOOK_FIELD_NAMES.command}</span>
                          <span className="hooks-detail-value">{hook.command}</span>
                        </div>
                      )}
                      {'url' in hook && hook.url && (
                        <div className="hooks-detail-row">
                          <span className="hooks-detail-label">{HOOK_FIELD_NAMES.url}</span>
                          <span className="hooks-detail-value">{hook.url}</span>
                        </div>
                      )}
                      {'prompt' in hook && hook.prompt && (
                        <div className="hooks-detail-row">
                          <span className="hooks-detail-label">{HOOK_FIELD_NAMES.prompt}</span>
                          <span className="hooks-detail-value">{hook.prompt}</span>
                        </div>
                      )}
                      {hook.timeout != null && (
                        <div className="hooks-detail-row">
                          <span className="hooks-detail-label">{HOOK_FIELD_NAMES.timeout}</span>
                          <span className="hooks-detail-value">
                            {t('panel.hooks.seconds', { count: hook.timeout })}
                          </span>
                        </div>
                      )}
                      {'shell' in hook && hook.shell && (
                        <div className="hooks-detail-row">
                          <span className="hooks-detail-label">{HOOK_FIELD_NAMES.shell}</span>
                          <span className="hooks-detail-value">{hook.shell}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState icon={<IconZap size={16} />} title={t('panel.hooks.none')} />
        )}

          {dirty && (
            <button
              className="btn btn-sm btn-primary settings-apply-btn"
              onClick={() => applyConfig(text)}
              disabled={disabled || saving}
            >
              {saving ? t('panel.hooks.applying') : t('panel.hooks.applyChanges')}
            </button>
          )}
        </div>
      </section>

      {/* ── Available Events ──────────────────────────────────────── */}
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.hooks.availableTitle')}</h4>
          <span className="settings-group-desc">{t('panel.hooks.availableDesc')}</span>
        </div>
        <div className="settings-group-body">
          <span className="hint">
            {totalConfigured > 0
              ? t.plural('panel.hooks.count', totalConfigured)
              : t('panel.hooks.noneYet')}
          </span>
          <div className="hooks-categories">
          {EVENT_CATEGORIES.map((cat, ci) => {
            const count = categoryCounts[ci].total
            return (
              <AnimatedDetails
                key={cat.labelKey}
                className="hooks-category"
                summary={
                  <>
                    {t(cat.labelKey)}
                    <span className={`hooks-category-count${count > 0 ? ' has-hooks' : ''}`}>
                      {count > 0 ? `${count}` : '0'}
                    </span>
                  </>
                }
              >
                <div className="hooks-event-grid">
                  {cat.events.map((event) => {
                    const config = parsedConfig ?? {}
                    const hasHooks = totalHookCount(config[event]) > 0
                    return (
                      <HoverHint
                        key={event}
                        label={
                          hasHooks
                            ? t('panel.hooks.removeEvent', { event })
                            : t('panel.hooks.addEvent', { event })
                        }
                        side="top"
                      >
                        <button
                          type="button"
                          className={`hooks-event-badge${hasHooks ? ' active' : ''}`}
                          onClick={() => toggleEvent(event)}
                          disabled={disabled || saving}
                          aria-pressed={hasHooks}
                        >
                          {event}
                        </button>
                      </HoverHint>
                    )
                  })}
                </div>
              </AnimatedDetails>
            )
          })}
        </div>
        </div>
      </section>

      {/* ── Raw JSON Editor ───────────────────────────────────────── */}
      <section className="settings-group">
        <div className="settings-group-head">
          <div className="settings-group-head-row">
            <h4>{t('panel.hooks.advanced')}</h4>
            <div className="settings-section-head-actions">
              <button className="btn btn-sm" onClick={insertTemplate} disabled={disabled || saving}>
                {t('panel.hooks.template')}
              </button>
              <button
                className="btn btn-sm btn-primary"
                onClick={() => applyConfig(text)}
                disabled={disabled || saving || loading}
              >
                {saving ? t('panel.hooks.applying') : t('panel.hooks.applyHooks')}
              </button>
            </div>
          </div>
          <span className="settings-group-desc">{t('panel.hooks.rawDesc')}</span>
        </div>
        <div className="settings-group-body">
          {dirty && (
            <span className="hint" style={{ fontSize: 'var(--fs-xs)' }}>
              {t('panel.hooks.unsaved')}
            </span>
          )}
          <AnimatedDetails className="hooks-json-toggle" summary={t('panel.hooks.rawEditor')}>
            <textarea
              className="textarea"
              value={text}
              onChange={(e) => handleTextChange(e.target.value)}
              rows={14}
              spellCheck={false}
              disabled={disabled || saving || loading}
              style={{ marginTop: 6 }}
            />
          </AnimatedDetails>
          {error && <div className="settings-card-error" style={{ marginTop: 6 }}>{error}</div>}
        </div>
      </section>

      {/* ── Hook Activity ─────────────────────────────────────────── */}
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.hooks.activityTitle')}</h4>
          <span className="settings-group-desc">{t('panel.hooks.activityDesc')}</span>
        </div>
        <div className="settings-group-body">
          {runs.length === 0 && (
            <EmptyState icon={<IconClock size={16} />} title={t('panel.hooks.noRuns')} />
          )}
          {runs.map((run) => {
          const meta = STATUS_META[run.status] ?? STATUS_META.cancelled
          return (
            <div key={run.id} className="hooks-activity-card">
              <div className="hooks-activity-head">
                <span className="hooks-activity-dot" style={{ '--dot': meta.color } as React.CSSProperties} />
                <span className="hooks-activity-name">{run.hookName}</span>
                <span className="hooks-event-tag">{run.event}</span>
                <span className={`hooks-activity-status ${meta.cls}`}>
                  {t(STATUS_KEYS[run.status])}
                </span>
                {run.exitCode != null && run.exitCode !== 0 && (
                  <span className="hooks-activity-status error">
                    {t('panel.hooks.exit', { code: run.exitCode })}
                  </span>
                )}
                <span className="hooks-activity-time">{formatTime(run.updatedAt || run.startedAt)}</span>
              </div>
              {(run.output || run.stdout || run.stderr) && (
                <pre className="hooks-activity-output">
                  {run.output || run.stdout || run.stderr}
                </pre>
              )}
              {run.hookInput && (
                <HoverHint label={t('panel.hooks.inProcessInput')} side="top" align="start">
                  <pre className="hooks-activity-input">
                    {run.hookInput}
                  </pre>
                </HoverHint>
              )}
            </div>
          )
        })}
        </div>
      </section>
    </div>
  )
}
