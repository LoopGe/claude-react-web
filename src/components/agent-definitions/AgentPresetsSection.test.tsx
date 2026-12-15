import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import {
  AgentPresetsSection,
  type AgentPresetsSectionProps,
} from './AgentPresetsSection'
import type { PresetSummary } from '../../../shared/agent-preset'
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