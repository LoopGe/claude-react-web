// Session Settings ? Appearance tab: per-session overrides over the global
// display defaults (pinned message, recap, transcript detail).

import type { SessionInfo } from '../../../types'
import type { GlobalPrefs } from '../../../types/config'
import type { TranscriptDetailMode } from '../../../../shared/transcript-detail'
import { useT } from '../../../i18n/useT'
import { SettingsRow } from '../../SettingsRow'
import { Switch } from '../../Switch'
import { Segmented } from '../../Segmented'
import { TRANSCRIPT_DETAIL_MODES } from '../../../../shared/transcript-detail'
import { TRANSCRIPT_DETAIL_LABEL_KEYS } from '../../transcript-detail-labels'

export interface AppearanceSettingsTabProps {
  session: SessionInfo
  globalPrefs: GlobalPrefs
  busy: boolean
  effShowPinned: boolean
  effAutoRecap: boolean
  effTranscriptDetail: TranscriptDetailMode
  changePref: (partial: {
    showPinnedUserMessage?: boolean | null
    autoRecap?: boolean | null
    transcriptDetail?: TranscriptDetailMode | null
  }) => Promise<void>
}

export function AppearanceSettingsTab({
  session, globalPrefs, busy, effShowPinned, effAutoRecap, effTranscriptDetail, changePref,
}: AppearanceSettingsTabProps) {
  const t = useT('settingsPanel')
  const tSettings = useT('settings')
  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.display.title')}</h4>
          <span className="settings-group-desc">
            {t('panel.display.desc')}
          </span>
        </div>
        {/* The switch reflects the EFFECTIVE value (session override ??
            global); toggling writes a per-session override. "Reset" clears
            the override so the session re-inherits the global default live. */}
        <SettingsRow
          title={t('display.pinnedTitle')}
          hint={<> {t('display.pinnedHint')}{' '}
            {session.showPinnedUserMessage === undefined
              ? t('panel.display.inheritingGlobal', {
                state: globalPrefs.showPinnedUserMessage ? t('state.on') : t('state.off'),
              })
              : t('panel.display.override')}
            {session.showPinnedUserMessage !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={busy || session.terminated}
                onClick={() => void changePref({ showPinnedUserMessage: null })}
              >
                {t('panel.display.resetInherit')}
              </button>
            )}</>}
        >
          <Switch
            label={t('panel.display.pinnedTitle')}
            checked={effShowPinned}
            disabled={busy || session.terminated}
            onChange={(next) => void changePref({ showPinnedUserMessage: next })}
          />
        </SettingsRow>

        <SettingsRow
          title={t('display.recapTitle')}
          hint={<> {t('display.recapHint')}{' '}
            {session.autoRecap === undefined
              ? t('panel.display.inheritingGlobal', {
                state: globalPrefs.autoRecap ? t('state.on') : t('state.off'),
              })
              : t('panel.display.override')}
            {session.autoRecap !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={busy || session.terminated}
                onClick={() => void changePref({ autoRecap: null })}
              >
                {t('panel.display.resetInherit')}
              </button>
            )}</>}
        >
          <Switch
            label={t('display.recapTitle')}
            checked={effAutoRecap}
            disabled={busy || session.terminated}
            onChange={(next) => void changePref({ autoRecap: next })}
          />
        </SettingsRow>
        <SettingsRow
          title={t('panel.display.transcriptDetail')}
          hint={<> {t('panel.display.transcriptDetailHint')}{' '}
            {session.transcriptDetail === undefined
              ? t('panel.display.inheritingGlobal', {
                state: tSettings(TRANSCRIPT_DETAIL_LABEL_KEYS[effTranscriptDetail]),
              })
              : t('panel.display.override')}
            {session.transcriptDetail !== undefined && (
              <button
                type="button"
                className="settings-reset-link"
                disabled={busy || session.terminated}
                onClick={() => void changePref({ transcriptDetail: null })}
              >
                {t('panel.display.resetInherit')}
              </button>
            )}</>}
        >
          <Segmented
            variant="grid"
            ariaLabel={t('panel.display.transcriptDetail')}
            value={effTranscriptDetail}
            options={TRANSCRIPT_DETAIL_MODES}
            labelFor={(mode) => tSettings(TRANSCRIPT_DETAIL_LABEL_KEYS[mode])}
            onChange={(mode) => void changePref({ transcriptDetail: mode })}
          />
        </SettingsRow>
      </section>
    </div>
  )
}
