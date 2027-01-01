import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '../types'
import type { TFunction } from '../i18n/useT'
import type { ModelReasoning } from '../../shared/model-capability'

const postSpy = vi.hoisted(() => vi.fn())
vi.mock('../hooks/useApi', () => ({ api: { post: (...args: unknown[]) => postSpy(...args) } }))

import { useSessionSettingsCommits } from './useSessionSettingsCommits'

const tRuntime = ((key: string) => key) as unknown as TFunction<'runtime'>
const tStatus = ((key: string) => key) as unknown as TFunction<'status'>

function session(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1',
    title: 'Session',
    cwd: '/repo',
    running: true,
    terminated: false,
    working: false,
    messageCount: 0,
    permissionMode: 'default',
    model: 'm1',
    createdAt: 1,
    lastActivityAt: 1,
    ...overrides,
  } as SessionInfo
}

function setup(overrides: Partial<SessionInfo> = {}) {
  const current = session(overrides)
  const onSessionUpdate = vi.fn()
  const showError = vi.fn()
  const setModelSwitchLabel = vi.fn()
  const closeModelMenu = vi.fn()
  const closePersonaMenu = vi.fn()
  const resolveModelReasoning = vi.fn((): ModelReasoning => ({
    efforts: [{ id: 'high', name: 'High', wire: 'high' }],
    defaultEffort: 'high',
  }))
  const hook = renderHook(() =>
    useSessionSettingsCommits({
      session: current,
      onSessionUpdate,
      showError,
      tRuntime,
      tStatus,
      chipsDisabled: false,
      modelSwitchLabel: null,
      setModelSwitchLabel,
      closeModelMenu,
      closePersonaMenu,
      resolveModelReasoning,
    }),
  )
  return {
    ...hook,
    current,
    onSessionUpdate,
    showError,
    setModelSwitchLabel,
    closeModelMenu,
    closePersonaMenu,
    resolveModelReasoning,
  }
}

beforeEach(() => {
  postSpy.mockReset()
  postSpy.mockResolvedValue({ session: session({ permissionMode: 'auto', model: 'm2' }) })
})

describe('useSessionSettingsCommits', () => {
  it('commits a changed permission preset and skips projected no-ops', () => {
    const base = setup({ permissionMode: 'default' })
    base.result.current.commitPermissionMode('auto')
    expect(postSpy).toHaveBeenCalledWith('/sessions/s1/permission-mode', { mode: 'auto' })

    postSpy.mockClear()
    base.result.current.commitPermissionMode('ask')
    expect(postSpy).not.toHaveBeenCalled()
  })

  it('optimistically updates effort level and rolls back on failure', async () => {
    const base = setup({ effortLevel: undefined })
    base.result.current.commitEffortLevel('high')
    expect(base.onSessionUpdate).toHaveBeenCalledWith(expect.objectContaining({ effortLevel: 'high' }))
    expect(postSpy).toHaveBeenCalledWith('/sessions/s1/effort-level', { level: 'high' })

    postSpy.mockRejectedValueOnce(new Error('nope'))
    base.result.current.commitFastMode()
    await waitFor(() => expect(base.showError).toHaveBeenCalledWith('chatPanel.fastModeFailed'))
    expect(base.onSessionUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 's1' }))
  })

  it('commits model + effort atomically and projects target reasoning metadata', async () => {
    const base = setup({ model: 'm1' })
    base.result.current.commitModelEffort('m2', 'high')
    expect(base.closeModelMenu).toHaveBeenCalled()
    expect(base.resolveModelReasoning).toHaveBeenCalledWith('m2')
    expect(base.setModelSwitchLabel).toHaveBeenCalledWith('m2')
    expect(base.onSessionUpdate).toHaveBeenCalledWith(expect.objectContaining({
      model: 'm2',
      effortLevel: 'high',
      effortOptions: [{ id: 'high', name: 'High' }],
      effortDefault: 'high',
    }))
    expect(postSpy).toHaveBeenCalledWith('/sessions/s1/model', { model: 'm2', effort: 'high' })
    await waitFor(() => expect(base.setModelSwitchLabel).toHaveBeenLastCalledWith(null))
  })

  it('skips semantically unchanged thinking commits and sends clearDisplay', () => {
    const base = setup({ thinking: { type: 'enabled', budgetTokens: 4096, display: 'summarized' } })
    base.result.current.commitThinking({ type: 'enabled', budgetTokens: 4096, display: 'summarized' })
    expect(postSpy).not.toHaveBeenCalled()

    base.result.current.commitThinking({ type: 'enabled', budgetTokens: 8192, display: 'summarized' })
    expect(base.onSessionUpdate).toHaveBeenCalledWith(expect.objectContaining({
      thinking: { type: 'enabled', budgetTokens: 8192, display: 'summarized' },
    }))
    expect(postSpy).toHaveBeenCalledWith('/sessions/s1/thinking', {
      thinking: { type: 'enabled', budgetTokens: 8192, display: 'summarized' },
      clearDisplay: false,
    })
  })

  it('commits agent changes and clears the persona menu', () => {
    const base = setup({ agent: 'reviewer' })
    base.result.current.commitAgent('planner')
    expect(base.closePersonaMenu).toHaveBeenCalled()
    expect(postSpy).toHaveBeenCalledWith('/sessions/s1/agent', { agent: 'planner' })
    postSpy.mockClear()
    base.result.current.commitAgent('reviewer')
    expect(postSpy).not.toHaveBeenCalled()
  })
})
