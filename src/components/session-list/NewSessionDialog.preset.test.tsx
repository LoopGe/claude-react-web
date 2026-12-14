import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, waitFor, screen } from '@testing-library/react'
import { NewSessionDialog } from './NewSessionDialog'
import type { NewSessionForm } from '../../types'

vi.mock('../../hooks/useApi', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}))

import { api } from '../../hooks/useApi'

// jsdom lacks matchMedia; useExitPresence probes it for reduced motion.
vi.stubGlobal('matchMedia', () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
}))

const baseProps = {
  open: true,
  defaults: { cwd: '/tmp', model: 'claude-sonnet-4-20250514' },
  onSubmit: vi.fn(),
  onCancel: vi.fn(),
  groups: [],
  serverModels: [],
  maxGroupSize: 10,
  // The preset's `composition.toolServers` is absolute; the dialog submits
  // only keys that diverge from these global defaults.
  firstPartyTools: {
    'git-tools': { enabled: false },
    'skills-tools': { enabled: true },
  },
}

const presetSummary = {
  name: 'reviewer',
  description: 'Reviews changes',
  enabled: true,
  source: 'custom',
  diagnostics: [],
}

const resolvedReviewer = {
  name: 'reviewer',
  definition: {
    name: 'reviewer',
    description: 'Reviews changes',
    prompt: 'Review the diff.',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    model: 'haiku',
    effort: 'high',
    permissionMode: 'bypassPermissions',
  },
  session: {
    enabledMcpServers: ['github'],
    enabledPlugins: ['a@m'],
    firstPartyTools: { 'git-tools': true },
    thinking: 'adaptive',
  },
  diagnostics: [],
}

function mockApi(resolved: unknown = resolvedReviewer) {
  ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
    if (url === '/presets') return Promise.resolve({ presets: [presetSummary] })
    if (url === '/mcp-config') {
      return Promise.resolve({
        servers: [
          { name: 'github', type: 'stdio', enabled: true },
          { name: 'sentry', type: 'stdio', enabled: true },
        ],
      })
    }
    if (url === '/contribution-sources') {
      return Promise.resolve({
        sources: [
          { selectionKey: 'a@m', name: 'a' },
          { selectionKey: 'b@m', name: 'b' },
        ],
      })
    }
    if (url === '/presets/reviewer/resolved') return Promise.resolve({ preset: resolved })
    return Promise.resolve({})
  })
}

/** A checkbox row's text is its label content (MCP rows also render the
 *  transport; plugin rows render name + marketplace with no separator). */
function checkboxWithText(text: string): HTMLInputElement {
  const label = Array.from(document.querySelectorAll('label')).find(
    (l) => l.querySelector('input[type="checkbox"]') && l.textContent === text,
  )
  if (!label) throw new Error(`checkbox row "${text}" not found`)
  return label.querySelector('input[type="checkbox"]') as HTMLInputElement
}

function fieldItem(text: string): Element {
  const item = Array.from(document.querySelectorAll('.field-picker-item')).find((el) =>
    el.textContent?.includes(text),
  )
  if (!item) throw new Error(`field-picker item "${text}" not found`)
  return item
}

async function chooseReviewer() {
  await waitFor(() => expect(screen.getByLabelText('Agent')).toBeTruthy())
  fireEvent.click(screen.getByLabelText('Agent'))
  await waitFor(() => expect(fieldItem('reviewer')).toBeTruthy())
  fireEvent.click(fieldItem('reviewer'))
}

function clickCreate() {
  const createBtn = Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Create',
  )!
  fireEvent.click(createBtn)
}

