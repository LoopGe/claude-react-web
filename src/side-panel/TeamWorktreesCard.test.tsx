import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { SessionInfo } from '../types'
import {
  type TeamWorktreeDelivery,
  type TeamWorktreeStatus,
  type TeamWorktreeTarget,
} from '../../shared/team'
import { diffResource } from '../../shared/resource-address'
import { DEFAULT_LOCALE } from '../../shared/i18n/locales'
import { bindT, bindTPlural } from '../../shared/i18n/runtime'
import type { TFunction } from '../i18n/useT'

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn() },
  openResource: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

vi.mock('../hooks/useApi', () => ({ api: mocks.api }))
vi.mock('../resources/context', () => ({ useOptionalOpenResource: () => mocks.openResource }))
vi.mock('../hooks/useToast', () => ({ useToast: () => mocks.toast }))

import { TeamWorktreesCard } from './TeamWorktreesCard'
import {
  dirtyFileCount,
  formatWorktreeSummary,
  isCleanupDelivery,
  mergeBlockReason,
  shortSha,
  worktreeErrorText,
} from './team-worktree-format'

const t = Object.assign(bindT(DEFAULT_LOCALE, 'chat'), {
  plural: bindTPlural(DEFAULT_LOCALE, 'chat'),
}) as TFunction<'chat'>

function session(overrides: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    createdAt: 1,
    lastActivityAt: 1,
    subscribers: 0,
    messageCount: 0,
    running: true,
    terminated: false,
    working: false,
    phase: 'idle',
    ...overrides,
  } as SessionInfo
}

const lead = session({
  id: 'lead-1',
  title: 'Lead',
  team: { rootId: 'lead-1', name: 'lead', role: 'lead', enabled: true },
})

function member(overrides: Partial<SessionInfo> = {}): SessionInfo {
  const id = overrides.id ?? 'member-1'
  const name = id === 'member-1' ? 'worker' : id === 'member-2' ? 'closer' : 'gone'
  return session({
    id,
    title: name,
    worktree: { mainRepoPath: '/repo', branch: `crw/${name}`, baseSha: 'base123456', path: `/wt/${name}` },
    team: { rootId: 'lead-1', name, parentId: 'lead-1', role: 'member', enabled: true },
    ...overrides,
  })
}

const TARGET: TeamWorktreeTarget = {
  sessionId: 'lead-1',
  cwd: '/repo',
  branch: 'main',
  headSha: 'abcdef1234567890',
  dirty: false,
}

function delivery(overrides: Partial<TeamWorktreeDelivery> = {}): TeamWorktreeDelivery {
  return {
    memberId: 'member-1',
    name: 'worker',
    branch: 'crw/worker',
    path: '/wt/worker',
    baseSha: 'base123456',
    headSha: 'head123456',
    ahead: 2,
    behind: 0,
    merged: false,
    available: true,
    known: true,
    worktreeExists: true,
    dirty: { staged: 0, unstaged: 0, untracked: 0, total: 0, files: [] },
    diff: { files: 2, insertions: 10, deletions: 3 },
    files: [
      { path: 'src/a.ts', status: 'M', insertions: 8, deletions: 2 },
      { path: 'src/b.ts', status: 'A', insertions: 2, deletions: 1 },
    ],
    filesTruncated: false,
    conflicts: null,
    busy: false,
    ...overrides,
  }
}

function status(overrides: Partial<TeamWorktreeStatus> = {}): TeamWorktreeStatus {
  return { target: TARGET, worktrees: [delivery()], ...overrides }
}

function rowOf(name: string): HTMLElement {
  const row = screen.getByText(name).closest('li.team-worktree-row')
  if (!row) throw new Error(`no worktree row for ${name}`)
  return row as HTMLElement
}

beforeEach(() => {
  mocks.api.get.mockReset()
  mocks.api.post.mockReset()
  mocks.openResource.mockReset()
  mocks.toast.success.mockReset()
  mocks.toast.error.mockReset()
  mocks.toast.info.mockReset()
})

