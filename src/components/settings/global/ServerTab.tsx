// Server-wide limits and sandbox defaults tab.

import { SettingsRow } from '../../SettingsRow'
import { DaemonSection } from '../DaemonSection'
import { useT } from '../../../i18n/useT'
import type { SandboxMode } from '../../../../shared/sandbox'
import { Stepper } from './controls'

// ── Tab contents ─────────────────────────────────────────────────

// Raw config values for the two "unit" fields are bytes / milliseconds, but a
// human edits them in MB / minutes. Rounding only affects a value the user
// actually touches — untouched values are written back verbatim by the Save
// handler, so nothing is lost just by opening the modal.
const MB = 1024 * 1024
const MIN_MS = 60 * 1000

export function ServerTab({
  maxUploadBytes, historyCap, workingStuckMs, sandboxMode,
  onMaxUploadBytesChange, onHistoryCapChange,
  onWorkingStuckMsChange, onSandboxModeChange,
}: {
  maxUploadBytes: number
  historyCap: number
  workingStuckMs: number
  sandboxMode: SandboxMode
  onMaxUploadBytesChange: (v: number) => void
  onHistoryCapChange: (v: number) => void
  onWorkingStuckMsChange: (v: number) => void
  onSandboxModeChange: (v: SandboxMode) => void
}) {
  const uploadMb = Math.round(maxUploadBytes / MB)
  const stuckMin = Math.round(workingStuckMs / MIN_MS)
  const t = useT('settings')

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.server.limits')}</h4>
          <span className="settings-group-desc">{t('global.server.limitsDesc')}</span>
        </div>
        <SettingsRow
          title={t('global.server.maxUploadTitle')}
          hint={t('global.server.maxUploadHint')}
        >
          <Stepper
            ariaLabel={t('global.server.maxUploadAria')}
            value={uploadMb}
            min={0}
            step={1}
            suffix="MB"
            onChange={(mb) => onMaxUploadBytesChange(mb * MB)}
          />
        </SettingsRow>
        <SettingsRow
          title={t('global.server.historyTitle')}
          hint={t('global.server.historyHint')}
        >
          <Stepper
            ariaLabel={t('global.server.historyTitle')}
            value={historyCap}
            min={1}
            step={100}
            onChange={onHistoryCapChange}
          />
        </SettingsRow>
        <SettingsRow
          title={t('global.server.stuckTitle')}
          hint={workingStuckMs > 0
            ? t('global.server.stuckHintOn', { min: stuckMin })
            : t('global.server.stuckHintOff')}
        >
          <Stepper
            ariaLabel={t('global.server.stuckAria')}
            value={stuckMin}
            min={0}
            step={5}
            suffix="min"
            onChange={(min) => onWorkingStuckMsChange(min * MIN_MS)}
          />
        </SettingsRow>
        {/* No "Max group panels" row: the main area shows one session at a
            time and groups are unbounded, so `maxGroupPanels` has no effect.
            The loaded value still round-trips on Save so an older build
            reading the same config.json keeps its setting. */}
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.server.sandboxGroup')}</h4>
          <span className="settings-group-desc">{t('global.server.sandboxDesc')}</span>
        </div>
        <SettingsRow
          title={t('global.server.sandboxTitle')}
          hint={t('global.server.sandboxHint')}
        >
          <select
            className="select"
            aria-label={t('global.server.sandboxTitle')}
            value={sandboxMode}
            onChange={(e) => onSandboxModeChange(e.target.value as SandboxMode)}
          >
            <option value="off">{t('global.server.sandboxOff')}</option>
            <option value="workspace-write">{t('global.server.sandboxWorkspace')}</option>
          </select>
        </SettingsRow>
      </section>

      <DaemonSection />
    </div>
  )
}
