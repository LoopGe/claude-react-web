import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import {
  AgentPresetsSection,
  type AgentPresetsSectionProps,
} from './AgentPresetsSection'
import { parseAgentPresetYaml, type PresetSummary } from '../../../shared/agent-preset'
import { api } from '../../hooks/useApi'

vi.mock('../../hooks/useApi', () => ({ api: { get: vi.fn(), put: vi.fn(), post: vi.fn() } }))

const mockGet = api.get as unknown as ReturnType<typeof vi.fn>
const mockPut = api.put as unknown as ReturnType<typeof vi.fn>
const mockPost = api.post as unknown as ReturnType<typeof vi.fn>

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function makePreset(over: Partial<PresetSummary> = {}): PresetSummary {
  return {
    name: 'reviewer',
    description: 'Reviews code',
    enabled: true,
    source: 'custom',
    diagnostics: [],
    ...over,
  }
}

function renderSection(over: Partial<AgentPresetsSectionProps> = {}) {
  const props: AgentPresetsSectionProps = {
    presets: [makePreset()],
    error: null,
    remove: vi.fn(),
    refresh: vi.fn(),
    createMinimal: vi.fn().mockResolvedValue(makePreset()),
    createFromYaml: vi.fn().mockResolvedValue(makePreset()),
    ...over,
  }
  render(<AgentPresetsSection {...props} />)
  return props
}

function cardOf(name: string): HTMLElement {
  return screen.getByText(name).closest('.settings-card') as HTMLElement
}

