import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ToastProvider } from '../ToastProvider'
import { SkillsPane } from './SkillsPane'
import { api } from '../../hooks/useApi'

vi.mock('../../hooks/useApi', () => ({ api: { get: vi.fn(), put: vi.fn(), post: vi.fn() } }))

describe('SkillsPane preview modal', () => {
  beforeEach(() => {
    vi.mocked(api.put).mockResolvedValue({})
    vi.mocked(api.post).mockReset()
    vi.mocked(api.get).mockClear()
  })

  /** A project skill whose body exercises the markdown pipeline: a heading,
   *  bold text, and a list. */
  const previewSkill = {
    scope: 'project',
    name: 'find-skills',
    description: 'Helps users discover and install agent skills',
    path: '/work/proj/.claude/skills/find-skills/SKILL.md',
    relativePath: '.claude/skills/find-skills/SKILL.md',
    readOnly: false,
    valid: true,
    errors: [],
    content: [
      '---',
      'name: find-skills',
      'description: Helps users discover and install agent skills',
      '---',
      '',
      '# Find Skills',
      '',
      'This skill helps you discover **agent skills** quickly.',
      '',
      '- one',
      '- two',
    ].join('\n'),
  }

  const openPreview = async () => {
    vi.mocked(api.get).mockImplementation((url: string) => {
      if (url === '/config/full') {
        return Promise.resolve({
          skillLoadMode: 'default',
          enabledSkills: [],
          defaults: { cwd: '/work/proj' },
        })
      }
      if (url.startsWith('/skills/search')) return Promise.resolve({ skills: [] })
      if (url.includes('/skills/project/find-skills')) return Promise.resolve({ skill: previewSkill })
      if (url.startsWith('/skills')) return Promise.resolve({ skills: [previewSkill] })
      return Promise.resolve({})
    })
    render(
      <ToastProvider>
        <SkillsPane />
      </ToastProvider>,
    )
    await waitFor(() => expect(screen.getAllByText('find-skills').length).toBeGreaterThan(0))
    fireEvent.click(screen.getAllByText('find-skills')[0]!)
    await waitFor(() => expect(screen.getByText('Frontmatter')).toBeTruthy())
  }

  it('renders the body through the shared markdown pipeline, not raw text', async () => {
    await openPreview()

    // `**agent skills**` must arrive as a <strong>, not literal asterisks.
    const strong = document.querySelector('.settings-skill-preview-content strong')
    expect(strong, 'bold run rendered as <strong>').toBeTruthy()
    expect(strong!.textContent).toBe('agent skills')
    // Headings render as headings — the shared pipeline remaps `#` to <h3>
    // (h1/h2 are reserved for the app shell).
    expect(document.querySelector('.settings-skill-preview-content h3')?.textContent).toBe('Find Skills')
  })

  it('still shows the frontmatter key-value table', async () => {
    await openPreview()

    const rows = document.querySelectorAll('.settings-skill-frontmatter-table tbody tr')
    expect(rows.length).toBe(2)
    expect(rows[0]!.textContent).toContain('find-skills')
  })
})
