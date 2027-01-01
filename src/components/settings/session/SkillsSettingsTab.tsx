// Session Settings → Skills tab: per-session skill policy plus the loaded-skill
// token breakdown with its own reload/retry controls.

import type { SessionInfo, SessionSkillOverride } from '../../../types'
import type { ContextUsage } from '../../../types/context-usage'
import { useT } from '../../../i18n/useT'
import { formatTokens } from '../../../utils/format'
import { AnimatedDetails } from '../../AnimatedCollapse'
import { IconLoader } from '../../icons/ToolIcons'
import { LoadedSkillsRows, SessionSkillPolicyCard } from '../../SettingsPanelSections'

export interface SkillsSettingsTabProps {
  session: SessionInfo
  busy: boolean
  usage: ContextUsage | null
  usageError: boolean
  loadingUsage: boolean
  reloadingSkills: boolean
  onReloadSkills: () => void
  onRetryUsage: () => void
  onApplySkillOverride: (override: SessionSkillOverride) => Promise<void>
}

export function SkillsSettingsTab({
  session,
  busy,
  usage,
  usageError,
  loadingUsage,
  reloadingSkills,
  onReloadSkills,
  onRetryUsage,
  onApplySkillOverride,
}: SkillsSettingsTabProps) {
  const t = useT('settingsPanel')
  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.skills.policyTitle')}</h4>
          <span className="settings-group-desc">
            {t('panel.skills.policyDesc')}
          </span>
        </div>
        <div className="settings-group-body">
          <SessionSkillPolicyCard
            session={session}
            disabled={busy || session.terminated}
            onApply={onApplySkillOverride}
          />
        </div>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.skills.loadedTitle')}</h4>
          <span className="settings-group-desc">{t('panel.skills.loadedDesc')}</span>
        </div>
        <div className="settings-group-body">
          {usage?.skills && (
            <div className="settings-skill-reload-row">
              <AnimatedDetails
                className="settings-detail"
                summary={t('panel.skills.summary', {
                  loaded: usage.skills.includedSkills,
                  total: usage.skills.totalSkills,
                  tokens: formatTokens(usage.skills.tokenCount),
                })}
              >
                <div className="settings-detail-body">
                  <LoadedSkillsRows
                    rows={usage.skills.skillFrontmatter ?? []}
                    cwd={session.cwd}
                  />
                </div>
              </AnimatedDetails>
              {/* Also disabled for dormant sessions: a cached breakdown keeps
                  the row visible after running→dormant (the panel is keyed by
                  session id, not liveness), but the reload POST would 410 and
                  the follow-up refetch could never run. */}
              <button className="btn btn-sm" onClick={onReloadSkills} disabled={busy || session.terminated || !session.running || reloadingSkills || loadingUsage}>
                {reloadingSkills ? <IconLoader size={12} className="settings-card-spin" /> : t('panel.skills.reload')}
              </button>
            </div>
          )}
          {/* The token detail rides the live-only detailed read; surface its
              non-success states instead of silently rendering nothing. The
              error hint is gated on usageError ALONE (plus !loadingUsage): a
              failed refresh must stay visible even while stale rows render,
              but not double up with the loading hint during a retry. */}
          {!session.running && !session.terminated && (
            <span className="hint">{t('panel.skills.resumeHint')}</span>
          )}
          {/* Shown for BOTH the initial load and a reload-triggered refetch —
              gating it on !usage?.skills would leave a refresh spinning with
              stale rows and no visible reason for the disabled button. */}
          {session.running && loadingUsage && (
            <span className="hint">{t('panel.skills.loading')}</span>
          )}
          {session.running && usageError && !loadingUsage && (
            <span className="hint">
              {usage?.skills
                ? t('panel.skills.refreshFailed') + ' '
                : t('panel.skills.loadFailed') + ' '}
              <button type="button" className="settings-reset-link" onClick={onRetryUsage}>{t('panel.skills.retryLink')}</button>
            </span>
          )}
        </div>
      </section>
    </div>
  )
}