describe('AgentPresetsSection', () => {
  it('renders preset names, descriptions, and source badges', () => {
    renderSection({
      presets: [
        makePreset({ name: 'general', description: 'General agent', source: 'builtin' }),
        makePreset({ name: 'writer', description: 'Writes prose' }),
      ],
    })
    expect(screen.getByText('general')).toBeTruthy()
    expect(screen.getByText('writer')).toBeTruthy()
    expect(screen.getByText('General agent')).toBeTruthy()
    expect(screen.getByText('Writes prose')).toBeTruthy()
    expect(screen.getByText('Built-in')).toBeTruthy()
    expect(screen.getByText('Custom')).toBeTruthy()
  })

  it('keeps built-in presets read-only', () => {
    renderSection({ presets: [makePreset({ name: 'general', source: 'builtin' })] })
    const card = cardOf('general')
    expect(within(card).queryByRole('button', { name: /edit/i })).toBeNull()
    expect(within(card).queryByRole('button', { name: /delete/i })).toBeNull()
    expect(within(card).getByRole('button', { name: 'View' })).toBeTruthy()
    expect(within(card).queryByRole('checkbox')).toBeNull()
  })

  it('shows diagnostics for a broken preset', () => {
    renderSection({
      presets: [
        makePreset({
          diagnostics: [
            { path: 'prompt', message: 'must be a non-empty string', severity: 'error' },
          ],
        }),
      ],
    })
    expect(screen.getByText('Needs attention')).toBeTruthy()
    expect(screen.getByText(/prompt: must be a non-empty string/)).toBeTruthy()
  })

  it('does not flag warning-only diagnostics as needing attention', () => {
    renderSection({
      presets: [
        makePreset({
          diagnostics: [
            { path: 'name', message: 'shadowed by a custom preset', severity: 'warning' },
          ],
        }),
      ],
    })
    expect(screen.queryByText('Needs attention')).toBeNull()
    expect(document.querySelector('.settings-card-error')).toBeNull()
    expect(screen.getByText('Warnings')).toBeTruthy()
    expect(screen.getByText(/shadowed by a custom preset/)).toBeTruthy()
  })

  it('shows the list error', () => {
    renderSection({ presets: [], error: 'network down' })
    expect(screen.getByText(/Failed to load presets: network down/)).toBeTruthy()
  })

  it('removes a custom preset and has no enable switch', () => {
    const remove = vi.fn()
    renderSection({ remove })
    const card = cardOf('reviewer')
    expect(within(card).queryByRole('checkbox')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }))
    expect(remove).toHaveBeenCalledWith('reviewer')
  })

  it('opens the minimal create form, creates, and opens the Basics editor', async () => {
    const createMinimal = vi.fn().mockResolvedValue(makePreset({ name: 'writer' }))
    const writer = makePreset({ name: 'writer' })
    mockGet.mockResolvedValue({
      preset: writer,
      yaml: 'version: 1\nname: writer\nenabled: true\ndescription: Writes prose\nprompt: You write.\n',
      diagnostics: [],
    })
    renderSection({ createMinimal })
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'writer' } })
    fireEvent.change(screen.getByLabelText('Description'), {
      target: { value: 'Writes prose' },
    })
    fireEvent.change(screen.getByLabelText(/prompt/i), {
      target: { value: 'You write.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }))
    await waitFor(() =>
      expect(createMinimal).toHaveBeenCalledWith({
        name: 'writer',
        description: 'Writes prose',
        prompt: 'You write.',
      }),
    )
    expect(await screen.findByText('Edit writer')).toBeTruthy()
    expect(await screen.findByLabelText('Description')).toBeTruthy()
  })

  it('creates a standalone copy from an existing preset', async () => {
    const base = makePreset({ name: 'reviewer', description: 'Reviews code' })
    const baseYaml = [
      'version: 1',
      'name: reviewer',
      'enabled: true',
      'description: Reviews code',
      'prompt: You review.',
      'tools: [Read]',
      'composition:',
      '  toolServers:',
      '    git-tools: true',
      '',
    ].join('\n')
    const createFromYaml = vi.fn().mockResolvedValue(makePreset({ name: 'my-reviewer' }))
    const createMinimal = vi.fn()
    mockGet.mockResolvedValue({ preset: base, yaml: baseYaml, diagnostics: [] })
    renderSection({ presets: [base], createFromYaml, createMinimal })
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }))
    fireEvent.change(screen.getByLabelText('Start from'), { target: { value: 'reviewer' } })
    await waitFor(() =>
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('reviewer-copy'),
    )
    expect((screen.getByLabelText('Description') as HTMLInputElement).value).toBe('Reviews code')
    expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('You review.')
    expect(mockGet).toHaveBeenCalledWith('/presets/reviewer')

    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }))
    expect(
      await screen.findByText(
        'Name, description, and prompt are required when starting from an existing agent',
      ),
    ).toBeTruthy()
    expect(createFromYaml).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'You review.' } })

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'my-reviewer' } })
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'My reviewer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }))
    await waitFor(() => expect(createFromYaml).toHaveBeenCalledTimes(1))
    const copyDoc = parseAgentPresetYaml(createFromYaml.mock.calls[0][0] as string).doc
    expect(copyDoc).toMatchObject({
      name: 'my-reviewer',
      description: 'My reviewer',
      prompt: 'You review.',
      tools: ['Read'],
      composition: { toolServers: { 'git-tools': true } },
    })
    expect(createMinimal).not.toHaveBeenCalled()
    expect(await screen.findByText('Edit my-reviewer')).toBeTruthy()
  })

  it('reports a broken starting preset and returns to blank', async () => {
    const broken = makePreset({
      name: 'broken',
      diagnostics: [
        { path: 'composition.mcpServers', message: 'unknown MCP server "nope"', severity: 'error' },
      ],
    })
    mockGet.mockResolvedValue({
      preset: broken,
      yaml: 'version: 1\nname: broken\nenabled: true\ndescription: Broken\nprompt: P\n',
      diagnostics: [
        { path: 'composition.mcpServers', message: 'unknown MCP server "nope"', severity: 'error' },
      ],
    })
    renderSection({ presets: [broken] })
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }))
    const select = screen.getByLabelText('Start from') as HTMLSelectElement
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['', 'broken'])
    fireEvent.change(select, { target: { value: 'broken' } })
    expect(await screen.findByText(/unknown MCP server "nope"/)).toBeTruthy()
    await waitFor(() => expect(select.value).toBe(''))
  })

  it('loads a custom preset YAML, saves it, and refreshes', async () => {
    const refresh = vi.fn()
    const preset = makePreset({ name: 'reviewer' })
    const initialYaml =
      'version: 1\nname: reviewer\nenabled: true\ndescription: Reviews code\nprompt: Old\n'
    mockGet.mockResolvedValue({ preset, yaml: initialYaml, diagnostics: [] })
    mockPut.mockResolvedValue({ preset })
    renderSection({ presets: [preset], refresh })

    fireEvent.click(within(cardOf('reviewer')).getByRole('button', { name: 'Edit' }))
    fireEvent.click(await screen.findByRole('tab', { name: 'YAML' }))
    const editor = (await screen.findByLabelText('YAML editor')) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toContain('name: reviewer'))
    expect(mockGet).toHaveBeenCalledWith('/presets/reviewer')

    const next = 'version: 1\nname: reviewer\nenabled: true\ndescription: Reviews code\nprompt: New\n'
    fireEvent.change(editor, { target: { value: next } })
    mockPost.mockResolvedValue({ diagnostics: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }))
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/presets/validate', { yaml: next }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockPut).toHaveBeenCalledWith('/presets/reviewer', { yaml: next }))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByLabelText('YAML editor')).toBeNull())
  })
})