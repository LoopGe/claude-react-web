import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '../types'
import type { ContextUsage } from '../types/context-usage'
import type { SettingsTab } from './settings/settings-tab'
import { useT } from '../i18n/useT'

vi.mock('../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}))

import { api } from '../hooks/useApi'
import { useSettingsUsage } from './useSettingsUsage'

const session = { id: 's1', running: true, terminated: false } as SessionInfo

const detailed: ContextUsage = {
  totalTokens: 100,
  maxTokens: 1000,
  percentage: 10,
  skills: { tokenCount: 40, includedSkills: 1, totalSkills: 2, skillFrontmatter: [] },
} as ContextUsage
const live: ContextUsage = {
  totalTokens: 120,
  maxTokens: 1000,
  percentage: 12,
} as ContextUsage

function setup(initialTab: SettingsTab, contextUsage: ContextUsage | null = live) {
  const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() }
  const onSkillsReloaded = vi.fn()
  const view = renderHook(
    ({ tab }: { tab: SettingsTab }) => {
      const tRuntime = useT('runtime')
      return useSettingsUsage({
        session,
        tab,
        contextUsage,
        onSkillsReloaded,
        toast: toast as never,
        tRuntime,
      })
    },
    { initialProps: { tab: initialTab } },
  )
  return { ...view, toast, onSkillsReloaded }
}

describe('useSettingsUsage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url.endsWith('/context-usage')) return Promise.resolve({ usage: detailed })
      if (url.endsWith('/usage')) return Promise.resolve({ usage: {} })
      return Promise.resolve({})
    })
  })

  it('lazy-loads detailed usage on the Skills tab, merges live fields last, and loads only once', async () => {
    const { result, rerender } = setup('general')
    expect(api.get).not.toHaveBeenCalledWith(
      '/sessions/s1/context-usage',
      expect.anything(),
    )

    rerender({ tab: 'skills' })
    await waitFor(() =>
      expect(result.current.detailedUsage).toEqual(detailed),
    )
    expect(result.current.loadingUsage).toBe(false)
    expect(result.current.usage).toMatchObject({ totalTokens: 120, skills: detailed.skills })

    rerender({ tab: 'general' })
    rerender({ tab: 'skills' })
    await new Promise((res) => setTimeout(res, 10))
    const contextCalls = vi.mocked(api.get).mock.calls
      .filter(([url]) => url === '/sessions/s1/context-usage')
    expect(contextCalls).toHaveLength(1)
  })

  it('allows a retry after a failed detailed read', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('timeout'))
    const { result } = setup('skills')
    await waitFor(() => expect(result.current.usageError).toBe(true))
    expect(result.current.loadingUsage).toBe(false)

    vi.mocked(api.get).mockResolvedValueOnce({ usage: detailed })
    act(() => result.current.loadDetailedUsage())
    await waitFor(() => expect(result.current.usageError).toBe(false))
    expect(result.current.detailedUsage).toEqual(detailed)
  })

  it('reloads skills and re-fetches the detailed breakdown after re-arming the guard', async () => {
    const { result, onSkillsReloaded } = setup('skills')
    await waitFor(() => expect(result.current.detailedUsage).toEqual(detailed))

    vi.mocked(api.post).mockResolvedValue({ ok: true })
    await act(async () => {
      await result.current.reloadSkills()
    })

    expect(api.post).toHaveBeenCalledWith('/sessions/s1/skills/reload')
    expect(onSkillsReloaded).toHaveBeenCalledTimes(1)
    expect(
      vi.mocked(api.get).mock.calls.filter(([url]) => url === '/sessions/s1/context-usage'),
    ).toHaveLength(2)
    expect(result.current.reloadingSkills).toBe(false)
  })
})
