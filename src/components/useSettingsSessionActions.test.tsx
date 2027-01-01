import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '../types'
import { useT } from '../i18n/useT'

vi.mock('../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import { api } from '../hooks/useApi'
import { useSettingsSessionActions } from './useSettingsSessionActions'

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1',
    title: 'Old title',
    taskBudget: { total: 100 },
    ...overrides,
  } as SessionInfo
}

function setup(s = session()) {
  const onSessionUpdate = vi.fn()
  const setBusy = vi.fn()
  const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() }
  const view = renderHook(() => {
    const tRuntime = useT('runtime')
    return useSettingsSessionActions({
      session: s,
      onSessionUpdate,
      setBusy,
      toast: toast as never,
      tRuntime,
    })
  })
  return { ...view, onSessionUpdate, setBusy, toast }
}

describe('useSettingsSessionActions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('commits a changed title and lets Escape skip the pending blur commit', async () => {
    const { result, onSessionUpdate } = setup()
    expect(result.current.titleDraft).toBe('Old title')

    act(() => result.current.setTitleDraft('  New title  '))
    const next = session({ title: 'New title' })
    vi.mocked(api.patch).mockResolvedValueOnce({ session: next })
    await act(async () => {
      await result.current.commitTitle()
    })
    expect(api.patch).toHaveBeenCalledWith('/sessions/s1', { title: 'New title' })
    expect(onSessionUpdate).toHaveBeenCalledWith(next)

    act(() => result.current.setTitleDraft('Discard me'))
    result.current.skipCommitRef.current = true
    await act(async () => {
      await result.current.commitTitle()
    })
    expect(api.patch).toHaveBeenCalledTimes(1)
    expect(result.current.titleDraft).toBe('Old title')
  })

  it('resets the title draft and reports an error when the rename fails', async () => {
    const { result, toast } = setup()
    act(() => result.current.setTitleDraft('Broken'))
    vi.mocked(api.patch).mockRejectedValueOnce(new Error('nope'))
    await act(async () => {
      await result.current.commitTitle()
    })
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(result.current.titleDraft).toBe('Old title')
  })

  it('validates task-budget input, skips unchanged values, and posts a clear', async () => {
    const { result, setBusy, toast, onSessionUpdate } = setup()

    act(() => result.current.setTaskBudgetDraft('garbage'))
    await act(async () => {
      await result.current.commitTaskBudget()
    })
    expect(api.post).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)

    act(() => result.current.setTaskBudgetDraft('100'))
    await act(async () => {
      await result.current.commitTaskBudget()
    })
    expect(api.post).not.toHaveBeenCalled()

    act(() => result.current.setTaskBudgetDraft(''))
    const next = session({ taskBudget: undefined })
    vi.mocked(api.post).mockResolvedValueOnce({ session: next })
    await act(async () => {
      await result.current.commitTaskBudget()
    })
    expect(api.post).toHaveBeenCalledWith('/sessions/s1/task-budget', { taskBudget: undefined })
    expect(setBusy).toHaveBeenNthCalledWith(1, true)
    expect(setBusy).toHaveBeenLastCalledWith(false)
    expect(onSessionUpdate).toHaveBeenCalledWith(next)
  })

  it('routes model, permission-mode and skill-override mutations through runAndRefresh', async () => {
    const { result, onSessionUpdate } = setup()
    const next = session()
    vi.mocked(api.post).mockResolvedValue({ session: next })

    await act(async () => {
      await result.current.changeModel('')
      await result.current.changePermissionMode('acceptEdits')
      await result.current.setSkillOverride({ kind: 'disabled' })
    })

    expect(api.post).toHaveBeenNthCalledWith(1, '/sessions/s1/model', { model: undefined })
    expect(api.post).toHaveBeenNthCalledWith(2, '/sessions/s1/permission-mode', { mode: 'acceptEdits' })
    expect(api.post).toHaveBeenNthCalledWith(3, '/sessions/s1/skill-override', { override: { kind: 'disabled' } })
    expect(onSessionUpdate).toHaveBeenCalledTimes(3)
  })
})
