import { useState } from 'react'
import { useDiagnostics } from '../hooks/useDiagnostics'
import { SettingsRow } from './SettingsRow'
import { Skeleton } from './Skeleton'
import { useT } from '../i18n/useT'
import { formatError } from '../utils/format-error'

/** Lines shown in the Diagnostics tab — full context for deep inspection. */
const STDERR_PANEL_LINES = 100

export function DiagnosticsPanel({ sessionId }: { sessionId: string }) {
  const t = useT('settingsPanel')
  const { data, loading, error, refresh, setCliDebug } = useDiagnostics(sessionId)
  const [saving, setSaving] = useState(false)
  const [mutationError, setMutationError] = useState<string | null>(null)

  async function choose(value: boolean | null) {
    setSaving(true)
    setMutationError(null)
    try {
      await setCliDebug(value)
    } catch (e) {
      setMutationError(formatError(e))
    } finally {
      setSaving(false)
    }
  }

  if (loading && !data) {
    return (
      <div className="settings-stack">
        <div>
          <span className="settings-note">{t('panel.diag.loading')}</span>
          <Skeleton rows={2} />
        </div>
      </div>
    )
  }
  if (error && !data) {
    return (
      <div className="settings-stack">
        <div className="settings-card-error">{error}</div>
      </div>
    )
  }

  const stderrLines = data?.stderrTail ?? []

  return (
    <div className="settings-stack">
      <div className="settings-tab-head">
        <h4>{t('panel.diag.title')}</h4>
        <button className="btn btn-sm" onClick={() => void refresh()}>
          {t('panel.diag.refresh')}
        </button>
      </div>

      <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.diag.cliDebugging')}</h4>
            <span className="settings-group-desc">{t('panel.diag.cliDebuggingDesc')}</span>
          </div>
          <SettingsRow
            stack
            title={t('panel.diag.cliDebugLogging')}
            hint={t('panel.diag.cliDebugHint')}
          >
            <select
              className="select"
              value={data?.cliDebug.perSession === undefined ? '' : data.cliDebug.perSession ? 'on' : 'off'}
              onChange={(e) => {
                const v = e.target.value
                void choose(v === '' ? null : v === 'on')
              }}
              disabled={saving}>
              <option value="">
                {t('panel.diag.global', {
                  state: data?.cliDebug.global ? t('panel.diag.stateOn') : t('panel.diag.stateOff'),
                })}
              </option>
              <option value="on">{t('panel.diag.on')}</option>
              <option value="off">{t('panel.diag.off')}</option>
            </select>
          </SettingsRow>
        </section>

        <section className="settings-group">
          <div className="settings-group-head">
            <h4>{t('panel.diag.processOutput')}</h4>
            <span className="settings-group-desc">{t('panel.diag.processOutputDesc')}</span>
          </div>
          <SettingsRow
            stack
            title={t('panel.diag.stderrTail')}
            hint={t.plural('panel.diag.linesCaptured', stderrLines.length)}
          >
            <pre className="diag-stderr">
              {stderrLines.slice(-STDERR_PANEL_LINES).join('\n') || t('panel.diag.noStderr')}
            </pre>
          </SettingsRow>
        </section>

        {data?.debugLog.exists && (
          <section className="settings-group">
            <div className="settings-group-head">
              <h4>{t('panel.diag.debugLog')}</h4>
              <span className="settings-group-desc">{t('panel.diag.debugLogDesc')}</span>
            </div>
            <SettingsRow stack title={t('panel.diag.logPath')}>
              <code className="settings-note">{data.debugLog.path}</code>
              <span className="settings-note">
                {' '}
                {t('panel.diag.bytes', { n: data.debugLog.size ?? '—' })}
              </span>
            </SettingsRow>
          </section>
        )}

      {mutationError && <div className="settings-card-error">{mutationError}</div>}
    </div>
  )
}
