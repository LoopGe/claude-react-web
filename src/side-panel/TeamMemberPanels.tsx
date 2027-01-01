// Inline member action panels for the Team page. State, drafts, config
// options and mutation callbacks stay in TeamPage; this component renders the
// one open panel under its member row (rename / config / permission / shutdown /
// remove). DOM structure and class names are preserved from the former inline JSX.

import type { Dispatch, SetStateAction } from 'react'
import type { TFunction } from '../i18n/useT'
import type { SessionInfo } from '../types'
import type { TeamMemberPermissionMode } from '../../shared/team'
import { TEAM_MEMBER_PERMISSION_MODES, TEAM_SHUTDOWN_REASON_MAX } from '../../shared/team'
import { permissionModeLabel } from '../components/permission-mode-display'
import {
  canonicalMemberMode,
  type MemberConfigDraft,
  type MemberPanel,
} from './team-page-helpers'

export interface TeamMemberPanelsProps {
  s: SessionInfo
  name: string
  panel: MemberPanel
  busy: boolean
  t: TFunction<'chat'>
  tCommon: TFunction<'common'>
  closeMemberPanels: () => void
  renameDraft: string
  renameError: string | null
  setRenameDraft: Dispatch<SetStateAction<string>>
  commitRename: (member: SessionInfo) => Promise<void>
  configDraft: MemberConfigDraft
  configError: string | null
  setConfigDraft: Dispatch<SetStateAction<MemberConfigDraft>>
  configModelPinned: boolean
  configEffortPinned: boolean
  leadModelId: string
  configModelIds: string[]
  modelOptions: { models: readonly { id: string; displayName?: string }[] }
  configEffortValue: string
  configEffortOptions: readonly { id: string; name: string }[]
  enabledAgentDefinitions: readonly { name: string; description?: string }[]
  commitMemberConfig: (member: SessionInfo) => Promise<void>
  permModeDraft: TeamMemberPermissionMode
  permModeError: string | null
  setPermModeDraft: Dispatch<SetStateAction<TeamMemberPermissionMode>>
  commitPermissionMode: (member: SessionInfo) => Promise<void>
  shutdownReason: string
  shutdownError: string | null
  setShutdownReason: Dispatch<SetStateAction<string>>
  submitShutdownRequest: (member: SessionInfo) => Promise<void>
  removeMember: (member: SessionInfo) => Promise<void>
}

