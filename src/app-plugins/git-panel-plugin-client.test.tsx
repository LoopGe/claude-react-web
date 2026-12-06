import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { bindT, bindTPlural } from '../../shared/i18n/runtime'
import type { GitKey } from '../../shared/i18n/dictionaries/en/git'
import type { Params } from '../../shared/i18n/translate'
import { pluginPanelRegistry } from './panel-registry'
import { PluginPanelHost } from './PluginPanelHost'
import gitPanel from '../../plugins/git-panel/src/client'

afterEach(() => {
  pluginPanelRegistry.unregisterPlugin('git-panel.test')
  vi.unstubAllGlobals()
})

function statusPayload() {
  return {
    isRepo: true,
    repoRoot: '/repo',
    branch: 'main',
    detached: false,
    ahead: 1,
    behind: 0,
    upstream: 'origin/main',
    state: 'dirty',
    linkedWorktrees: [{ path: '/repo', branch: 'main', locked: false, lockMessage: null }],
    staged: [{ path: 'a.ts', status: 'M', staged: true, unstaged: false }],
    unstaged: [{ path: 'b.ts', status: 'M', staged: false, unstaged: true }],
    untracked: [{ path: 'c.ts', status: '?', staged: false, unstaged: false }],
  }
}

function stubGitFetch(overrides: { commitFiles?: unknown[] } = {}) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url)
    if (path.endsWith('/status')) return new Response(JSON.stringify(statusPayload()))
    if (path.endsWith('/branches')) return new Response(JSON.stringify({ branches: [{ name: 'main', current: true, upstream: null }] }))
    if (path.endsWith('/stashes')) return new Response(JSON.stringify({ stashes: [] }))
    if (path.includes('/log?')) return new Response(JSON.stringify({ commits: [{ hash: 'abcdef123456', shortHash: 'abcdef1', author: 'Dev', date: 1, subject: 'Add panel' }] }))
    if (path.includes('/commit?hash=')) {
      return new Response(JSON.stringify({
        commit: { hash: 'abcdef123456', shortHash: 'abcdef1', author: 'Dev', date: 1, subject: 'Add panel' },
        files: overrides.commitFiles ?? [{ path: 'a.ts', status: 'M', insertions: 1, deletions: 0 }],
      }))
    }
    if (path.endsWith('/commit-message') && init?.method === 'POST') {
      return new Response(JSON.stringify({ message: 'feat: add panel' }))
    }
    if (path.endsWith('/stage') && init?.method === 'POST') return new Response(JSON.stringify({ status: statusPayload() }))
    if (path.endsWith('/unstage') && init?.method === 'POST') return new Response(JSON.stringify({ status: statusPayload() }))
    if (path.endsWith('/worktree') && init?.method === 'POST') return new Response(JSON.stringify({ worktrees: [] }))
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function activate() {
  gitPanel.activate({
    registerPanel: (id, mount) => pluginPanelRegistry.register('git-panel.test', id, mount),
  })
}

function callsTo(fetchMock: ReturnType<typeof vi.fn>, fragment: string): number {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes(fragment)).length
}

