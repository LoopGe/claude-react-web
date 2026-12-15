import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { AgentPresetEditor, type AgentPresetEditorProps } from './AgentPresetEditor'
import type { AgentPresetDiagnostic } from '../../../shared/agent-preset'
import { api } from '../../hooks/useApi'
import { LocaleContext } from '../../i18n/useT'

vi.mock('../../hooks/useApi', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn() },
}))

const mockGet = api.get as unknown as ReturnType<typeof vi.fn>
const mockPost = api.post as unknown as ReturnType<typeof vi.fn>
const mockPut = api.put as unknown as ReturnType<typeof vi.fn>

const DETAIL = {
  preset: {
    name: 'reviewer',
    description: 'Reviews code',
    enabled: true,
    source: 'custom' as const,
    diagnostics: [] as AgentPresetDiagnostic[],
  },
  yaml: 'name: reviewer\nprompt: Old prompt\n',
  diagnostics: [] as AgentPresetDiagnostic[],
}

function mockGets(
  overrides: { detail?: unknown; resolved?: unknown } = {},
): void {
  mockGet.mockImplementation((path: string) => {
    if (path === '/presets/reviewer/resolved') {
      if (overrides.resolved !== undefined) return Promise.resolve(overrides.resolved)
      return Promise.reject(new Error(`unexpected GET ${path}`))
    }
    return Promise.resolve(overrides.detail ?? DETAIL)
  })
}

