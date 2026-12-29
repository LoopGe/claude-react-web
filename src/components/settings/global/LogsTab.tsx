// Runtime log level/scopes and file logging controls.

import { useCallback, useEffect, useState } from 'react'
import { api } from '../../../hooks/useApi'
import { useT } from '../../../i18n/useT'
import { IconCheck } from '../../icons/ToolIcons'
import { LOG_LEVEL_ENV, LOG_SCOPES_ENV } from '../settings-copy'
import { Field } from './controls'

type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace'

interface LogConfig {
  level: LogLevel
  scopes: string[] | null
  availableLevels: readonly LogLevel[]
}

// ── Logs tab ─────────────────────────────────────────────────────

/** Runtime log-level / scope-filter control and file-logging toggle.
 *  Level/scopes are in-memory only (reset on restart). File logging is
 *  persisted to config.json. */
export function LogsTab() {
  const t = useT('settings')
  const [config, setConfig] = useState<LogConfig | null>(null)
  const [scopesInput, setScopesInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  // — File logging state ?
  const [fileLogEnabled, setFileLogEnabled] = useState(false)
  const [fileLogPath, setFileLogPath] = useState<string | null>(null)
  const [fileBusy, setFileBusy] = useState(false)

  useEffect(() => {
    const ac = new AbortController()
    api
      .get<LogConfig>('/log', { signal: ac.signal })
      .then((cfg) => {
        setConfig(cfg)
        setScopesInput(cfg.scopes ? cfg.scopes.join(',') : '')
      })
      .catch((e) => {
        if ((e as Error).name !== 'AbortError') setErr((e as Error).message)
      })
    // Fetch file logging state
    api
      .get<{ enabled: boolean; path: string | null }>('/log/file', { signal: ac.signal })
      .then((r) => {
        setFileLogEnabled(r.enabled)
        setFileLogPath(r.path)
      })
      .catch(() => { /* non-critical */ })
    return () => ac.abort()
  }, [])

  const apply = useCallback(async (patch: { level?: LogLevel; scopes?: string[] | null }) => {
    setBusy(true)
    setErr(null)
    try {
      const next = await api.put<LogConfig>('/log', patch)
      setConfig(next)
      setScopesInput(next.scopes ? next.scopes.join(',') : '')
      setSavedAt(Date.now())
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }, [])

  const toggleFileLogging = useCallback(async () => {
    setFileBusy(true)
    setErr(null)
    try {
      const next = await api.put<{ enabled: boolean; path: string | null }>('/log/file', { enabled: !fileLogEnabled })
      setFileLogEnabled(next.enabled)
      setFileLogPath(next.path)
      setSavedAt(Date.now())
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setFileBusy(false)
    }
  }, [fileLogEnabled])

  if (!config) {
    return <div className="settings-loading">{t('global.logs.loadingConfig')}</div>
  }

  const onScopesBlur = () => {
    const trimmed = scopesInput.trim()
    const parsed = trimmed ? trimmed.split(',').map((s) => s.trim()).filter(Boolean) : null
    const current = config.scopes ?? null
    // Only PUT if it changed.
    const changed =
      (parsed === null) !== (current === null) ||
      (parsed && current && (parsed.length !== current.length || parsed.some((s, i) => s !== current[i])))
    if (changed) void apply({ scopes: parsed && parsed.length > 0 ? parsed : null })
  }

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.logs.title')}</h4>
          <span className="settings-group-desc">
            {t('global.logs.descPrefix')}{' '}<strong>{t('global.logs.descNotPersisted')}</strong>
            {t('global.logs.descSuffix', { level: LOG_LEVEL_ENV, scopes: LOG_SCOPES_ENV })}
          </span>
        </div>
        <div className="settings-group-body">
          <Field
            label={t('global.logs.fieldLevel')}
            hint={t('global.logs.levelHint')}
          >
            <select
              className="input"
              value={config.level}
              disabled={busy}
              onChange={(e) => void apply({ level: e.target.value as LogLevel })}
            >
              {config.availableLevels.map((lvl) => (
                <option key={lvl} value={lvl}>{lvl}</option>
              ))}
            </select>
          </Field>

          <Field
            label={t('global.logs.fieldScope')}
            hint={t('global.logs.scopeHint')}
          >
            <input
              className="input u-w-full"
              type="text"
              value={scopesInput}
              disabled={busy}
              placeholder={t('global.logs.scopePlaceholder')}
              onChange={(e) => setScopesInput(e.target.value)}
              onBlur={onScopesBlur}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  ;(e.target as HTMLInputElement).blur()
                }
              }}
            />
          </Field>
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.logs.fileTitle')}</h4>
          <span className="settings-group-desc">
            {fileLogEnabled && fileLogPath
              ? t('global.logs.writingTo', { path: fileLogPath })
              : t('global.logs.fileDesc')}
          </span>
        </div>
        <div className="settings-group-body">
          <Field label={t('global.logs.logToFile')}>
            <button
              className="btn btn-sm"
              disabled={fileBusy}
              onClick={toggleFileLogging}
            >
              {fileBusy ? '...' : fileLogEnabled ? t('state.on') : t('state.off')}
            </button>
          </Field>
        </div>
      </section>

      {/* Tab-level status strip — err/savedAt are shared by BOTH groups
          (apply() and toggleFileLogging() write the same state), so it must
          not read as belonging to the File logging card. */}
      {err && <div className="modal-error">{err}</div>}
      {savedAt && !err && (
        <div className="u-fs-sm u-ok-text u-inline-flex u-items-center u-gap-1">
          <IconCheck size={12} /> {t('global.logs.updated')}
        </div>
      )}
    </div>
  )
}
