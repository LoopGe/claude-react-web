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
  yaml: 'version: 1\nname: reviewer\nenabled: true\ndescription: Reviews code\nprompt: Old prompt\n',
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

function openYamlTab() {
  fireEvent.click(screen.getByRole('tab', { name: 'YAML' }))
}

function openPreviewTab() {
  fireEvent.click(screen.getByRole('tab', { name: 'Resolved preview' }))
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('AgentPresetEditor', () => {
  it('edits tools, skills, MCP servers and permission mode visually and saves YAML', async () => {
    mockGet.mockImplementation((path: string) => {
      if (path === '/tool-servers') {
        return Promise.resolve({
          servers: [
            {
              id: 'git-tools',
              title: 'Git tools',
              defaultEnabled: true,
              tools: [{ name: 'status', description: 'Show working tree status' }],
            },
          ],
        })
      }
      if (path === '/mcp-config') {
        return Promise.resolve({ servers: [{ name: 'github', enabled: true }] })
      }
      if (path === '/skills') {
        return Promise.resolve({ skills: [{ name: 'pdf', description: 'PDF helper', valid: true }] })
      }
      if (path === '/contribution-sources') return Promise.resolve({ sources: [] })
      if (path === '/config') return Promise.resolve({ models: [] })
      return Promise.resolve(DETAIL)
    })
    mockPut.mockResolvedValue({ preset: DETAIL.preset })
    const { onSaved } = renderEditor()
    await screen.findByLabelText('Description')
    // No source plugins registered in this mock -> the field is hidden.
    expect(screen.queryByLabelText('Contribution sources')).toBeNull()

    fireEvent.click(screen.getByLabelText('All tools'))
    fireEvent.click(
      screen.getAllByText('Show working tree status')[0].closest('label')!.querySelector('input')!,
    )
    fireEvent.click(screen.getByLabelText('All skills'))
    fireEvent.click(screen.getByText('PDF helper').closest('label')!.querySelector('input')!)
    fireEvent.click(screen.getByLabelText('All MCP servers'))
    fireEvent.click(screen.getByText('github').closest('label')!.querySelector('input')!)
    fireEvent.change(screen.getByLabelText('Permission mode'), { target: { value: 'auto' } })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockPut).toHaveBeenCalled())
    const yaml = (mockPut.mock.calls[0][1] as { yaml: string }).yaml
    expect(yaml).toContain('mcp__git-tools__status')
    expect(yaml).toContain('pdf')
    expect(yaml).toContain('github')
    expect(yaml).toContain('permissionMode: auto')
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
  })

  it('shows contribution sources only when source plugins are installed', async () => {
    mockGet.mockImplementation((path: string) => {
      if (path === '/contribution-sources') {
        return Promise.resolve({
          sources: [
            {
              sourceId: 's1',
              name: 'superpowers',
              description: 'Superpowers bundle',
              selectionKey: 'superpowers@market',
            },
          ],
        })
      }
      if (path === '/tool-servers' || path === '/mcp-config' || path === '/skills' || path === '/config') {
        return Promise.resolve({ servers: [], skills: [], models: [] })
      }
      return Promise.resolve(DETAIL)
    })
    renderEditor()
    expect(await screen.findByLabelText('Contribution sources')).toBeTruthy()
  })

  it('loads the preset YAML into the textarea', async () => {
    mockGets()
    renderEditor()
    openYamlTab()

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
    openYamlTab()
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
    openYamlTab()
    const textarea = (await screen.findByLabelText('YAML editor')) as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe(DETAIL.yaml))

    const broken = 'version: 1\nname: reviewer\nenabled: true\ndescription: Reviews code\nprompt:\n'
    fireEvent.change(textarea, { target: { value: broken } })
    fireEvent.click(screen.getByRole('button', { name: 'Validate' }))
    await screen.findByText(/prompt: must not be empty/)

    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    const fixed = 'version: 1\nname: reviewer\nenabled: true\ndescription: Reviews code\nprompt: Fixed prompt\n'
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
    openYamlTab()
    const textarea = (await screen.findByLabelText('YAML editor')) as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe(DETAIL.yaml))
    const detailCalls = () => mockGet.mock.calls.filter(([path]) => path === '/presets/reviewer').length
    expect(detailCalls()).toBe(1)

    const draft = 'version: 1\nname: reviewer\nenabled: true\ndescription: Reviews code\nprompt: Draft under edit\n'
    fireEvent.change(textarea, { target: { value: draft } })

    rerender(renderWithLocale('zh', onSaved))
    await act(async () => {})

    expect(textarea.value).toBe(draft)
    expect(detailCalls()).toBe(1)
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
    await screen.findByLabelText('Description')

    openPreviewTab()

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
    await screen.findByLabelText('Description')

    openPreviewTab()

    expect(await screen.findByText(/Failed to resolve preset/)).toBeTruthy()
    expect(screen.getByText(/unknown tool server/)).toBeTruthy()
  })

  it('saves description and prompt from the Basics form', async () => {
    mockGets()
    mockPut.mockResolvedValue({ preset: DETAIL.preset })
    const { onSaved } = renderEditor()

    const description = (await screen.findByLabelText('Description')) as HTMLInputElement
    const prompt = screen.getByLabelText('Prompt') as HTMLTextAreaElement
    fireEvent.change(description, { target: { value: 'New description' } })
    fireEvent.change(prompt, { target: { value: 'New prompt' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(mockPut).toHaveBeenCalled())
    const body = mockPut.mock.calls[0][1] as { yaml: string }
    expect(body.yaml).toContain('New description')
    expect(body.yaml).toContain('New prompt')
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
  })

  it('duplicates a built-in into a custom preset', async () => {
    mockGets({
      detail: {
        ...DETAIL,
        preset: { ...DETAIL.preset, source: 'builtin' },
      },
    })
    mockPost.mockResolvedValue({ preset: { ...DETAIL.preset, name: 'reviewer-copy' } })
    const onDuplicated = vi.fn()
    renderEditor({ builtin: true, onDuplicated })

    const copyName = (await screen.findByLabelText('Copy name')) as HTMLInputElement
    fireEvent.change(copyName, { target: { value: 'reviewer-copy' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create copy' }))

    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        '/presets',
        expect.objectContaining({ yaml: expect.stringContaining('name: reviewer-copy') }),
      ),
    )
    expect(onDuplicated).toHaveBeenCalledWith('reviewer-copy')
  })

  it('keeps built-in presets read-only with no save or validate', async () => {
    mockGets({
      detail: {
        ...DETAIL,
        preset: { ...DETAIL.preset, source: 'builtin' },
      },
    })
    renderEditor({ builtin: true })
    openYamlTab()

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
    openYamlTab()
    const textarea = (await screen.findByLabelText('YAML editor')) as HTMLTextAreaElement
    fireEvent.change(textarea, {
      target: {
        value: 'version: 1\nname: reviewer\nenabled: true\ndescription: Reviews code\nprompt: Edited\n',
      },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Validate' }))
    await screen.findByText(/shadows built-in "reviewer"/)

    expect(document.querySelector('.settings-card-error')).toBeNull()
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(false)
  })
})