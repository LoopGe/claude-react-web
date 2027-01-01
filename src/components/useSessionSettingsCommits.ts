// Session generation-setting commits for ChatPanel: permission mode, fast mode,
// effort level, model+effort, main-thread agent, and thinking. Each commit uses
// the optimistic-update + rollback-toast contract; the hook owns only the
// mutation wiring, while ChatPanel owns the menu/switch state and composer UI.

import { useCallback } from 'react'
import { api } from '../hooks/useApi'
import type { TFunction } from '../i18n/useT'
import type { EffortLevel, SessionInfo, ThinkingSetting } from '../types'
import { resolveModelCapabilities } from '../../shared/model-capability'
import {
  canonicalModeForPreset,
  presetForMode,
  type PermissionPresetId,
} from '../../shared/permission-modes'
import { shortenModel } from '../utils/session-status'
import { sameThinkingSetting } from './chat-panel-settings'

type ModelReasoning = ReturnType<typeof resolveModelCapabilities>['reasoning']

/** Optimistic-update helper: POST to `apiPath`, update session on success,
 *  rollback + show error toast on failure. Returns the round-trip promise so
 *  callers can track in-flight state; it never rejects — the failure path is
 *  the toast + rollback above. */
function commitWithRollback(
  session: SessionInfo,
  apiPath: string,
  payload: Record<string, unknown>,
  before: Partial<SessionInfo>,
  errorMsg: string,
  onSessionUpdate: (s: SessionInfo) => void,
  showError: (msg: string) => void,
) {
  return api
    .post<{ session: SessionInfo }>(apiPath, payload)
    .then((r) => onSessionUpdate(r.session))
    .catch(() => {
      showError(errorMsg)
      onSessionUpdate({ ...session, ...before } as SessionInfo)
    })
}

export interface SessionSettingsCommitDeps {
  session: SessionInfo
  onSessionUpdate: (s: SessionInfo) => void
  showError: (msg: string) => void
  tRuntime: TFunction<'runtime'>
  tStatus: TFunction<'status'>
  chipsDisabled: boolean
  modelSwitchLabel: string | null
  setModelSwitchLabel: (label: string | null) => void
  closeModelMenu: () => void
  closePersonaMenu: () => void
  resolveModelReasoning: (model: string) => ModelReasoning
}

export function useSessionSettingsCommits({
  session,
  onSessionUpdate,
  showError,
  tRuntime,
  tStatus,
  chipsDisabled,
  modelSwitchLabel,
  setModelSwitchLabel,
  closeModelMenu,
  closePersonaMenu,
  resolveModelReasoning,
}: SessionSettingsCommitDeps) {
  const commitPermissionMode = (preset: PermissionPresetId) => {
    // Compare by projection: opening a legacy session on acceptEdits and
    // picking Auto is a no-op, not a pointless write.
    if (preset === presetForMode(session.permissionMode)) return
    const mode = canonicalModeForPreset(preset)
    commitWithRollback(
      session,
      `/sessions/${session.id}/permission-mode`,
      { mode },
      { permissionMode: session.permissionMode },
      tRuntime('chatPanel.permissionModeFailed'),
      onSessionUpdate,
      showError,
    )
  }

  const commitFastMode = useCallback(() => {
    const next = !(session.fastMode ?? false)
    commitWithRollback(
      session,
      `/sessions/${session.id}/fast-mode`,
      { enabled: next },
      { fastMode: session.fastMode },
      tRuntime('chatPanel.fastModeFailed'),
      onSessionUpdate,
      showError,
    )
  }, [session, onSessionUpdate, showError, tRuntime])

  /** Commit an explicit (or cleared) reasoning level through /effort-level.
   *  The model seat routes a same-model pick here; a different model commits
   *  the pair atomically via commitModelEffort instead. */
  const commitEffortLevel = (level: EffortLevel | undefined) => {
    // Guard against a no-op commit when the explicit level is unchanged
    // (undefined = Default / no explicit level).
    if (level === session.effortLevel) return
    // Optimistically update the session so the model badge's effort readout
    // follows instantly. commitWithRollback reconciles to the server's
    // response and rolls back to `before` if the POST fails.
    const optimistic: SessionInfo = { ...session }
    if (level === undefined) delete optimistic.effortLevel
    else optimistic.effortLevel = level
    onSessionUpdate(optimistic)
    commitWithRollback(
      session,
      `/sessions/${session.id}/effort-level`,
      { level: level ?? null },
      { effortLevel: session.effortLevel },
      tRuntime('chatPanel.effortFailed'),
      onSessionUpdate,
      showError,
    )
  }

  /** The model seat's commit: one pick carries the model AND the reasoning
   *  level it should run with (undefined = no explicit level — the model's
   *  default applies). Same model → only the effort changes (the existing
   *  endpoint); a different model → a single /model POST with the effort so
   *  the pair lands atomically (the server validates the level against the
   *  target model before switching). */
  const commitModelEffort = (nextModel: string, effort: EffortLevel | undefined) => {
    closeModelMenu()
    if (chipsDisabled || modelSwitchLabel !== null) return
    const value = nextModel.trim()
    if (value === (session.model ?? '')) {
      commitEffortLevel(effort)
      return
    }
    setModelSwitchLabel(shortenModel(value, tStatus))
    const optimistic: SessionInfo = { ...session, model: value }
    if (effort === undefined) delete optimistic.effortLevel
    else optimistic.effortLevel = effort
    // Project the target model's reasoning metadata so the badge does not show
    // the previous model's level during the switch (the server response
    // replaces it with the authoritative projection).
    const target = resolveModelReasoning(value)
    optimistic.effortOptions = target.efforts.map(({ id, name }) => ({ id, name }))
    optimistic.effortDefault = target.defaultEffort
    onSessionUpdate(optimistic)
    void commitWithRollback(
      session,
      `/sessions/${session.id}/model`,
      { model: value, effort: effort ?? null },
      { model: session.model, effortLevel: session.effortLevel },
      tRuntime('chatPanel.modelFailed'),
      onSessionUpdate,
      showError,
    ).finally(() => setModelSwitchLabel(null))
  }

  /** Switch the MAIN-THREAD agent (persona) — its system prompt, model and
   *  tool restrictions. `null` clears it back to a plain session.
   *
   *  Not the same thing as "Run as agent" (RunAsAgentControl), which asks the
   *  model to DELEGATE a task to a subagent. This changes who the main
   *  conversation itself is. */
  const commitAgent = (name: string | null) => {
    closePersonaMenu()
    if ((name ?? '') === (session.agent ?? '')) return
    commitWithRollback(
      session,
      `/sessions/${session.id}/agent`,
      { agent: name },
      { agent: session.agent },
      tRuntime('chatPanel.agentFailed'),
      onSessionUpdate,
      showError,
    )
  }

  const commitThinking = (setting: ThinkingSetting, opts?: { clearDisplay?: boolean }) => {
    const prev = session.thinking
    if (sameThinkingSetting(prev, setting)) return
    onSessionUpdate({ ...session, thinking: setting })
    commitWithRollback(
      session,
      `/sessions/${session.id}/thinking`,
      { thinking: setting, clearDisplay: opts?.clearDisplay === true },
      { thinking: session.thinking },
      tRuntime('chatPanel.thinkingFailed'),
      onSessionUpdate,
      showError,
    )
  }

  return {
    commitPermissionMode,
    commitFastMode,
    commitEffortLevel,
    commitModelEffort,
    commitAgent,
    commitThinking,
  }
}
