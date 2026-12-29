// Global appearance defaults tab (language, pinned/recap, transcript detail).

import { SettingsRow } from '../../SettingsRow'
import { Segmented } from '../../Segmented'
import { Switch } from '../../Switch'
import { useT } from '../../../i18n/useT'
import type { ModalAppearancePrefs } from '../../../types/config'
import { AUTO_LOCALE_PREFERENCE, LOCALE_DEFINITIONS, isLocalePreference } from '../../../../shared/i18n/locales'
import { TRANSCRIPT_DETAIL_MODES } from '../../../../shared/transcript-detail'
import { TRANSCRIPT_DETAIL_LABEL_KEYS } from '../../transcript-detail-labels'

/** Display / behaviour defaults applied to every session, overridable per
 *  session from the session Settings panel's own Appearance tab. Split out of
 *  the Server tab, which now holds only server-wide limits.
 *  Receives the staged `ModalAppearancePrefs` object and a single `onPatch` callback
 *  that merges a Partial — each control patches only its own key, so an edit to
 *  one field never clobbers the others. Exported for direct unit testing of the
 *  values/onPatch contract. */

export function AppearanceTab({
  values,
  onPatch,
}: {
  values: ModalAppearancePrefs
  onPatch: (patch: Partial<ModalAppearancePrefs>) => void
}) {
  // The whole tab is translated through the `settings` namespace, so every
  // literal below is keyed — the one exception is the Accept-Language-style
  // language *names*, which are self-naming by design (LOCALE_DEFINITIONS).
  const t = useT('settings')
  return (
    <div className="settings-stack">
      {/* Language leads: it changes how every other label on this page reads,
          so it belongs above the rows it applies to. */}
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('language.group')}</h4>
          <span className="settings-group-desc">{t('language.groupHint')}</span>
        </div>
        <SettingsRow title={t('language.title')} hint={t('language.hint')}>
          <select
            className="select"
            aria-label={t('language.title')}
            value={values.language}
            onChange={(e) => {
              // Narrow the raw DOM string instead of casting: only a value the
              // catalog serves may reach PUT /config, where it would otherwise
              // persist as a preference no dictionary can answer.
              const next = e.target.value
              if (isLocalePreference(next)) onPatch({ language: next })
            }}
          >
            <option value={AUTO_LOCALE_PREFERENCE}>{t('language.auto')}</option>
            {LOCALE_DEFINITIONS.map((definition) => (
              <option key={definition.id} value={definition.id}>
                {definition.label}
              </option>
            ))}
          </select>
        </SettingsRow>
      </section>
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.display.title')}</h4>
          <span className="settings-group-desc">
            {t('global.display.desc')}
          </span>
        </div>
        <SettingsRow
          title={t('display.pinnedTitle')}
          hint={t('display.pinnedHint')}
        >
          <Switch
            label={t('display.pinnedTitle')}
            checked={values.showPinnedUserMessage}
            onChange={(on) => onPatch({ showPinnedUserMessage: on })}
          />
        </SettingsRow>
        <SettingsRow
          title={t('display.recapTitle')}
          hint={t('display.recapHint')}
        >
          <Switch
            label={t('display.recapTitle')}
            checked={values.autoRecap}
            onChange={(on) => onPatch({ autoRecap: on })}
          />
        </SettingsRow>
        <SettingsRow
          title={t('global.display.transcriptDetail')}
          hint={t('global.display.transcriptDetailHint')}
        >
          <Segmented
            variant="grid"
            ariaLabel={t('global.display.transcriptDetail')}
            value={values.transcriptDetail}
            options={TRANSCRIPT_DETAIL_MODES}
            labelFor={(mode) => t(TRANSCRIPT_DETAIL_LABEL_KEYS[mode])}
            onChange={(mode) => onPatch({ transcriptDetail: mode })}
          />
        </SettingsRow>
      </section>
    </div>
  )
}
