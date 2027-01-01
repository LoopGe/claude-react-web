// Session-scoped mutations and editable drafts for SettingsPanel: title and
// task-budget input sync/commit (including Escape-cancel), plus the shared
// busy/toast wrapper for model, permission-mode and skill-override writes.

import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { api } from '../hooks/useApi'
import type { TFunction } from '../i18n/useT'
import type { PermissionMode, SessionInfo, SessionSkillOverride } from '../types'
import type { useToast } from '../hooks/useToast'
import { parseTaskBudgetInput } from '../../shared/session-info'

export interface UseSettingsSessionActionsOptions {
  session: SessionInfo
  onSessionUpdate: (session: SessionInfo) => void
  setBusy: Dispatch<SetStateAction<boolean>>
  toast: ReturnType<typeof useToast>
  tRuntime: TFunction<'runtime'>
}

export interface UseSettingsSessionActionsResult {
  runAndRefresh: (fn: () => Promise<{ session: SessionInfo }>) => Promise<void>
  titleDraft: string
  setTitleDraft: Dispatch<SetStateAction<string>>
  titleInputRef: RefObject<HTMLInputElement | null>
  skipCommitRef: RefObject<boolean>
  commitTitle: () => Promise<void>
  changeModel: (model: string) => Promise<void>
  changePermissionMode: (mode: PermissionMode) => Promise<void>
  setSkillOverride: (override: SessionSkillOverride) => Promise<void>
  taskBudgetDraft: string
  setTaskBudgetDraft: Dispatch<SetStateAction<string>>
  taskBudgetInputRef: RefObject<HTMLInputElement | null>
  commitTaskBudget: () => Promise<void>
}

export function useSettingsSessionActions({
  session,
  onSessionUpdate,
  setBusy,
  toast,
  tRuntime,
}: UseSettingsSessionActionsOptions): UseSettingsSessionActionsResult {
  const runAndRefresh = async (fn: () => Promise<{ session: SessionInfo }>) => {
    setBusy(true)
    try {
      const r = await fn()
      onSessionUpdate(r.session)
      toast.success(tRuntime('settings.applied'))
    } catch (e) {
      toast.error(tRuntime('settings.applyFailed', { message: (e as Error).message }))
    } finally {
      setBusy(false)
    }
  }

  // Editable session title. Seeded from `session.title`; re-synced from the
  // server-propagated value when the input isn't focused (e.g. the title was
  // changed from the sidebar's inline rename while this panel was open).
  // Commits on Enter / blur; Escape cancels and stops propagation so the
  // first Esc cancels the edit instead of closing the panel.
  const [titleDraft, setTitleDraft] = useState(session.title ?? '')
  const titleInputRef = useRef<HTMLInputElement>(null)
  // Set by the Escape handler to tell the synchronous blur→commitTitle path
  // to skip committing. blur() fires onBlur synchronously inside the same
  // keydown call, before the queued setTitleDraft(state reset) is applied —
  // so commitTitle would otherwise read the stale (edited) draft and treat
  // Escape as a submit. The ref is the one safe channel across that gap.
  const skipCommitRef = useRef(false)
  useEffect(() => {
    if (titleInputRef.current && document.activeElement === titleInputRef.current) return
    setTitleDraft(session.title ?? '')
  }, [session.title])

  const commitTitle = async () => {
    if (skipCommitRef.current) {
      skipCommitRef.current = false
      setTitleDraft(session.title ?? '')
      return
    }
    const title = titleDraft.trim()
    if (title === (session.title ?? '').trim()) {
      setTitleDraft(session.title ?? '')
      return
    }
    try {
      const r = await api.patch<{ session: SessionInfo }>(`/sessions/${session.id}`, { title })
      onSessionUpdate(r.session)
    } catch (e) {
      toast.error(tRuntime('settings.renameSessionFailed', { message: (e as Error).message }))
      setTitleDraft(session.title ?? '')
    }
  }

  const changeModel = (model: string) =>
    runAndRefresh(() => api.post<{ session: SessionInfo }>(`/sessions/${session.id}/model`, { model: model || undefined }))

  const changePermissionMode = (mode: PermissionMode) =>
    runAndRefresh(() => api.post<{ session: SessionInfo }>(`/sessions/${session.id}/permission-mode`, { mode }))

  const setSkillOverride = (override: SessionSkillOverride) =>
    runAndRefresh(() => api.post<{ session: SessionInfo }>(`/sessions/${session.id}/skill-override`, { override }))

  // ── Task budget (SDK Options.taskBudget — spawn-time only) ─────────
  // Persisted per-session intent. The SDK has no live setter (no Settings
  // key, no control method), so unlike the controls above this never
  // touches the running subprocess — it rides the next spawn (auto-recovery
  // resume / fork / clear). Empty draft = clear. Same draft pattern as the
  // memory directory input below: seeded from the server value, re-synced
  // while unfocused, commits on Enter / blur.
  const [taskBudgetDraft, setTaskBudgetDraft] = useState(session.taskBudget ? String(session.taskBudget.total) : '')
  const taskBudgetInputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (taskBudgetInputRef.current && document.activeElement === taskBudgetInputRef.current) return
    setTaskBudgetDraft(session.taskBudget ? String(session.taskBudget.total) : '')
  }, [session.taskBudget])

  const commitTaskBudget = async () => {
    // '' = deliberate clear; garbage = toast and keep the persisted value —
    // never silently destroy a budget because of a typo (parseTaskBudgetInput's
    // three-way contract).
    const parsed = parseTaskBudgetInput(taskBudgetDraft)
    if (parsed === null) {
      toast.error(tRuntime('settings.taskBudgetInvalid'))
      return
    }
    if ((parsed?.total ?? 0) === (session.taskBudget?.total ?? 0)) return
    await runAndRefresh(() =>
      api.post<{ session: SessionInfo }>(`/sessions/${session.id}/task-budget`, { taskBudget: parsed }),
    )
  }

  return {
    runAndRefresh,
    titleDraft,
    setTitleDraft,
    titleInputRef,
    skipCommitRef,
    commitTitle,
    changeModel,
    changePermissionMode,
    setSkillOverride,
    taskBudgetDraft,
    setTaskBudgetDraft,
    taskBudgetInputRef,
    commitTaskBudget,
  }
}
