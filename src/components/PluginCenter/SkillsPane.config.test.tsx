import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SkillsPane } from './SkillsPane'
import { api } from '../../hooks/useApi'
import type { SkillRecord } from '../../../shared/skills'

vi.mock('../../hooks/useApi', () => ({ api: { get: vi.fn(), put: vi.fn(), post: vi.fn() } }))

const skill = (name: string): SkillRecord => ({
  scope: 'project',
  name,
  description: `${name} skill`,
  path: `/work/proj/.agents/skills/${name}/SKILL.md`,
  relativePath: `.agents/skills/${name}/SKILL.md`,
  readOnly: false,
  valid: true,
  errors: [],
})

describe('SkillsPane global skill policy saves', () => {
  let config: {
    skillLoadMode: 'default' | 'all' | 'allowlist'
    enabledSkills: string[]
    defaults: { cwd: string }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    config = {
      skillLoadMode: 'default',
      enabledSkills: [],
      defaults: { cwd: '/work/proj' },
    }
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      if (url === '/config/full') return config
      if (url === '/skills' || url.startsWith('/skills?')) return { skills: [skill('alpha'), skill('beta')] }
      if (url.startsWith('/skills/search')) return { skills: [] }
      return {}
    })
    ;(api.put as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url !== '/config') return {}
      if (typeof body.skillLoadMode === 'string') {
        config = { ...config, skillLoadMode: body.skillLoadMode as typeof config.skillLoadMode }
      }
      if ('enabledSkills' in body) {
        config = { ...config, enabledSkills: Array.isArray(body.enabledSkills) ? body.enabledSkills as string[] : [] }
      }
      return { ok: true }
    })
  })

  it('saves skillLoadMode immediately and refetches config', async () => {
    const onConfigChanged = vi.fn()
    render(<SkillsPane onConfigChanged={onConfigChanged} />)
    await waitFor(() => expect(screen.getByLabelText('Search skills')).toBeTruthy())

    fireEvent.click(screen.getByRole('radio', { name: /Enable all discovered skills/ }))

    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/config', { skillLoadMode: 'all' }))
    await waitFor(() => expect(
      (screen.getByRole('radio', { name: /Enable all discovered skills/ }) as HTMLInputElement).checked,
    ).toBe(true))
    expect(onConfigChanged).toHaveBeenCalledTimes(1)
  })

  it('saves allowlist toggles and clears the key when empty', async () => {
    config = { ...config, skillLoadMode: 'allowlist', enabledSkills: [] }
    render(<SkillsPane />)
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'alpha' })).toBeTruthy())

    const alpha = screen.getByRole('checkbox', { name: 'alpha' }) as HTMLInputElement
    fireEvent.click(alpha)
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/config', { enabledSkills: ['alpha'] }))
    await waitFor(() => expect(alpha.checked).toBe(true))

    fireEvent.click(alpha)
    await waitFor(() => expect(api.put).toHaveBeenLastCalledWith('/config', { enabledSkills: null }))
    await waitFor(() => expect(alpha.checked).toBe(false))
  })
})