describe('TeamWorktreesCard helpers', () => {
  it('shortens shas and counts dirty files from the uncapped total', () => {
    expect(shortSha('abcdef1234567890')).toBe('abcdef1')
    expect(shortSha(null)).toBe('')
    expect(shortSha(undefined)).toBe('')
    expect(dirtyFileCount({ dirty: null })).toBe(0)
    expect(dirtyFileCount(delivery({ dirty: { staged: 1, unstaged: 0, untracked: 1, total: 2, files: ['a', 'b'] } }))).toBe(2)
    // The files list is capped server-side; the count must come from total.
    expect(dirtyFileCount(delivery({ dirty: { staged: 1, unstaged: 2, untracked: 2, total: 5, files: ['a', 'b'] } }))).toBe(5)
  })

  it('formats the ahead/files/diff summary with and without a diff', () => {
    expect(formatWorktreeSummary(t, delivery())).toBe('↑ 2 ahead · 2 files · +10 −3')
    expect(formatWorktreeSummary(t, delivery({ diff: null, ahead: 0 }))).toBe('↑ 0 ahead')
    expect(formatWorktreeSummary(t, delivery({ known: false, ahead: 0 }))).toBe('State unreadable')
    expect(formatWorktreeSummary(t, delivery({ dirty: null, ahead: 0 }))).toBe('State unreadable')
  })

  it('reports merge block reasons in priority order and allows merge when clear', () => {
    expect(mergeBlockReason(t, delivery(), TARGET)).toBeNull()
    expect(mergeBlockReason(t, delivery({ busy: true }), TARGET)).toBe('The member is running a turn — actions wait until it settles.')
    expect(mergeBlockReason(t, delivery({ available: false }), TARGET)).toBe('The member worktree is unavailable.')
    expect(mergeBlockReason(t, delivery({ known: false }), TARGET)).toBe('The member worktree is unavailable.')
    expect(mergeBlockReason(t, delivery({ dirty: null }), TARGET)).toBe('The member worktree is unavailable.')
    expect(mergeBlockReason(t, delivery({ merged: true }), TARGET)).toBe('merged')
    expect(mergeBlockReason(t, delivery(), null)).toBe('Lead workspace target is unavailable.')
    expect(mergeBlockReason(t, delivery(), { ...TARGET, branch: null }))
      .toBe('The lead workspace is on a detached HEAD; check out a branch first.')
    expect(mergeBlockReason(t, delivery(), { ...TARGET, dirty: true }))
      .toBe('The lead workspace has uncommitted changes; commit or stash them first.')
    expect(mergeBlockReason(t, delivery({ ahead: 0 }), TARGET)).toBe('The member branch has no commits to merge.')
    expect(mergeBlockReason(t, delivery({ conflicts: ['src/a.ts'] }), TARGET))
      .toBe('Merge preview shows 1 conflicting file; update the member branch before merging.')
    expect(mergeBlockReason(t, delivery({ conflicts: ['src/a.ts', 'src/b.ts'] }), TARGET))
      .toBe('Merge preview shows 2 conflicting files; update the member branch before merging.')
  })

  it('treats only known, clean, unmerged-empty deliveries as cleanup', () => {
    const dirty = { staged: 0, unstaged: 1, untracked: 0, total: 1, files: ['x.ts'] }
    const clean = { staged: 0, unstaged: 0, untracked: 0, total: 0, files: [] }
    expect(isCleanupDelivery(delivery({ merged: true, ahead: 0 }))).toBe(true)
    expect(isCleanupDelivery(delivery({ merged: false, ahead: 0 }))).toBe(true)
    expect(isCleanupDelivery(delivery({ merged: false, ahead: 1 }))).toBe(false)
    // A dirty worktree loses uncommitted files on removal — never cleanup.
    expect(isCleanupDelivery(delivery({ merged: true, ahead: 0, dirty }))).toBe(false)
    expect(isCleanupDelivery(delivery({ merged: false, ahead: 0, dirty }))).toBe(false)
    // Unknown branch progress (available but known=false) is never cleanup.
    expect(isCleanupDelivery(delivery({ known: false, merged: false, ahead: 0 }))).toBe(false)
    // Unreadable dirty state on an existing worktree is never cleanup.
    expect(isCleanupDelivery(delivery({ merged: true, ahead: 0, dirty: null }))).toBe(false)
    expect(isCleanupDelivery(delivery({ merged: false, ahead: 0, dirty: null }))).toBe(false)
    // Confirmed-missing branch with no uncommitted files is a safe cleanup.
    expect(isCleanupDelivery(delivery({ available: false, known: true, merged: false, ahead: 0, dirty: clean }))).toBe(true)
    // Unreadable branch state is never cleanup, even when dirty is clean.
    expect(isCleanupDelivery(delivery({ available: false, known: false, merged: false, ahead: 0, dirty: clean }))).toBe(false)
    expect(isCleanupDelivery(delivery({ available: false, known: false, merged: false, ahead: 2, dirty: null }))).toBe(false)
    // No worktree directory left: removing meta loses nothing (state must be known).
    expect(isCleanupDelivery(delivery({
      available: false, known: true, worktreeExists: false, merged: false, ahead: 0, dirty: null,
    }))).toBe(true)
    expect(isCleanupDelivery(delivery({
      available: false, known: false, worktreeExists: false, merged: false, ahead: 0, dirty: null,
    }))).toBe(false)
  })

  it('localizes every worktree error code', () => {
    const err = (code: string, message = 'detail') => Object.assign(new Error(message), { code })
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_INVALID'))).toBe('The worktree request was invalid.')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_UNAVAILABLE'))).toBe('The member worktree is unavailable: detail')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_UNAVAILABLE', '   '))).toBe('The member worktree is unavailable.')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_BUSY'))).toBe('The member is busy; try again after its turn settles.')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_DIRTY')))
      .toBe('The member has uncommitted changes; check “Include uncommitted changes” (auto-commit) or have the member commit first.')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_TARGET_DIRTY')))
      .toBe('The lead workspace has uncommitted changes; commit or stash them first.')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_TARGET_DETACHED')))
      .toBe('The lead workspace is on a detached HEAD; check out a branch first.')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_EMPTY'))).toBe('The member branch has no commits to merge.')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_CONFLICT', 'src/a.ts, src/b.ts')))
      .toBe('Merge conflicts: src/a.ts, src/b.ts')
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_CONFLICT', '   ')))
      .toBe('Merge conflicts: unknown files')
    // Structured REST body supplies the file list and the honest abort outcome
    // without interpolating the whole English prose into localized copy.
    const structured = Object.assign(new Error('server prose'), {
      code: 'TEAM_WORKTREE_CONFLICT',
      body: { conflicts: ['src/a.ts', 'src/b.ts'], abortFailed: false },
    })
    expect(worktreeErrorText(t, structured)).toBe('Merge conflicts: src/a.ts, src/b.ts')
    const abortFailed = Object.assign(new Error('server prose'), {
      code: 'TEAM_WORKTREE_CONFLICT',
      body: { conflicts: ['src/a.ts'], abortFailed: true },
    })
    expect(worktreeErrorText(t, abortFailed)).toBe(
      'Merge conflicts: src/a.ts Automatic git merge --abort failed; the lead workspace may still be mid-merge — run git merge --abort manually.',
    )
    expect(worktreeErrorText(t, err('TEAM_WORKTREE_CONFIRM_REQUIRED'))).toBe('This action needs explicit confirmation.')
    expect(worktreeErrorText(t, err('TEAM_MEMBER_NOT_FOUND'))).toBe('The teammate was not found.')
    expect(worktreeErrorText(t, err('TEAM_DISABLED'))).toBe('Team mode is disabled.')
    expect(worktreeErrorText(t, new Error('boom'))).toBe('Worktree action failed: boom')
  })
})

