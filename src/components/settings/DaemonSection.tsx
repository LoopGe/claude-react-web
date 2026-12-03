// Global Settings → Server tab section for daemon auto-start. Deliberately
// NOT part of the unified Save: every action here is an immediate POST
// (enable/disable/start/stop) whose side effect is OS registration, not a
// config.json field edit. Status is self-fetched — the toggle reflects the
// server-reported actual state, never an optimistic guess. All states render
// through the shared SettingsRow layout so nothing sits flush to the card.
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../hooks/useApi'
import { isDesktopHost } from '../../host-capabilities'
import { Switch } from '../Switch'
import { SettingsRow } from '../SettingsRow'
import { useT } from '../../i18n/useT'

interface DaemonStatus {
  supported: boolean
  supportReason?: string
  mechanism: string
  configEnabled: boolean
  osRegistered: boolean
  drift: boolean
  daemonAlive: boolean
  child: { state: string; uptimeSec: number; restartCount: number; lastError: string | null } | null
}

type DaemonAction = '/daemon/enable' | '/daemon/disable' | '/daemon/start' | '/daemon/stop'

export function DaemonSection() {
  const t = useT('settings')
  const [status, setStatus] = useState<DaemonStatus | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const desktop = isDesktopHost()

  const refresh = useCallback(async () => {
    // Owns `error` while loading: success clears it, failure sets it. act()
    // re-raises its OWN action error AFTER refresh so a successful refresh
    // can't swallow it.
    try {
      setStatus(await api.get<DaemonStatus>('/daemon/status'))
      setError(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      // The section must stay VISIBLE on a failed first load: silently
      // rendering null is how this feature hid from users entirely.
      setLoaded(true)
    }
  }, [])

  useEffect(() => {
    if (desktop) return
    // refresh is async — every setState inside runs after an await, never
    // synchronously in the effect body (same pattern as SetupPage's probe).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh()
  }, [desktop, refresh])

  if (desktop || !loaded) return null

  const act = async (path: DaemonAction) => {
    setBusy(true)
    let actionError: string | null = null
    try {
      // POST responses are action acks ({ok, started}/{ok, stopping}), NOT a
      // DaemonStatus — never feed them into status state. Re-read the truth.
      await api.post(path, {})
    } catch (e) {
      actionError = (e as Error).message
    }
    await refresh()
    if (actionError) setError(actionError)
    setBusy(false)
  }

  if (status == null) {
    return (
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('daemon.title')}</h4>
        </div>
        <SettingsRow
          title={t('daemon.loadFailed')}
          hint={<span style={{ color: 'var(--msg-error-fg)' }}>{error ?? t('daemon.unknownError')}</span>}
        >
          <button type="button" className="btn" onClick={() => void refresh()}>{t('action.retry')}</button>
        </SettingsRow>
      </section>
    )
  }

  if (!status.supported) {
    // e.g. tsx dev mode: the daemon drives the production bundle. Show WHY
    // instead of controls — the reason is the actionable part.
    return (
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('daemon.title')}</h4>
        </div>
        <SettingsRow
          title={t('daemon.unsupportedTitle')}
          hint={status.supportReason ?? t('daemon.unsupportedHint')}
        >
          <span className="settings-row-hint">—</span>
        </SettingsRow>
      </section>
    )
  }

  const checked = status.osRegistered

  return (
    <section className="settings-group">
      <div className="settings-group-head">
        <h4>{t('daemon.title')}</h4>
        <span className="settings-group-desc">
          {t('daemon.hint', { mechanism: status.mechanism })}
        </span>
      </div>
      <SettingsRow
        title={t('daemon.switch')}
        hint={t('daemon.switchHint')}
      >
        <Switch
          label={t('daemon.switch')}
          checked={checked}
          disabled={busy}
          onChange={(v) => void act(v ? '/daemon/enable' : '/daemon/disable')}
        />
      </SettingsRow>
      {status.drift && (
        <SettingsRow
          title={t('daemon.driftTitle')}
          hint={t('daemon.driftHint')}
        >
          <button type="button" className="btn" disabled={busy} onClick={() => void act('/daemon/enable')}>{t('daemon.reregister')}</button>
        </SettingsRow>
      )}
      {status.daemonAlive && (
        <SettingsRow
          title={t('daemon.runningTitle', { state: status.child ? status.child.state : t('daemon.stateUnknown') })}
          hint={status.child
            ? t('daemon.runningHint', {
                uptime: status.child.uptimeSec,
                restarts: `${status.child.restartCount} ${t.plural('daemon.restartsSuffix', status.child.restartCount)}`,
                lastError: status.child.lastError
                  ? t('daemon.lastErrorSuffix', { error: status.child.lastError })
                  : '',
              })
            : t('daemon.stopHint')}
        >
          <button type="button" className="btn" disabled={busy} onClick={() => void act('/daemon/stop')}>
            {t('daemon.stopNow')}
          </button>
        </SettingsRow>
      )}
      {!status.daemonAlive && status.osRegistered && (
        <SettingsRow
          title={t('daemon.notRunningTitle')}
          hint={t('daemon.notRunningHint')}
        >
          <button type="button" className="btn" disabled={busy} onClick={() => void act('/daemon/start')}>
            {t('daemon.startNow')}
          </button>
        </SettingsRow>
      )}
      {error && <p role="alert" className="settings-row-hint" style={{ color: 'var(--msg-error-fg)' }}>{error}</p>}
    </section>
  )
}
