// Session Settings ? General tab (read-only identity, live title/model/
// permission/task-budget controls, and plugin session-settings sections).

import type { Dispatch, RefObject, SetStateAction } from 'react'
import type { PermissionMode, SessionInfo } from '../../../types'
import { useT } from '../../../i18n/useT'
import { HoverHint } from '../../HoverHint'
import { SettingsRow } from '../../SettingsRow'
import { SessionProfileSelect } from '../../SessionProfileSelect'
import { PluginSessionSettingsSections } from '../PluginSessionSettings'
import { CAN_USE_TOOL_CALLBACK } from '../settings-copy'
import { PERMISSION_PRESETS, canonicalModeForPreset, presetForMode } from '../../../../shared/permission-modes'

export interface GeneralSettingsTabProps {
  session: SessionInfo
  onSessionUpdate: (session: SessionInfo) => void
  panelUid: string
  titleInputRef: RefObject<HTMLInputElement | null>
  titleDraft: string
  setTitleDraft: Dispatch<SetStateAction<string>>
  skipCommitRef: RefObject<boolean>
  commitTitle: () => Promise<void>
  modelOptions: { models: readonly { id: string; displayName?: string }[] }
  changeModel: (model: string) => unknown
  changePermissionMode: (mode: PermissionMode) => unknown
  busy: boolean
  taskBudgetInputRef: RefObject<HTMLInputElement | null>
  taskBudgetDraft: string
  setTaskBudgetDraft: Dispatch<SetStateAction<string>>
  commitTaskBudget: () => Promise<void>
}

export function GeneralSettingsTab({
  session, onSessionUpdate, panelUid, titleInputRef, titleDraft, setTitleDraft,
  skipCommitRef, commitTitle, modelOptions, changeModel, changePermissionMode,
  busy, taskBudgetInputRef, taskBudgetDraft, setTaskBudgetDraft, commitTaskBudget,
}: GeneralSettingsTabProps) {
  const t = useT('settingsPanel')
  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.session.title')}</h4>
          <span className="settings-group-desc">{t('panel.session.desc')}</span>
        </div>
        <SettingsRow stack title={t('panel.session.id')}>
          <HoverHint label={session.id} side="top">
            <div className="settings-readonly-value mono">{session.id}</div>
          </HoverHint>
        </SettingsRow>
        <SettingsRow stack title={t('panel.session.cwd')}>
          <HoverHint label={session.cwd ?? '—'} side="top">
            <div className="settings-readonly-value mono">{session.cwd ?? '—'}</div>
          </HoverHint>
        </SettingsRow>
        <SettingsRow stack title={t('panel.session.created')}>
          <HoverHint label={new Date(session.createdAt).toLocaleString()} side="top">
            <div className="settings-readonly-value">{new Date(session.createdAt).toLocaleString()}</div>
          </HoverHint>
        </SettingsRow>
      </section>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('panel.live.title')}</h4>
          <span className="settings-group-desc">{t('panel.live.desc')}</span>
        </div>
        <SettingsRow stack title={<label htmlFor={panelUid + '-title'}>{t('panel.live.titleField')}</label>}>
          <input
            id={panelUid + '-title'}
            ref={titleInputRef}
            className="input"
            value={titleDraft}
            placeholder={t('panel.live.autoPlaceholder')}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => void commitTitle()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                ;(e.currentTarget as HTMLInputElement).blur()
              } else if (e.key === 'Escape') {
                // Only intercept Escape when there are pending edits —
                // otherwise let it propagate so the global Escape chain
                // closes the panel as usual.
                if (titleDraft.trim() !== (session.title ?? '').trim()) {
                  e.preventDefault()
                  e.stopPropagation()
                  skipCommitRef.current = true
                  setTitleDraft(session.title ?? '')
                }
                ;(e.currentTarget as HTMLInputElement).blur()
              }
            }}
          />
        </SettingsRow>
        <SessionProfileSelect session={session} onSessionUpdate={onSessionUpdate} />
        <SettingsRow
          stack
          title={<label htmlFor={panelUid + '-model'}>{t('panel.live.model')}</label>}
          hint={t('panel.live.modelHint')}
        >
          <select
            id={panelUid + '-model'}
            className="select"
            value={session.model ?? ''}
            onChange={(e) => void changeModel(e.target.value)}
            disabled={busy || session.terminated}
          >
            <option value="">{t('models.defaultOption')}</option>
            {modelOptions.models.map((m) => (
              <option key={m.id} value={m.id}>
                {/* `||` not `??` — SDK has been observed to return
                 *  display_name as an empty string for some proxy
                 *  providers, which would render a blank label even
                 *  though the id is well-formed. */}
                {m.displayName || m.id}
              </option>
            ))}
          </select>
        </SettingsRow>

        <SettingsRow
          stack
          title={<label htmlFor={panelUid + '-permission-mode'}>{t('panel.live.permissionMode')}</label>}
          hint={<>{t('panel.live.permissionHintPrefix')}{' '}
            <code>{CAN_USE_TOOL_CALLBACK}</code> {t('panel.live.permissionHintSuffix')}</>}
        >
          <select
            id={panelUid + '-permission-mode'}
            className="select"
            value={canonicalModeForPreset(presetForMode(session.permissionMode))}
            onChange={(e) => void changePermissionMode(e.target.value as PermissionMode)}
            disabled={busy || session.terminated}
          >
            {PERMISSION_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.mode}>
                {t(preset.labelKey)}
              </option>
            ))}
          </select>
        </SettingsRow>

        <SettingsRow
          stack
          title={<label htmlFor={panelUid + '-task-budget'}>{t('panel.live.taskBudget')}</label>}
          hint={t('panel.live.taskBudgetHint')}
        >
          <input
            id={panelUid + '-task-budget'}
            ref={taskBudgetInputRef}
            className="input"
            type="text"
            inputMode="numeric"
            placeholder={t('panel.live.nonePlaceholder')}
            value={taskBudgetDraft}
            onChange={(e) => setTaskBudgetDraft(e.target.value)}
            onBlur={() => void commitTaskBudget()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                ;(e.currentTarget as HTMLInputElement).blur()
              }
            }}
          />
        </SettingsRow>
      </section>

      <PluginSessionSettingsSections
        session={session}
        onSessionUpdate={onSessionUpdate}
        disabled={busy}
      />

    </div>
  )
}