describe('NewSessionDialog preset prefill', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('applies the resolved preset composition before create', async () => {
    mockApi()
    const onSubmit = vi.fn()
    render(<NewSessionDialog {...baseProps} onSubmit={onSubmit} />)

    await chooseReviewer()

    // The resolved fetch lands asynchronously — wait for the composition to
    // reach the controls, then submit.
    await waitFor(() => expect(checkboxWithText('githubstdio').checked).toBe(true))
    await waitFor(() =>
      expect((screen.getByLabelText('Model') as HTMLElement).textContent).toContain('haiku'),
    )
    expect(checkboxWithText('sentrystdio').checked).toBe(false)
    expect(checkboxWithText('am').checked).toBe(true)
    expect(checkboxWithText('bm').checked).toBe(false)
    expect(checkboxWithText('git-tools').checked).toBe(true)
    expect(checkboxWithText('skills-tools').checked).toBe(true)

    clickCreate()
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const form = onSubmit.mock.calls[0][0] as NewSessionForm
    expect(form.preset).toBe('reviewer')
    expect(form.agent).toBeUndefined()
    expect(form.model).toBe('haiku')
    expect(form.effort).toBe('high')
    expect(form.permissionMode).toBe('bypassPermissions')
    expect(form.enabledMcpServers).toEqual(['github'])
    expect(form.enabledPlugins).toEqual(['a@m'])
    // Diff against the globals: git-tools is off globally but on in the
    // preset; skills-tools matches its global default and is omitted.
    expect(form.firstPartyTools).toEqual({ 'git-tools': true })
    // session.thinking is the server's to apply — the dialog leaves its own
    // thinking control alone, so the create body carries no override.
    expect(form.thinking).toBeUndefined()
  })

  it('lets a manual MCP selection made after the preset win', async () => {
    mockApi()
    const onSubmit = vi.fn()
    render(<NewSessionDialog {...baseProps} onSubmit={onSubmit} />)

    await chooseReviewer()
    await waitFor(() => expect(checkboxWithText('githubstdio').checked).toBe(true))
    expect(checkboxWithText('sentrystdio').checked).toBe(false)

    fireEvent.click(checkboxWithText('sentrystdio'))

    clickCreate()
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const form = onSubmit.mock.calls[0][0] as NewSessionForm
    expect(form.preset).toBe('reviewer')
    expect(form.enabledMcpServers).toEqual(['github', 'sentry'])
  })

  it('sends the full explicit plugin list when a preset subset is widened to all sources', async () => {
    mockApi()
    const onSubmit = vi.fn()
    render(<NewSessionDialog {...baseProps} onSubmit={onSubmit} />)

    await chooseReviewer()
    await waitFor(() => expect(checkboxWithText('am').checked).toBe(true))
    expect(checkboxWithText('bm').checked).toBe(false)

    // The preset enabled only a@m; the user now checks every source. The
    // server's preset merge would otherwise narrow the session back to the
    // preset's subset, so the body must carry the full explicit array.
    fireEvent.click(checkboxWithText('bm'))

    clickCreate()
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const form = onSubmit.mock.calls[0][0] as NewSessionForm
    expect(form.preset).toBe('reviewer')
    expect(form.enabledPlugins).toEqual(['a@m', 'b@m'])
  })

  it('sends a first-party server explicitly off when the user toggles it back to the global default', async () => {
    mockApi()
    const onSubmit = vi.fn()
    render(<NewSessionDialog {...baseProps} onSubmit={onSubmit} />)

    await chooseReviewer()
    // git-tools is globally off; the preset turned it on.
    await waitFor(() => expect(checkboxWithText('git-tools').checked).toBe(true))

    // Toggling it back to the global default deletes the diff, so submit must
    // still name the key to beat the preset's value.
    fireEvent.click(checkboxWithText('git-tools'))
    expect(checkboxWithText('git-tools').checked).toBe(false)

    clickCreate()
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const form = onSubmit.mock.calls[0][0] as NewSessionForm
    expect(form.preset).toBe('reviewer')
    expect(form.firstPartyTools).toEqual({ 'git-tools': false })
  })

  it('reverts only the untouched preset first-party rows when the preset is deselected', async () => {
    mockApi({
      ...resolvedReviewer,
      session: {
        ...resolvedReviewer.session,
        firstPartyTools: { 'git-tools': true, 'skills-tools': false },
      },
    })
    const onSubmit = vi.fn()
    render(<NewSessionDialog {...baseProps} onSubmit={onSubmit} />)

    await chooseReviewer()
    await waitFor(() => expect(checkboxWithText('git-tools').checked).toBe(true))
    await waitFor(() => expect(checkboxWithText('skills-tools').checked).toBe(false))

    // Manual edit: git-tools goes back to its global default (off), which
    // deletes its diff; skills-tools still holds the preset's value.
    fireEvent.click(checkboxWithText('git-tools'))
    expect(checkboxWithText('git-tools').checked).toBe(false)

    // Deselecting the preset reverts the untouched row to its pre-preset
    // value (global on) while the user's edit survives.
    fireEvent.click(screen.getByLabelText('Agent'))
    await waitFor(() => expect(fieldItem('None')).toBeTruthy())
    fireEvent.click(fieldItem('None'))

    await waitFor(() => expect(checkboxWithText('skills-tools').checked).toBe(true))
    expect(checkboxWithText('git-tools').checked).toBe(false)

    clickCreate()
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const form = onSubmit.mock.calls[0][0] as NewSessionForm
    expect(form.preset).toBeUndefined()
    expect(form.firstPartyTools).toBeUndefined()
  })

  it('shows a non-blocking error and applies nothing when resolution fails', async () => {
    ;(api.get as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
      if (url === '/presets') return Promise.resolve({ presets: [presetSummary] })
      if (url === '/mcp-config') {
        return Promise.resolve({
          servers: [
            { name: 'github', type: 'stdio', enabled: true },
            { name: 'sentry', type: 'stdio', enabled: true },
          ],
        })
      }
      if (url === '/contribution-sources') {
        return Promise.resolve({ sources: [{ selectionKey: 'a@m', name: 'a' }] })
      }
      if (url === '/presets/reviewer/resolved') {
        return Promise.reject(Object.assign(new Error('preset "reviewer" is invalid'), { status: 400 }))
      }
      return Promise.resolve({})
    })
    const onSubmit = vi.fn()
    render(<NewSessionDialog {...baseProps} onSubmit={onSubmit} />)

    await chooseReviewer()
    await waitFor(() =>
      expect(document.body.textContent).toContain('preset "reviewer" is invalid'),
    )

    clickCreate()
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const form = onSubmit.mock.calls[0][0] as NewSessionForm
    expect(form.preset).toBeUndefined()
    // Nothing from the failed preset leaked; the global defaults still win.
    expect(form.model).toBe('claude-sonnet-4-20250514')
    expect(form.enabledMcpServers).toEqual(['github', 'sentry'])
    expect(form.enabledPlugins).toBeUndefined()
    expect(form.firstPartyTools).toBeUndefined()
  })
})