describe('TeamWorktreesCard', () => {
  it('renders nothing and does not fetch when Team mode is off or no worktree members exist', () => {
    const plain = session({
      id: 'member-1',
      title: 'worker',
      team: { rootId: 'lead-1', name: 'worker', parentId: 'lead-1', role: 'member', enabled: true },
    })
    const disabled = render(<TeamWorktreesCard rootId="lead-1" enabled={false} sessions={[lead, member()]} />)
    expect(disabled.container.textContent).toBe('')
    expect(mocks.api.get).not.toHaveBeenCalled()
    disabled.unmount()

    const noWorktree = render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, plain]} />)
    expect(noWorktree.container.textContent).toBe('')
    expect(mocks.api.get).not.toHaveBeenCalled()
  })

  it('renders the merge target, delivery states, badges and summaries', async () => {
    const worktrees = [
      delivery({
        behind: 1,
        conflicts: ['src/a.ts'],
        dirty: { staged: 1, unstaged: 0, untracked: 1, total: 2, files: ['src/a.ts', 'src/new.ts'] },
      }),
      delivery({
        memberId: 'member-2',
        name: '',
        branch: 'crw/closer',
        merged: true,
        ahead: 0,
        diff: null,
        files: [],
        conflicts: null,
      }),
      delivery({
        memberId: 'member-3',
        name: 'gone',
        branch: 'crw/gone',
        available: false,
        worktreeExists: false,
        ahead: 0,
        diff: null,
        files: [],
        conflicts: null,
        dirty: null,
      }),
    ]
    mocks.api.get.mockResolvedValue(status({ worktrees }))
    render(
      <TeamWorktreesCard
        rootId="lead-1"
        enabled
        sessions={[lead, member(), member({ id: 'member-2' }), member({ id: 'member-3' })]}
      />,
    )

    expect(await screen.findByRole('heading', { name: 'Worktrees' })).toBeTruthy()
    expect(mocks.api.get).toHaveBeenCalledWith('/sessions/lead-1/team/worktrees')
    expect(screen.getByText('Merge target: main @ abcdef1')).toBeTruthy()
    expect(screen.getByText('3')).toBeTruthy()

    const workerRow = rowOf('worker')
    expect(within(workerRow).getByText('branch crw/worker')).toBeTruthy()
    expect(within(workerRow).getByText('1 conflict').getAttribute('title')).toBe('src/a.ts')
    expect(within(workerRow).getByText('1 behind')).toBeTruthy()
    expect(within(workerRow).getByText('2 uncommitted')).toBeTruthy()
    expect(within(workerRow).getByText('↑ 2 ahead · 2 files · +10 −3')).toBeTruthy()
    // The conflict preview blocks merge before a real merge attempt.
    const mergeWorker = within(workerRow).getByRole('button', { name: 'Merge' }) as HTMLButtonElement
    expect(mergeWorker.disabled).toBe(true)
    expect(mergeWorker.getAttribute('title'))
      .toBe('Merge preview shows 1 conflicting file; update the member branch before merging.')

    // Status name empty → roster lookup supplies the member name.
    const closerRow = rowOf('closer')
    expect(within(closerRow).getByText('merged')).toBeTruthy()
    expect(within(closerRow).getByText('↑ 0 ahead')).toBeTruthy()

    const goneRow = rowOf('gone')
    expect(within(goneRow).getByText('branch missing')).toBeTruthy()
    expect(within(goneRow).getByText('worktree missing')).toBeTruthy()
    expect((within(goneRow).getByRole('button', { name: 'Merge' }) as HTMLButtonElement).disabled).toBe(true)
    // Both branch and dir are gone: cleanup still clears the member meta.
    expect((within(goneRow).getByRole('button', { name: 'Clean up' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('cleans up a delivery whose branch and worktree directory are both gone', async () => {
    mocks.api.get.mockResolvedValue(status({
      worktrees: [delivery({
        available: false,
        known: true,
        worktreeExists: false,
        merged: false,
        ahead: 0,
        diff: null,
        files: [],
        dirty: null,
      })],
    }))
    mocks.api.post.mockResolvedValue({
      memberId: 'member-1', branch: 'crw/worker', branchDeleted: false, worktreeRemoved: false,
      merged: false, discardedCommits: 0, discardedDirtyFiles: 0, cwd: '/repo',
    })
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    const cleanup = within(row).getByRole('button', { name: 'Clean up' }) as HTMLButtonElement
    expect(cleanup.disabled).toBe(false)
    fireEvent.click(cleanup)
    expect(screen.getByText('Clean up crw/worker?')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm cleanup' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/worktrees/member-1/discard',
      { confirm: true },
    ))
  })

  it('shows target warnings and disables merge for dirty, detached or missing targets', async () => {
    mocks.api.get.mockResolvedValue(status({ target: { ...TARGET, dirty: true } }))
    const dirtyView = render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)
    expect(await screen.findByText('The lead workspace has uncommitted changes — commit or stash them before merging.')).toBeTruthy()
    const mergeDirty = within(rowOf('worker')).getByRole('button', { name: 'Merge' }) as HTMLButtonElement
    expect(mergeDirty.disabled).toBe(true)
    expect(mergeDirty.getAttribute('title')).toBe('The lead workspace has uncommitted changes; commit or stash them first.')
    expect((within(rowOf('worker')).getByRole('button', { name: 'Discard' }) as HTMLButtonElement).disabled).toBe(false)
    dirtyView.unmount()

    mocks.api.get.mockReset()
    mocks.api.get.mockResolvedValue(status({ target: { ...TARGET, branch: null } }))
    const detachedView = render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)
    expect(await screen.findByText('Merge target: detached HEAD @ abcdef1')).toBeTruthy()
    expect(screen.getByText('The lead workspace is on a detached HEAD — merging is disabled.')).toBeTruthy()
    const mergeDetached = within(rowOf('worker')).getByRole('button', { name: 'Merge' }) as HTMLButtonElement
    expect(mergeDetached.disabled).toBe(true)
    expect(mergeDetached.getAttribute('title')).toBe('The lead workspace is on a detached HEAD; check out a branch first.')
    detachedView.unmount()

    mocks.api.get.mockReset()
    mocks.api.get.mockResolvedValue(status({ target: null }))
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)
    expect(await screen.findByText('Lead workspace target is unavailable.')).toBeTruthy()
    const mergeMissing = within(rowOf('worker')).getByRole('button', { name: 'Merge' }) as HTMLButtonElement
    expect(mergeMissing.disabled).toBe(true)
    expect(mergeMissing.getAttribute('title')).toBe('Lead workspace target is unavailable.')
  })

  it('disables every action for a busy member and shows the busy hint', async () => {
    mocks.api.get.mockResolvedValue(status({ worktrees: [delivery({ busy: true })] }))
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    expect(within(row).getByText('The member is running a turn — actions wait until it settles.')).toBeTruthy()
    for (const name of ['Review', 'Merge', 'Discard']) {
      const button = within(row).getByRole('button', { name }) as HTMLButtonElement
      expect(button.disabled, name).toBe(true)
      expect(button.getAttribute('title')).toBe('The member is running a turn — actions wait until it settles.')
    }
  })

  it('expands changed files and opens range/worktree diff resources', async () => {
    mocks.api.get.mockResolvedValue(status({
      worktrees: [delivery({
        filesTruncated: true,
        dirty: { staged: 0, unstaged: 1, untracked: 1, total: 2, files: ['src/new.ts', 'docs/notes.md'] },
      })],
    }))
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    expect(within(row).queryByText('src/b.ts')).toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'Review' }))

    const committed = within(row).getByRole('button', { name: /^M src\/a\.ts/ })
    expect(committed.textContent).toContain('+8 −2')
    expect(within(row).getByText('Showing the first 2 changed files.')).toBeTruthy()
    expect(within(row).getByText('Uncommitted files (2)')).toBeTruthy()

    fireEvent.click(committed)
    expect(mocks.openResource).toHaveBeenCalledWith(
      'member-1',
      diffResource({
        sessionId: 'member-1',
        cwd: '/wt/worker',
        path: 'src/a.ts',
        basis: { type: 'range', from: 'base123456', to: 'crw/worker', mergeBase: true },
      }),
    )

    fireEvent.click(within(row).getByRole('button', { name: /^\? src\/new\.ts/ }))
    expect(mocks.openResource).toHaveBeenCalledWith(
      'member-1',
      diffResource({
        sessionId: 'member-1',
        cwd: '/wt/worker',
        path: 'src/new.ts',
        basis: { type: 'worktree' },
      }),
    )
    expect(mocks.openResource).toHaveBeenCalledTimes(2)

    fireEvent.click(within(row).getByRole('button', { name: 'Hide changes' }))
    expect(within(row).queryByText('Uncommitted files (2)')).toBeNull()
  })

  it('merges through an inline confirm: default sends no auto-commit, checked sends commitUncommitted', async () => {
    const dirtyStatus = status({
      worktrees: [delivery({
        dirty: { staged: 0, unstaged: 1, untracked: 1, total: 2, files: ['src/a.ts', 'src/new.ts'] },
      })],
    })
    const mergedStatus = status({
      worktrees: [delivery({ merged: true, ahead: 0, diff: null, files: [] })],
    })
    const mergeResult = {
      merged: true, alreadyMerged: false, memberId: 'member-1', branch: 'crw/worker',
      targetBranch: 'main', headSha: 'newhead123', files: 2, insertions: 10, deletions: 3,
    }
    mocks.api.get.mockResolvedValueOnce(dirtyStatus).mockResolvedValueOnce(mergedStatus)
    mocks.api.post.mockResolvedValue(mergeResult)
    const first = render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    await waitFor(() => expect(rowOf('worker')).toBeTruthy())
    fireEvent.click(within(rowOf('worker')).getByRole('button', { name: 'Merge' }))
    expect(screen.getByText('Merge crw/worker into main?')).toBeTruthy()
    const include = screen.getByRole('checkbox', { name: /Include uncommitted changes/ }) as HTMLInputElement
    expect(include.checked).toBe(false)
    expect(screen.getByText('Commits 2 uncommitted files to crw/worker before merging.')).toBeTruthy()
    // Cancel closes the panel without a POST.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Merge crw/worker into main?')).toBeNull()
    expect(mocks.api.post).not.toHaveBeenCalled()

    fireEvent.click(within(rowOf('worker')).getByRole('button', { name: 'Merge' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm merge' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/worktrees/member-1/merge',
      {},
    ))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Merged crw/worker into main'))
    expect(await screen.findByText('merged')).toBeTruthy()
    expect(screen.queryByText('Merge crw/worker into main?')).toBeNull()
    expect(mocks.api.get).toHaveBeenCalledTimes(2)
    first.unmount()

    // Checked box: commitUncommitted: true.
    mocks.api.get.mockReset()
    mocks.api.post.mockReset()
    mocks.toast.success.mockReset()
    mocks.api.get.mockResolvedValueOnce(dirtyStatus).mockResolvedValueOnce(mergedStatus)
    mocks.api.post.mockResolvedValue({ ...mergeResult, committedFiles: 2 })
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)
    await waitFor(() => expect(rowOf('worker')).toBeTruthy())
    fireEvent.click(within(rowOf('worker')).getByRole('button', { name: 'Merge' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Include uncommitted changes/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm merge' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/worktrees/member-1/merge',
      { commitUncommitted: true },
    ))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Merged crw/worker into main'))
  })

  it('shows the server conflict detail verbatim without adding an abort-outcome claim', async () => {
    mocks.api.get.mockResolvedValue(status())
    const detail = 'src/a.ts, src/b.ts (merge aborted; lead workspace unchanged)'
    mocks.api.post.mockRejectedValueOnce(Object.assign(new Error(detail), {
      code: 'TEAM_WORKTREE_CONFLICT',
      status: 409,
    }))
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    fireEvent.click(within(row).getByRole('button', { name: 'Merge' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm merge' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(`Merge conflicts: ${detail}`)
    expect(alert.textContent).not.toContain('restored')
    expect(screen.getByText('Merge crw/worker into main?')).toBeTruthy()
    expect(mocks.toast.success).not.toHaveBeenCalled()
  })

  it('disables Merge and offers Discard when branch progress is unknown (known=false)', async () => {
    mocks.api.get.mockResolvedValue(status({
      worktrees: [delivery({ known: false, merged: false, ahead: 0, dirty: null })],
    }))
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    const merge = within(row).getByRole('button', { name: 'Merge' }) as HTMLButtonElement
    expect(merge.disabled).toBe(true)
    expect(merge.getAttribute('title')).toBe('The member worktree is unavailable.')
    // Unknown state is labeled and never shows placeholder counts.
    expect(within(row).getByText('state unreadable')).toBeTruthy()
    expect(within(row).getByText('State unreadable')).toBeTruthy()
    // Unknown progress must go through Destructive Discard, never Clean up.
    expect(within(row).queryByRole('button', { name: 'Clean up' })).toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'Discard' }))
    expect(screen.getByText('Discard crw/worker?')).toBeTruthy()
    expect(screen.getByText(
      'Removes the worktree and deletes branch crw/worker; its unmerged commits or uncommitted files may be lost.',
    )).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Confirm discard' })).toBeTruthy()
  })

  it('treats an unreadable dirty state (known=true, worktreeExists, dirty=null) as unknown', async () => {
    mocks.api.get.mockResolvedValue(status({ worktrees: [delivery({ dirty: null })] }))
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    expect(within(row).getByText('state unreadable')).toBeTruthy()
    expect(within(row).getByText('State unreadable')).toBeTruthy()
    const merge = within(row).getByRole('button', { name: 'Merge' }) as HTMLButtonElement
    expect(merge.disabled).toBe(true)
    expect(merge.getAttribute('title')).toBe('The member worktree is unavailable.')
    expect(within(row).queryByRole('button', { name: 'Clean up' })).toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'Discard' }))
    expect(screen.getByText(
      'Removes the worktree and deletes branch crw/worker; its unmerged commits or uncommitted files may be lost.',
    )).toBeTruthy()
  })

  it('uses the uncapped dirty total for badges, confirm text and the review header', async () => {
    const dirty = {
      staged: 0,
      unstaged: 5,
      untracked: 3,
      total: 8,
      files: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
    }
    mocks.api.get.mockResolvedValue(status({ worktrees: [delivery({ dirty })] }))
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    expect(within(row).getByText('8 uncommitted')).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { name: 'Review' }))
    expect(within(row).getByText('Uncommitted files (8)')).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { name: 'Merge' }))
    expect(screen.getByText('Commits 8 uncommitted files to crw/worker before merging.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    fireEvent.click(within(row).getByRole('button', { name: 'Discard' }))
    expect(screen.getByText('Removes the worktree and deletes branch crw/worker; 2 commits and 8 uncommitted files will be lost.')).toBeTruthy()
  })

  it('cleans up a merged delivery after an inline second confirmation', async () => {
    const mergedStatus = status({
      worktrees: [delivery({ merged: true, ahead: 0, diff: null, files: [] })],
    })
    mocks.api.get.mockResolvedValue(mergedStatus)
    mocks.api.post.mockResolvedValue({
      memberId: 'member-1', branch: 'crw/worker', branchDeleted: true, worktreeRemoved: true,
      merged: true, discardedCommits: 0, discardedDirtyFiles: 0, cwd: '/repo',
    })
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    expect(within(row).getByRole('button', { name: 'Clean up' })).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { name: 'Clean up' }))
    expect(screen.getByText('Clean up crw/worker?')).toBeTruthy()
    expect(screen.getByText('Removes the worktree and deletes branch crw/worker; the member moves back to the shared workspace.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mocks.api.post).not.toHaveBeenCalled()

    fireEvent.click(within(row).getByRole('button', { name: 'Clean up' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm cleanup' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/worktrees/member-1/discard',
      { confirm: true },
    ))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Cleaned up crw/worker'))
    expect(mocks.api.get.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('warns about lost work before discarding an unmerged delivery', async () => {
    const discardStatus = status({
      worktrees: [delivery({
        ahead: 2,
        dirty: { staged: 0, unstaged: 1, untracked: 0, total: 1, files: ['x.ts'] },
      })],
    })
    mocks.api.get.mockResolvedValue(discardStatus)
    mocks.api.post.mockResolvedValue({
      memberId: 'member-1', branch: 'crw/worker', branchDeleted: true, worktreeRemoved: true,
      merged: false, discardedCommits: 2, discardedDirtyFiles: 1, cwd: '/repo',
    })
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)

    const row = await waitFor(() => rowOf('worker'))
    expect(within(row).getByRole('button', { name: 'Discard' })).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { name: 'Discard' }))
    expect(screen.getByText('Discard crw/worker?')).toBeTruthy()
    expect(screen.getByText('Removes the worktree and deletes branch crw/worker; 2 commits and 1 uncommitted file will be lost.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm discard' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/worktrees/member-1/discard',
      { confirm: true },
    ))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Discarded crw/worker'))
  })

  it('routes dirty merged/zero-ahead deliveries through Discard and omits zero-commit loss', async () => {
    const discardResult = {
      memberId: 'member-1', branch: 'crw/worker', branchDeleted: true, worktreeRemoved: true,
      merged: false, discardedCommits: 0, discardedDirtyFiles: 1, cwd: '/repo',
    }
    const dirty = { staged: 0, unstaged: 1, untracked: 0, total: 1, files: ['x.ts'] }

    // Merged but dirty: leftover uncommitted files must not be called cleanup.
    mocks.api.get.mockResolvedValue(status({ worktrees: [delivery({ merged: true, ahead: 0, dirty })] }))
    mocks.api.post.mockResolvedValue(discardResult)
    const mergedDirty = render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)
    const mergedRow = await waitFor(() => rowOf('worker'))
    expect(within(mergedRow).getByRole('button', { name: 'Discard' })).toBeTruthy()
    expect(within(mergedRow).queryByRole('button', { name: 'Clean up' })).toBeNull()
    fireEvent.click(within(mergedRow).getByRole('button', { name: 'Discard' }))
    expect(screen.getByText('Discard crw/worker?')).toBeTruthy()
    expect(screen.getByText('Removes the worktree and deletes branch crw/worker; 1 uncommitted file will be lost.')).toBeTruthy()
    expect(screen.queryByText(/0 commits/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm discard' }))
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      '/sessions/lead-1/team/worktrees/member-1/discard',
      { confirm: true },
    ))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Discarded crw/worker'))
    mergedDirty.unmount()

    // Zero-ahead branch with uncommitted files: Discard with a dirty-only body.
    mocks.api.get.mockReset()
    mocks.api.post.mockReset()
    mocks.toast.success.mockReset()
    mocks.api.get.mockResolvedValue(status({ worktrees: [delivery({ ahead: 0, dirty })] }))
    mocks.api.post.mockResolvedValue(discardResult)
    const zeroAhead = render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)
    const zeroRow = await waitFor(() => rowOf('worker'))
    expect(within(zeroRow).getByRole('button', { name: 'Discard' })).toBeTruthy()
    fireEvent.click(within(zeroRow).getByRole('button', { name: 'Discard' }))
    expect(screen.getByText('Removes the worktree and deletes branch crw/worker; 1 uncommitted file will be lost.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm discard' }))
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Discarded crw/worker'))
    zeroAhead.unmount()

    // Clean branch with commits ahead: commits-only body.
    mocks.api.get.mockReset()
    mocks.api.post.mockReset()
    mocks.api.get.mockResolvedValue(status({ worktrees: [delivery({ ahead: 2 })] }))
    render(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member()]} />)
    const cleanRow = await waitFor(() => rowOf('worker'))
    fireEvent.click(within(cleanRow).getByRole('button', { name: 'Discard' }))
    expect(screen.getByText('Removes the worktree and deletes branch crw/worker; 2 commits will be lost.')).toBeTruthy()
  })

  it('refetches on manual refresh and when an isolated member phase changes', async () => {
    mocks.api.get.mockResolvedValue(status())
    const { rerender } = render(
      <TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member({ phase: 'working' })]} />,
    )
    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Merge target: main @ abcdef1')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh worktree status' }))
    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledTimes(2))

    // Phase change working -> idle triggers a refresh without polling.
    rerender(<TeamWorktreesCard rootId="lead-1" enabled sessions={[lead, member({ phase: 'idle' })]} />)
    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledTimes(3))
  })
})