describe('git-panel client bundle', () => {
  it('mounts a session-scoped panel and renders status from canonical HTTP', async () => {
    const fetchMock = stubGitFetch()
    const notify = vi.fn()
    activate()
    render(
      <PluginPanelHost
        pluginId="git-panel.test"
        panelId="git"
        sessionId="s1"
        cwd="/repo"
        onClose={() => {}}
        services={{ notify }}
      />,
    )
    await waitFor(() => expect(screen.getAllByText('main').length).toBeGreaterThan(0))
    expect(screen.getByText('a.ts')).toBeTruthy()
    expect(screen.getByText('b.ts')).toBeTruthy()
    expect(screen.getByText('c.ts')).toBeTruthy()
    expect(screen.getByText(/Commit 1 file/)).toBeTruthy()
    expect(screen.getByText('Add panel')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }))
    await waitFor(() =>
      expect((screen.getByPlaceholderText(/Commit message/) as HTMLTextAreaElement).value).toBe('feat: add panel'),
    )
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('Generated'))
    await waitFor(() => expect(callsTo(fetchMock, '/status')).toBe(1))
  })

  it('drives keyboard selection and the s/u shortcuts', async () => {
    const fetchMock = stubGitFetch()
    activate()
    const { container } = render(
      <PluginPanelHost pluginId="git-panel.test" panelId="git" sessionId="s1" cwd="/repo" onClose={() => {}} />,
    )
    await waitFor(() => expect(screen.getAllByText('main').length).toBeGreaterThan(0))
    const root = (): HTMLElement => container.querySelector('.gitp-root') as HTMLElement
    const refreshBtn = (): HTMLButtonElement =>
      screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement
    // Selection starts on the first unstaged row.
    expect(container.querySelector('.gitp-row.selected')?.textContent).toContain('b.ts')
    fireEvent.keyDown(root(), { key: 'ArrowDown' })
    expect(container.querySelector('.gitp-row.selected')?.textContent).toContain('a.ts')
    fireEvent.keyDown(root(), { key: 'u' })
    await waitFor(() => expect(callsTo(fetchMock, '/unstage')).toBe(1))
    // The write's refresh must settle (busy clears) before the next key.
    await waitFor(() => expect(refreshBtn().disabled).toBe(false))
    fireEvent.keyDown(root(), { key: 'ArrowDown' })
    fireEvent.keyDown(root(), { key: 's' })
    await waitFor(() => expect(callsTo(fetchMock, '/stage')).toBe(1))
  })

  it('caches an expanded commit and its file diff across a collapse', async () => {
    const fetchMock = stubGitFetch()
    activate()
    const { container } = render(
      <PluginPanelHost pluginId="git-panel.test" panelId="git" sessionId="s1" cwd="/repo" onClose={() => {}} />,
    )
    await waitFor(() => expect(screen.getByText('Add panel')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'abcdef1' }))
    await waitFor(() => expect(container.querySelector('[data-row-kind="commit-file"]')).toBeTruthy())
    expect(callsTo(fetchMock, '/commit?hash=')).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'abcdef1' }))
    fireEvent.click(screen.getByRole('button', { name: 'abcdef1' }))
    await waitFor(() => expect(container.querySelector('[data-row-kind="commit-file"]')).toBeTruthy())
    expect(callsTo(fetchMock, '/commit?hash=')).toBe(1)
  })

  it('applies pushed git-snapshot frames without refetching', async () => {
    const fetchMock = stubGitFetch()
    let push: ((frame: unknown) => void) | undefined
    activate()
    render(
      <PluginPanelHost
        pluginId="git-panel.test"
        panelId="git"
        sessionId="s1"
        cwd="/repo"
        onClose={() => {}}
        services={{
          watchGitSnapshot: (listener) => {
            push = listener as (frame: unknown) => void
            return () => {}
          },
        }}
      />,
    )
    await waitFor(() => expect(screen.getAllByText('main').length).toBeGreaterThan(0))
    const statusCalls = callsTo(fetchMock, '/status')
    act(() => {
      push?.({
        kind: 'git-snapshot',
        cwd: '/repo',
        repoRoot: '/repo',
        status: { ...statusPayload(), branch: 'pushed-branch', staged: [] },
        branches: [{ name: 'pushed-branch', current: true, upstream: null }],
        stashes: [],
      })
    })
    await waitFor(() => expect(screen.getAllByText('pushed-branch').length).toBeGreaterThan(0))
    expect(callsTo(fetchMock, '/status')).toBe(statusCalls)
  })

  it('creates a worktree through the canonical route', async () => {
    const fetchMock = stubGitFetch()
    activate()
    render(<PluginPanelHost pluginId="git-panel.test" panelId="git" sessionId="s1" cwd="/repo" onClose={() => {}} />)
    await waitFor(() => expect(screen.getAllByText('main').length).toBeGreaterThan(0))
    fireEvent.click(screen.getByRole('button', { name: '+ new' }))
    fireEvent.input(screen.getByPlaceholderText('worktree-name'), { target: { value: 'exp' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create worktree' }))
    await waitFor(() => expect(callsTo(fetchMock, '/worktree')).toBe(1))
    const body = JSON.parse(
      (fetchMock.mock.calls.find(([url]) => String(url).endsWith('/worktree'))?.[1] as RequestInit).body as string,
    )
    expect(body).toMatchObject({ path: '/repo-exp', branch: 'worktree-exp', baseRef: 'main', newBranch: true })
  })

  it('renders the zh dictionary when the host injects the translator', async () => {
    stubGitFetch()
    activate()
    const tZh = bindT('zh', 'git')
    const tpZh = bindTPlural('zh', 'git')
    render(
      <PluginPanelHost
        pluginId="git-panel.test"
        panelId="git"
        sessionId="s1"
        cwd="/repo"
        onClose={() => {}}
        services={{
          translate: (key: string, params?: Params) => tZh(key as GitKey, params),
          translatePlural: (base: string, count: number, params?: Params) =>
            tpZh(base as Parameters<typeof tpZh>[0], count, params),
        }}
      />,
    )
    await waitFor(() => expect(screen.getByText('分支')).toBeTruthy())
    expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy()
    expect(screen.getByText('提交 1 个文件')).toBeTruthy()
    expect(screen.getByPlaceholderText('提交信息…（Ctrl/Cmd+Enter）')).toBeTruthy()
  })
})
