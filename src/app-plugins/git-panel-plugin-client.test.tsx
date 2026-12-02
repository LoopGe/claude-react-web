import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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

describe('git-panel client bundle', () => {
  it('mounts a session-scoped panel and renders status from canonical HTTP', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = String(url)
        if (path.endsWith('/status')) return new Response(JSON.stringify(statusPayload()))
        if (path.endsWith('/branches')) return new Response(JSON.stringify({ branches: [{ name: 'main', current: true, upstream: null }] }))
        if (path.endsWith('/stashes')) return new Response(JSON.stringify({ stashes: [] }))
        if (path.includes('/log?')) return new Response(JSON.stringify({ commits: [{ hash: 'abcdef123456', shortHash: 'abcdef1', author: 'Dev', date: 1, subject: 'Add panel' }] }))
        if (path.endsWith('/commit-message') && init?.method === 'POST') {
          return new Response(JSON.stringify({ message: 'feat: add panel' }))
        }
        return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
      }),
    )
    gitPanel.activate({
      registerPanel: (id, mount) => pluginPanelRegistry.register('git-panel.test', id, mount),
    })
    render(<PluginPanelHost pluginId="git-panel.test" panelId="git" sessionId="s1" cwd="/repo" onClose={() => {}} />)
    await waitFor(() => expect(screen.getAllByText('main').length).toBeGreaterThan(0))
    expect(screen.getByText('a.ts')).toBeTruthy()
    expect(screen.getByText('b.ts')).toBeTruthy()
    expect(screen.getByText('c.ts')).toBeTruthy()
    expect(screen.getByText(/Commit 1 file/)).toBeTruthy()
    expect(screen.getByText('Add panel')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }))
    await waitFor(() =>
      expect((screen.getByPlaceholderText('Commit message') as HTMLTextAreaElement).value).toBe('feat: add panel'),
    )
  })
})