export function TeamMemberPanels(props: TeamMemberPanelsProps) {
  const {
    s, name, panel, busy, t, tCommon, closeMemberPanels,
    renameDraft, renameError, setRenameDraft, commitRename,
    configDraft, configError, setConfigDraft, configModelPinned, configEffortPinned,
    leadModelId, configModelIds, modelOptions, configEffortValue, configEffortOptions,
    enabledAgentDefinitions, commitMemberConfig,
    permModeDraft, permModeError, setPermModeDraft, commitPermissionMode,
    shutdownReason, shutdownError, setShutdownReason, submitShutdownRequest, removeMember,
  } = props
  return (
    <>
                  {panel?.memberId === s.id && panel.kind === 'rename' && (
                    <div className="team-member-panel team-member-rename">
                      <label className="team-field">
                        <span>{t('team.memberRenameLabel')}</span>
                        <input
                          className="input"
                          aria-label={t('team.memberRenameLabel')}
                          value={renameDraft}
                          disabled={busy}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              if (e.nativeEvent.isComposing) return
                              e.preventDefault()
                              void commitRename(s)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              closeMemberPanels()
                            }
                          }}
                        />
                      </label>
                      {renameError && (
                        <p className="side-card-empty team-error team-member-error" role="alert">{renameError}</p>
                      )}
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void commitRename(s)}
                        >
                          {t('team.save')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'config' && (
                    <div className="team-member-panel team-member-config-form">
                      <span className="team-member-panel-title">
                        {t('team.memberConfig.panelLabel', { name })}
                      </span>
                      <label className="team-field">
                        <span>{t('team.memberConfig.modelLabel')}</span>
                        <select
                          className="input"
                          value={configDraft.model}
                          disabled={busy || configModelPinned}
                          onChange={(e) => {
                            const model = e.target.value
                            // Changing the base model drops the explicit effort
                            // (server rule) — reflect that in the draft, unless
                            // the selected agent pins effort (the pin wins and an
                            // explicit effort would be rejected).
                            setConfigDraft((prev) => ({
                              ...prev,
                              model,
                              effort: configEffortPinned || model === prev.model ? prev.effort : '',
                            }))
                          }}
                        >
                          <option value="">
                            {leadModelId !== ''
                              ? t('team.memberConfig.inheritLeadModel', { model: leadModelId })
                              : t('team.memberConfig.inheritLead')}
                          </option>
                          {configModelIds.map((id) => (
                            <option key={id} value={id}>
                              {modelOptions.models.find((model) => model.id === id)?.displayName ?? id}
                            </option>
                          ))}
                        </select>
                      </label>
                      {configModelPinned && (
                        <p className="side-card-empty">{t('team.memberConfig.pinnedHint')}</p>
                      )}
                      <label className="team-field">
                        <span>{t('team.memberConfig.effortLabel')}</span>
                        <select
                          className="input"
                          value={configEffortValue}
                          disabled={busy || configEffortPinned}
                          onChange={(e) => setConfigDraft((prev) => ({ ...prev, effort: e.target.value }))}
                        >
                          <option value="">{t('team.memberConfig.effortDefault')}</option>
                          {configEffortOptions.map((option) => (
                            <option key={option.id} value={option.id}>{option.name}</option>
                          ))}
                        </select>
                      </label>
                      {configEffortPinned && (
                        <p className="side-card-empty">{t('team.memberConfig.pinnedHint')}</p>
                      )}
                      <label className="team-field">
                        <span>{t('team.memberConfig.agentLabel')}</span>
                        <select
                          className="input"
                          value={configDraft.agent}
                          disabled={busy}
                          onChange={(e) => setConfigDraft((prev) => ({ ...prev, agent: e.target.value }))}
                        >
                          <option value="">{t('team.memberConfig.agentNone')}</option>
                          {enabledAgentDefinitions.map((def) => (
                            <option key={def.name} value={def.name}>
                              {def.description ? `${def.name} — ${def.description}` : def.name}
                            </option>
                          ))}
                          {configDraft.agent !== ''
                            && !enabledAgentDefinitions.some((def) => def.name === configDraft.agent) && (
                            <option value={configDraft.agent}>{configDraft.agent}</option>
                          )}
                        </select>
                      </label>
                      {configError && (
                        <p className="side-card-empty team-error team-member-error" role="alert">
                          {configError}
                        </p>
                      )}
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void commitMemberConfig(s)}
                        >
                          {t('team.save')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'permission' && (
                    <div className="team-member-panel team-permission-form">
                      <label className="team-field">
                        <span>{t('team.permission.panelLabel', { name })}</span>
                        <select
                          className="input"
                          value={permModeDraft}
                          disabled={busy}
                          onChange={(e) => setPermModeDraft(e.target.value as TeamMemberPermissionMode)}
                        >
                          {TEAM_MEMBER_PERMISSION_MODES.map((mode) => (
                            <option key={mode} value={mode}>{permissionModeLabel(mode, tCommon)}</option>
                          ))}
                        </select>
                      </label>
                      <p className="side-card-empty">
                        {t('team.permission.panelHint', {
                          mode: permissionModeLabel(canonicalMemberMode(s.permissionMode), tCommon),
                        })}
                      </p>
                      {permModeError && (
                        <p className="side-card-empty team-error team-member-error" role="alert">
                          {permModeError}
                        </p>
                      )}
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void commitPermissionMode(s)}
                        >
                          {t('team.permission.confirm')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'shutdown' && (
                    <div className="team-member-panel team-member-shutdown-form">
                      <label className="team-field">
                        <span>{t('team.shutdown.reasonLabel')}</span>
                        <input
                          className="input"
                          value={shutdownReason}
                          placeholder={t('team.shutdown.reasonPlaceholder')}
                          disabled={busy}
                          maxLength={TEAM_SHUTDOWN_REASON_MAX}
                          onChange={(e) => setShutdownReason(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                              e.preventDefault()
                              void submitShutdownRequest(s)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              closeMemberPanels()
                            }
                          }}
                        />
                      </label>
                      {shutdownError && (
                        <p className="side-card-empty team-error team-member-error" role="alert">
                          {shutdownError}
                        </p>
                      )}
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void submitShutdownRequest(s)}
                        >
                          {t('team.shutdown.confirm')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'remove' && (
                    <div className="team-member-panel team-member-remove-confirm">
                      <p className="side-card-empty">{t('team.memberRemoveConfirm', { name })}</p>
                      <p className="side-card-empty">{t('team.memberRemoveHint')}</p>
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void removeMember(s)}
                        >
                          {t('team.memberRemoveConfirmAction')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
    </>
  )
}