function renderEditor(over: Partial<AgentPresetEditorProps> = {}) {
  const onSaved = vi.fn()
  const onCancel = vi.fn()
  render(
    <AgentPresetEditor name="reviewer" onSaved={onSaved} onCancel={onCancel} {...over} />,
  )
  return { onSaved, onCancel }
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('AgentPresetEditor', () => {
  it('loads the preset YAML into the textarea', async () => {
    mockGets()
    renderEditor()

    const textarea = (await screen.findByLabelText('YAML editor')) as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe(DETAIL.yaml))
    expect(mockGet).toHaveBeenCalledWith('/presets/reviewer')
  })

  it('shows validation diagnostics with line/column and blocks saving on errors', async () => {
    mockGets()
    mockPost.mockResolvedValue({
      diagnostics: [
        {
          path: 'prompt',
          message: 'must be a non-empty string',
          severity: 'error',
          line: 2,
          column: 3,
        },
      ],
    })
    renderEditor()
    await screen.findByLabelText('YAML editor')

    fireEvent.click(screen.getByRole('button', { name: 'Validate' }))
    const diagnostic = await screen.findByText(/prompt: must be a non-empty string/)
    expect(diagnostic.textContent).toContain('Line 2, column 3')
    expect(mockPost).toHaveBeenCalledWith('/presets/validate', { yaml: DETAIL.yaml })

    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(mockPut).not.toHaveBeenCalled()
  })

  it('keeps save disabled after a failed validation until the corrected draft is validated', async () => {
    mockGets()
    let validateCalls = 0
    mockPost.mockImplementation(() => {
      validateCalls += 1
      return Promise.resolve(
        validateCalls === 1
          ? {
              diagnostics: [
                { path: 'prompt', message: 'must not be empty', severity: 'error' },
              ],
            }
          : { diagnostics: [] },
      )
    })
    mockPut.mockResolvedValue({ preset: DETAIL.preset })
    const { onSaved } = renderEditor()
    const textarea = (await screen.findByLabelText('YAML editor')) as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe(DETAIL.yaml))

    const broken = 'name: reviewer\nprompt:\n'
    fireEvent.change(textarea, { target: { value: broken } })
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }))
    await screen.findByText(/prompt: must not be empty/)

    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    const fixed = 'name: reviewer\nprompt: Fixed prompt\n'
    fireEvent.change(textarea, { target: { value: fixed } })
    expect(screen.queryByText(/prompt: must not be empty/)).toBeNull()
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(mockPut).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Validate' }))
    await waitFor(() => expect(save.disabled).toBe(false))
    fireEvent.click(save)

    await waitFor(() => expect(mockPut).toHaveBeenCalledWith('/presets/reviewer', { yaml: fixed }))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(mockPost).toHaveBeenLastCalledWith('/presets/validate', { yaml: fixed })
  })

  it('disables saving when the preset detail fails to load', async () => {
    mockGet.mockRejectedValue(new Error('detail unavailable'))
    renderEditor()

    expect(await screen.findByText(/Failed to load preset/)).toBeTruthy()
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(mockPut).not.toHaveBeenCalled()
  })

  it('does not refetch or overwrite the draft when the locale changes', async () => {
    mockGets()
    const renderWithLocale = (locale: 'en' | 'zh', onSaved: () => void) => (
      <LocaleContext.Provider value={locale}>
        <AgentPresetEditor name="reviewer" onSaved={onSaved} onCancel={vi.fn()} />
      </LocaleContext.Provider>
    )
    const onSaved = vi.fn()
    const { rerender } = render(renderWithLocale('en', onSaved))
    const textarea = (await screen.findByLabelText('YAML editor')) as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe(DETAIL.yaml))
    expect(mockGet).toHaveBeenCalledTimes(1)

    const draft = 'name: reviewer\nprompt: Draft under edit\n'
    fireEvent.change(textarea, { target: { value: draft } })

    rerender(renderWithLocale('zh', onSaved))
    await act(async () => {})

    expect(textarea.value).toBe(draft)
    expect(mockGet).toHaveBeenCalledTimes(1)
  })

  it('previews the resolved composition', async () => {
    mockGets({
      resolved: {
        preset: {
          name: 'reviewer',
          definition: {
            name: 'reviewer',
            enabled: true,
            createdAt: 0,
            updatedAt: 0,
            description: 'Reviews code',
            prompt: 'You review.',
            tools: ['Read'],
            skills: ['pdf'],
            mcpServers: ['docs'],
            model: 'claude-sonnet-4',
            effort: 'high',
            permissionMode: 'acceptEdits',
          },
          session: {
            firstPartyTools: { web_fetch: true, shell: false },
            enabledPlugins: ['my-plugin'],
            enabledMcpServers: ['github'],
          },
          diagnostics: [
            { path: 'name', message: 'shadows built-in "reviewer"', severity: 'warning' },
          ],
        },
      },
    })
    renderEditor()
    await screen.findByLabelText('YAML editor')

    fireEvent.click(screen.getByRole('tab', { name: 'Resolved preview' }))

    expect(await screen.findByText('web_fetch')).toBeTruthy()
    expect(screen.getByText('You review.')).toBeTruthy()
    expect(screen.getByText('my-plugin')).toBeTruthy()
    expect(screen.getByText('github')).toBeTruthy()
    expect(screen.getByText('Read')).toBeTruthy()
    expect(screen.getByText('pdf')).toBeTruthy()
    expect(screen.getByText('docs')).toBeTruthy()
    expect(screen.getByText('claude-sonnet-4')).toBeTruthy()
    expect(screen.getByText('high')).toBeTruthy()
    expect(screen.getByText('acceptEdits')).toBeTruthy()
    expect(screen.getByText(/shadows built-in/)).toBeTruthy()
    expect(mockGet).toHaveBeenCalledWith('/presets/reviewer/resolved')
  })

  it('renders diagnostics from a failed resolved response', async () => {
    const failure = Object.assign(new Error('preset "reviewer" is invalid'), {
      status: 400,
      body: {
        error: 'preset "reviewer" is invalid',
        diagnostics: [
          {
            path: 'composition.toolServers.missing',
            message: 'unknown tool server "missing"',
            severity: 'error',
          },
        ],
      },
    })
    mockGet.mockImplementation((path: string) =>
      path === '/presets/reviewer/resolved'
        ? Promise.reject(failure)
        : Promise.resolve(DETAIL),
    )
    renderEditor()
    await screen.findByLabelText('YAML editor')

    fireEvent.click(screen.getByRole('tab', { name: 'Resolved preview' }))

    expect(await screen.findByText(/Failed to resolve preset/)).toBeTruthy()
    expect(screen.getByText(/unknown tool server/)).toBeTruthy()
  })

  it('keeps built-in presets read-only with no save or validate', async () => {
    mockGets({
      detail: {
        ...DETAIL,
        preset: { ...DETAIL.preset, source: 'builtin' },
      },
    })
    renderEditor({ builtin: true })

    const textarea = (await screen.findByLabelText('YAML editor')) as HTMLTextAreaElement
    expect(textarea.readOnly).toBe(true)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Validate' })).toBeNull()
    expect(mockPut).not.toHaveBeenCalled()
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('does not use the red error state for warning-only diagnostics', async () => {
    mockGets()
    mockPost.mockResolvedValue({
      diagnostics: [
        { path: 'name', message: 'shadows built-in "reviewer"', severity: 'warning' },
      ],
    })
    renderEditor()
    await screen.findByLabelText('YAML editor')

    fireEvent.click(screen.getByRole('button', { name: 'Validate' }))
    await screen.findByText(/shadows built-in "reviewer"/)

    expect(document.querySelector('.settings-card-error')).toBeNull()
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(false)
  })
})