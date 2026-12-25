import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { cleanupGitFixtures, makeRepo, mkdtempUnderTmp } from './test-git-fixtures.js'
import { getGitCommonDir, probeRepo } from './git.js'
import { provisionWorktree } from './session-worktree.js'
import {
  discardMemberWorktree,
  inspectTeamWorktrees,
  mergeMemberWorktree,
  type TeamWorktreeMemberInput,
} from './team-worktree.js'
import { TeamError } from './team-error.js'
import type { WorktreeInfo } from '../shared/session-info.js'
import { TEAM_WORKTREE_MESSAGE_MAX } from '../shared/team.js'

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'user.email',
  GIT_CONFIG_VALUE_0: 'test@example.com',
  GIT_CONFIG_KEY_1: 'user.name',
  GIT_CONFIG_VALUE_1: 'Tester',
  GIT_CONFIG_KEY_2: 'commit.gpgsign',
  GIT_CONFIG_VALUE_2: 'false',
}

function git(cwd: string, args: string[]): string {
  // Only identity/gpgsign are pinned; line-ending normalization stays whatever
  // the host git config is, matching the repo git commands under test.
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

function writeFile(cwd: string, rel: string, content: string): void {
  const target = join(cwd, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

async function expectTeamError(p: Promise<unknown>, code: string, status?: number): Promise<TeamError> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(TeamError)
    expect((err as TeamError).code).toBe(code)
    if (status !== undefined) expect((err as TeamError).status).toBe(status)
    return err as TeamError
  }
  throw new Error('expected a TeamError')
}

interface Fixture {
  repo: string
  stateDir: string
  initHead: string
  wt: WorktreeInfo & { path: string }
  member: TeamWorktreeMemberInput
  lead: { sessionId: string; cwd: string }
}

async function setupWorktreeMember(memberId = 'abcdef01', name = 'dev'): Promise<Fixture> {
  const repo = await makeRepo()
  const stateDir = await mkdtempUnderTmp('crw-team-wt-state-')
  const initHead = git(repo, ['rev-parse', 'HEAD'])
  const prov = await provisionWorktree(stateDir, memberId, repo, { baseCwd: repo, baseSha: initHead })
  const wt: WorktreeInfo & { path: string } = {
    mainRepoPath: repo,
    branch: prov.branch,
    baseSha: prov.baseSha,
    path: prov.worktreePath,
  }
  return {
    repo,
    stateDir,
    initHead,
    wt,
    member: { id: memberId, name, cwd: wt.path, worktree: wt, busy: false },
    lead: { sessionId: 'lead', cwd: repo },
  }
}

afterEach(async () => {
  await cleanupGitFixtures()
})

describe('inspectTeamWorktrees', () => {
  it('derives target + member delivery status: ahead/behind, dirty, diff and files', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!

    // Member commits one new file on its branch.
    writeFile(wtDir, 'b.txt', 'line1\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'feat: add b'])
    const memberHead = git(wtDir, ['rev-parse', 'HEAD'])

    let status = await inspectTeamWorktrees({ stateDir: fx.stateDir, lead: fx.lead, members: [fx.member] })
    expect(status.target).toEqual({
      sessionId: 'lead', cwd: fx.repo, branch: 'main', headSha: fx.initHead, dirty: false,
    })
    expect(status.worktrees).toHaveLength(1)
    expect(status.worktrees[0]).toMatchObject({
      memberId: 'abcdef01',
      name: 'dev',
      branch: fx.wt.branch,
      path: wtDir,
      baseSha: fx.initHead,
      headSha: memberHead,
      ahead: 1,
      behind: 0,
      merged: false,
      available: true,
      known: true,
      worktreeExists: true,
      dirty: { staged: 0, unstaged: 0, untracked: 0, total: 0, files: [] },
      diff: { files: 1, insertions: 1, deletions: 0 },
      filesTruncated: false,
      conflicts: [],
      busy: false,
    })
    expect(status.worktrees[0]!.files).toEqual([
      { path: 'b.txt', status: 'A', insertions: 1, deletions: 0 },
    ])

    // Uncommitted work: 1 staged new file, 1 unstaged edit, 1 untracked file.
    writeFile(wtDir, 'b.txt', 'line1\nline2\n')
    writeFile(wtDir, 'c.txt', 'untracked\n')
    writeFile(wtDir, 'd.txt', 'staged\n')
    git(wtDir, ['add', 'd.txt'])
    status = await inspectTeamWorktrees({ stateDir: fx.stateDir, lead: fx.lead, members: [fx.member] })
    expect(status.worktrees[0]!.dirty).toEqual({
      staged: 1, unstaged: 1, untracked: 1, total: 3, files: ['b.txt', 'd.txt', 'c.txt'],
    })
    // Dirty files do not change the branch's committed diff.
    expect(status.worktrees[0]!.diff).toEqual({ files: 1, insertions: 1, deletions: 0 })

    // Lead advances main: member is now behind 1 as well as ahead 1.
    writeFile(fx.repo, 'lead.txt', 'lead\n')
    git(fx.repo, ['add', '-A'])
    git(fx.repo, ['commit', '-q', '-m', 'lead advance'])
    const leadHead = git(fx.repo, ['rev-parse', 'HEAD'])
    status = await inspectTeamWorktrees({ stateDir: fx.stateDir, lead: fx.lead, members: [fx.member] })
    expect(status.target).toMatchObject({ headSha: leadHead, branch: 'main', dirty: false })
    expect(status.worktrees[0]).toMatchObject({ ahead: 1, behind: 1, merged: false, conflicts: [] })
  }, 20_000)

  it('marks a branch merged once all its work is in the lead target', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'line1\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])
    // Merge the member branch into main directly.
    git(fx.repo, ['merge', '--no-ff', '-q', '-m', 'merge member', fx.wt.branch])
    const mergedHead = git(fx.repo, ['rev-parse', 'HEAD'])

    const status = await inspectTeamWorktrees({ stateDir: fx.stateDir, lead: fx.lead, members: [fx.member] })
    expect(status.target).toMatchObject({ headSha: mergedHead })
    expect(status.worktrees[0]).toMatchObject({ ahead: 0, behind: 1, merged: true, conflicts: null })
  }, 20_000)

  it('previews conflicts read-only, then degrades cleanly for missing worktree/branch, busy members and non-isolated members', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'member\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'member b'])
    // Lead changes the same file on main → conflict preview.
    writeFile(fx.repo, 'b.txt', 'lead\n')
    git(fx.repo, ['add', '-A'])
    git(fx.repo, ['commit', '-q', '-m', 'lead b'])
    const leadHead = git(fx.repo, ['rev-parse', 'HEAD'])

    let status = await inspectTeamWorktrees({
      stateDir: fx.stateDir,
      lead: fx.lead,
      members: [fx.member, { id: 'plain-1', name: 'plain', busy: false }],
    })
    // Only worktree-isolated members are listed.
    expect(status.worktrees.map((w) => w.memberId)).toEqual(['abcdef01'])
    expect(status.worktrees[0]).toMatchObject({ ahead: 1, behind: 1, conflicts: ['b.txt'] })
    // The preview never touches the lead workspace.
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(leadHead)
    expect(git(fx.repo, ['status', '--porcelain'])).toBe('')

    // Missing worktree dir: branch status still derives; dirty is null.
    rmSync(wtDir, { recursive: true, force: true })
    status = await inspectTeamWorktrees({ stateDir: fx.stateDir, lead: fx.lead, members: [{ ...fx.member, busy: true }] })
    expect(status.worktrees[0]).toMatchObject({
      worktreeExists: false, available: true, dirty: null, busy: true, ahead: 1,
    })

    // Missing branch: unavailable, no diff/files/conflicts, state is known.
    git(fx.repo, ['worktree', 'prune'])
    git(fx.repo, ['branch', '-D', fx.wt.branch])
    status = await inspectTeamWorktrees({ stateDir: fx.stateDir, lead: fx.lead, members: [fx.member] })
    expect(status.worktrees[0]).toMatchObject({
      available: false,
      known: true,
      ahead: 0,
      behind: 0,
      merged: false,
      files: [],
      filesTruncated: false,
      diff: null,
      conflicts: null,
    })
    expect(status.worktrees[0]!.headSha).toBeUndefined()
  }, 20_000)

  it('treats an unreadable branch probe as unknown instead of a confirmed-missing branch', async () => {
    const fx = await setupWorktreeMember()
    const notRepo = await mkdtempUnderTmp('crw-not-repo-')
    const status = await inspectTeamWorktrees({
      stateDir: fx.stateDir,
      lead: fx.lead,
      members: [{ ...fx.member, worktree: { ...fx.wt, mainRepoPath: notRepo } }],
    })
    expect(status.worktrees[0]).toMatchObject({
      available: false,
      known: false,
      ahead: 0,
      behind: 0,
      merged: false,
    })
  }, 20_000)

  it('answers a null target for a non-repo lead workspace and counts ahead from baseSha', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'x\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])

    const status = await inspectTeamWorktrees({
      stateDir: fx.stateDir,
      lead: { sessionId: 'lead', cwd: fx.stateDir },
      members: [fx.member],
    })
    expect(status.target).toBeNull()
    expect(status.worktrees[0]).toMatchObject({ ahead: 1, behind: 0, merged: false, conflicts: null })
  }, 20_000)
})

describe('mergeMemberWorktree', () => {
  it('merges the member branch with --no-ff, returns the new head and diff summary, and is idempotent', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'one\ntwo\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'feat: b'])

    const result = await mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member })
    const newHead = git(fx.repo, ['rev-parse', 'HEAD'])
    expect(result).toMatchObject({
      merged: true,
      alreadyMerged: false,
      memberId: 'abcdef01',
      branch: fx.wt.branch,
      targetBranch: 'main',
      headSha: newHead,
      files: 1,
      insertions: 2,
      deletions: 0,
    })
    expect(result.committedFiles).toBeUndefined()
    expect(newHead).not.toBe(fx.initHead)
    expect(git(fx.repo, ['log', '-1', '--pretty=%s'])).toBe(`Merge team branch ${fx.wt.branch} into main`)
    // A real merge commit (two parents).
    expect(git(fx.repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toHaveLength(3)
    expect(existsSync(join(fx.repo, 'b.txt'))).toBe(true)

    // Repeating the merge is a no-op success.
    const again = await mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member })
    expect(again).toMatchObject({
      merged: false, alreadyMerged: true, headSha: newHead, files: 0, insertions: 0, deletions: 0,
    })
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(newHead)

    // Already merged stays an idempotent no-op even when the lead workspace
    // has since become dirty (only a real merge requires a clean target).
    writeFile(fx.repo, 'lead-dirty.txt', 'uncommitted\n')
    const afterDirty = await mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member })
    expect(afterDirty).toMatchObject({ merged: false, alreadyMerged: true, headSha: newHead })
    expect(existsSync(join(fx.repo, 'lead-dirty.txt'))).toBe(true)
  }, 20_000)

  it('aborts a conflicting merge, lists the conflict files and leaves the lead workspace unchanged', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'member side\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'member b'])
    writeFile(fx.repo, 'b.txt', 'lead side\n')
    git(fx.repo, ['add', '-A'])
    git(fx.repo, ['commit', '-q', '-m', 'lead b'])
    const before = git(fx.repo, ['rev-parse', 'HEAD'])

    const err = await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member }),
      'TEAM_WORKTREE_CONFLICT',
      409,
    )
    expect(err.message).toContain('b.txt')
    expect(err.message).toContain('aborted')
    expect(err.message).toContain('unchanged')
    expect(err.body).toMatchObject({ code: 'TEAM_WORKTREE_CONFLICT', conflicts: ['b.txt'], abortFailed: false })
    // The lead workspace and HEAD are unchanged and no merge is in progress.
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(before)
    expect(git(fx.repo, ['status', '--porcelain'])).toBe('')
    expect(existsSync(join(fx.repo, '.git', 'MERGE_HEAD'))).toBe(false)
  }, 20_000)

  it('refuses dirty member work unless commitUncommitted commits it first, then merges with committedFiles', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'committed\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])
    // Uncommitted: 1 edit + 1 untracked.
    writeFile(wtDir, 'b.txt', 'committed\ndirty\n')
    writeFile(wtDir, 'dirty.txt', 'untracked\n')
    const branchBefore = git(fx.repo, ['rev-parse', `refs/heads/${fx.wt.branch}`])

    const err = await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member }),
      'TEAM_WORKTREE_DIRTY',
      409,
    )
    expect(err.message).toContain('b.txt')
    expect(err.message).toContain('dirty.txt')
    expect(git(fx.repo, ['rev-parse', `refs/heads/${fx.wt.branch}`])).toBe(branchBefore)
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(fx.initHead)

    const result = await mergeMemberWorktree({
      stateDir: fx.stateDir,
      lead: fx.lead,
      member: fx.member,
      commitUncommitted: true,
      message: 'custom auto-commit',
    })
    expect(result).toMatchObject({ merged: true, alreadyMerged: false, committedFiles: 2, files: 2 })
    expect(git(fx.repo, ['log', '-1', '--pretty=%s', fx.wt.branch])).toBe('custom auto-commit')
    expect(git(fx.repo, ['status', '--porcelain'])).toBe('')
    expect(existsSync(join(fx.repo, 'dirty.txt'))).toBe(true)
    expect(git(wtDir, ['status', '--porcelain'])).toBe('')
  }, 20_000)

  it('uses the default auto-commit message and merges a branch whose worktree directory is gone', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'only-dirty\n')
    rmSync(wtDir, { recursive: true, force: true })
    // Branch still points at base: nothing to merge.
    await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member }),
      'TEAM_WORKTREE_EMPTY',
      409,
    )

    // A second member with a committed change but removed worktree dir merges
    // fine from the branch alone.
    const prov2 = await provisionWorktree(fx.stateDir, 'abcdef02', fx.repo, {
      baseCwd: fx.repo,
      baseSha: fx.initHead,
    })
    writeFile(prov2.worktreePath, 'c.txt', 'two\n')
    git(prov2.worktreePath, ['add', '-A'])
    git(prov2.worktreePath, ['commit', '-q', '-m', 'member two'])
    rmSync(prov2.worktreePath, { recursive: true, force: true })
    const member2: TeamWorktreeMemberInput = {
      id: 'abcdef02',
      name: 'dev2',
      cwd: prov2.worktreePath,
      worktree: { mainRepoPath: fx.repo, branch: prov2.branch, baseSha: prov2.baseSha, path: prov2.worktreePath },
      busy: false,
    }
    const result = await mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: member2 })
    expect(result).toMatchObject({ merged: true, memberId: 'abcdef02', files: 1 })
    expect(existsSync(join(fx.repo, 'c.txt'))).toBe(true)

    // Default commit message path: a fresh dirty member.
    const prov3 = await provisionWorktree(fx.stateDir, 'abcdef03', fx.repo, {
      baseCwd: fx.repo,
      baseSha: git(fx.repo, ['rev-parse', 'HEAD']),
    })
    writeFile(prov3.worktreePath, 'd.txt', 'three\n')
    const member3: TeamWorktreeMemberInput = {
      id: 'abcdef03',
      name: 'dev3',
      cwd: prov3.worktreePath,
      worktree: { mainRepoPath: fx.repo, branch: prov3.branch, baseSha: prov3.baseSha, path: prov3.worktreePath },
      busy: false,
    }
    const merged3 = await mergeMemberWorktree({
      stateDir: fx.stateDir, lead: fx.lead, member: member3, commitUncommitted: true,
    })
    expect(merged3).toMatchObject({ merged: true, committedFiles: 1 })
    expect(git(fx.repo, ['log', '-1', '--pretty=%s', prov3.branch])).toBe('team: dev3 worktree')
  }, 30_000)

  it('refuses dirty/detached targets, cross-repo worktrees, busy members, missing branches and invalid input', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'x\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])

    // Busy member (flag and live probe).
    await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: { ...fx.member, busy: true } }),
      'TEAM_WORKTREE_BUSY', 409,
    )
    await expectTeamError(
      mergeMemberWorktree({
        stateDir: fx.stateDir,
        lead: fx.lead,
        member: { ...fx.member, isBusy: () => true },
      }),
      'TEAM_WORKTREE_BUSY', 409,
    )

    // Member without worktree info.
    await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: { ...fx.member, worktree: undefined } }),
      'TEAM_WORKTREE_UNAVAILABLE', 409,
    )

    // Invalid message / commitUncommitted. The message ceiling is UTF-8 bytes:
    // a multi-byte string under the character count but over the byte budget
    // must be rejected before anything is staged.
    await expectTeamError(
      mergeMemberWorktree({
        stateDir: fx.stateDir, lead: fx.lead, member: fx.member,
        message: 'x'.repeat(TEAM_WORKTREE_MESSAGE_MAX + 1),
      }),
      'TEAM_WORKTREE_INVALID', 400,
    )
    await expectTeamError(
      mergeMemberWorktree({
        stateDir: fx.stateDir, lead: fx.lead, member: fx.member,
        message: '汉'.repeat(Math.floor(TEAM_WORKTREE_MESSAGE_MAX / 3) + 1),
      }),
      'TEAM_WORKTREE_INVALID', 400,
    )
    await expectTeamError(
      mergeMemberWorktree({
        stateDir: fx.stateDir, lead: fx.lead, member: fx.member,
        commitUncommitted: 'yes' as never,
      }),
      'TEAM_WORKTREE_INVALID', 400,
    )

    // Dirty target.
    writeFile(fx.repo, 'lead-dirty.txt', 'uncommitted\n')
    await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member }),
      'TEAM_WORKTREE_TARGET_DIRTY', 409,
    )
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(fx.initHead)
    rmSync(join(fx.repo, 'lead-dirty.txt'))

    // Detached target.
    git(fx.repo, ['checkout', '-q', '--detach'])
    await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member }),
      'TEAM_WORKTREE_TARGET_DETACHED', 409,
    )
    git(fx.repo, ['checkout', '-q', 'main'])

    // Cross-repo target.
    const otherRepo = await makeRepo()
    await expectTeamError(
      mergeMemberWorktree({
        stateDir: fx.stateDir, lead: { sessionId: 'lead', cwd: otherRepo }, member: fx.member,
      }),
      'TEAM_WORKTREE_UNAVAILABLE', 409,
    )

    // Missing branch (remove the worktree so git lets the branch go).
    rmSync(wtDir, { recursive: true, force: true })
    git(fx.repo, ['worktree', 'prune'])
    git(fx.repo, ['branch', '-D', fx.wt.branch])
    await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member }),
      'TEAM_WORKTREE_UNAVAILABLE', 409,
    )
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(fx.initHead)
  }, 30_000)

  it('targets the lead active worktree path instead of the launch cwd', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'x\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])
    const prov = await provisionWorktree(fx.stateDir, 'lead-wt', fx.repo, {
      baseCwd: fx.repo,
      baseSha: fx.initHead,
    })
    const lead = { sessionId: 'lead', cwd: fx.repo, activeWorktreePath: prov.worktreePath }

    const status = await inspectTeamWorktrees({ stateDir: fx.stateDir, lead, members: [fx.member] })
    expect(status.target).toMatchObject({ cwd: prov.worktreePath, branch: prov.branch, headSha: fx.initHead })

    const result = await mergeMemberWorktree({ stateDir: fx.stateDir, lead, member: fx.member })
    expect(result).toMatchObject({ merged: true, targetBranch: prov.branch })
    expect(existsSync(join(prov.worktreePath, 'b.txt'))).toBe(true)
    // The main checkout was untouched.
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(fx.initHead)
    expect(existsSync(join(fx.repo, 'b.txt'))).toBe(false)
  }, 30_000)
})

describe('discardMemberWorktree', () => {
  it('requires confirm: true and refuses a busy member or non-isolated member', async () => {
    const fx = await setupWorktreeMember()
    await expectTeamError(
      discardMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member, confirm: false }),
      'TEAM_WORKTREE_CONFIRM_REQUIRED', 400,
    )
    await expectTeamError(
      discardMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member, confirm: 'yes' as never }),
      'TEAM_WORKTREE_CONFIRM_REQUIRED', 400,
    )
    await expectTeamError(
      discardMemberWorktree({
        stateDir: fx.stateDir, lead: fx.lead, member: { ...fx.member, busy: true }, confirm: true,
      }),
      'TEAM_WORKTREE_BUSY', 409,
    )
    await expectTeamError(
      discardMemberWorktree({
        stateDir: fx.stateDir, lead: fx.lead, member: { ...fx.member, worktree: undefined }, confirm: true,
      }),
      'TEAM_WORKTREE_UNAVAILABLE', 409,
    )
    expect(existsSync(fx.wt.path!)).toBe(true)
  }, 20_000)

  it('discards an unmerged branch: sleeps, removes worktree + branch, reports lost commits/dirty files and repoints', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'x\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'unmerged work'])
    writeFile(wtDir, 'dirty.txt', 'not committed\n')
    const sleepIfLiveIdle = vi.fn(async () => {})
    const repointToShared = vi.fn(async (cwd: string) => cwd)

    const result = await discardMemberWorktree({
      stateDir: fx.stateDir,
      lead: fx.lead,
      member: fx.member,
      confirm: true,
      sleepIfLiveIdle,
      repointToShared,
    })
    expect(sleepIfLiveIdle).toHaveBeenCalledTimes(1)
    expect(repointToShared).toHaveBeenCalledWith(fx.repo)
    expect(result).toEqual({
      memberId: 'abcdef01',
      branch: fx.wt.branch,
      branchDeleted: true,
      worktreeRemoved: true,
      merged: false,
      discardedCommits: 1,
      discardedDirtyFiles: 1,
      cwd: fx.repo,
    })
    expect(existsSync(wtDir)).toBe(false)
    expect(git(fx.repo, ['branch', '--list', fx.wt.branch])).toBe('')
    // The lead workspace is untouched.
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(fx.initHead)
    expect(git(fx.repo, ['status', '--porcelain'])).toBe('')
  }, 20_000)

  it('cleans up an already-merged branch without counting discarded commits', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'x\n')
    git(wtDir, ['add', '-A'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])
    await mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member })

    const result = await discardMemberWorktree({
      stateDir: fx.stateDir,
      lead: fx.lead,
      member: fx.member,
      confirm: true,
    })
    expect(result).toMatchObject({
      branchDeleted: true,
      worktreeRemoved: true,
      merged: true,
      discardedCommits: 0,
      discardedDirtyFiles: 0,
      cwd: fx.repo,
    })
    expect(existsSync(wtDir)).toBe(false)
    expect(git(fx.repo, ['branch', '--list', fx.wt.branch])).toBe('')
    // The merged work survives in main.
    expect(existsSync(join(fx.repo, 'b.txt'))).toBe(true)
  }, 20_000)

  it('tolerates an already-missing worktree directory and branch', async () => {
    const fx = await setupWorktreeMember()
    rmSync(fx.wt.path!, { recursive: true, force: true })
    git(fx.repo, ['worktree', 'prune'])
    git(fx.repo, ['branch', '-D', fx.wt.branch])

    const result = await discardMemberWorktree({
      stateDir: fx.stateDir,
      lead: fx.lead,
      member: fx.member,
      confirm: true,
      repointToShared: async () => null,
    })
    expect(result).toEqual({
      memberId: 'abcdef01',
      branch: fx.wt.branch,
      branchDeleted: false,
      worktreeRemoved: false,
      merged: false,
      discardedCommits: 0,
      discardedDirtyFiles: 0,
      cwd: null,
    })
  }, 20_000)

  it('maps a busy member surfaced while sleeping to TEAM_WORKTREE_BUSY without touching the worktree', async () => {
    const fx = await setupWorktreeMember()
    await expectTeamError(
      discardMemberWorktree({
        stateDir: fx.stateDir,
        lead: fx.lead,
        member: fx.member,
        confirm: true,
        sleepIfLiveIdle: async () => { throw new TeamError('TEAM_MEMBER_NOT_IDLE', 'not idle', 409) },
      }),
      'TEAM_WORKTREE_BUSY', 409,
    )
    expect(existsSync(fx.wt.path!)).toBe(true)
    expect(git(fx.repo, ['branch', '--list', fx.wt.branch])).toContain(fx.wt.branch)
  }, 20_000)

  it('refuses to remove a directory outside the managed worktrees root that is not a registered worktree', async () => {
    const fx = await setupWorktreeMember()
    const outside = await mkdtempUnderTmp('crw-outside-')
    writeFileSync(join(outside, 'precious.txt'), 'keep\n')
    const member: TeamWorktreeMemberInput = {
      ...fx.member,
      cwd: outside,
      worktree: { ...fx.wt, path: outside },
    }
    const err = await expectTeamError(
      discardMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member, confirm: true }),
      'TEAM_WORKTREE_UNAVAILABLE', 409,
    )
    expect(err.message).toContain('unmanaged directory')
    expect(existsSync(join(outside, 'precious.txt'))).toBe(true)
    // The real member branch was not deleted either.
    expect(git(fx.repo, ['branch', '--list', fx.wt.branch])).toContain(fx.wt.branch)
  }, 20_000)

  it('allows removing a registered linked worktree whose path lives outside the state dir root', async () => {
    const fx = await setupWorktreeMember()
    const outsideWt = await mkdtempUnderTmp('crw-outside-wt-')
    rmSync(outsideWt, { recursive: true, force: true })
    const branch = 'crw/abcdef02'
    git(fx.repo, ['worktree', 'add', '-q', '-b', branch, outsideWt, fx.initHead])
    const wt: WorktreeInfo & { path: string } = {
      mainRepoPath: fx.repo, branch, baseSha: fx.initHead, path: outsideWt,
    }
    const member: TeamWorktreeMemberInput = { id: 'abcdef02', name: 'dev2', cwd: outsideWt, worktree: wt, busy: false }
    const result = await discardMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member, confirm: true })
    expect(result).toMatchObject({ memberId: 'abcdef02', branch, branchDeleted: true, worktreeRemoved: true })
    expect(existsSync(outsideWt)).toBe(false)
    expect(git(fx.repo, ['branch', '--list', branch])).toBe('')
  }, 20_000)

  it('rejects non-managed branch names for merge and discard without touching git', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'x\n')
    git(wtDir, ['add', 'b.txt'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])
    for (const branch of ['main', 'feature/abc', 'crw/ABCDEF12', 'crw/short', 'crw/abcdef02']) {
      const member: TeamWorktreeMemberInput = { ...fx.member, worktree: { ...fx.wt, branch } }
      await expectTeamError(
        mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member }),
        'TEAM_WORKTREE_UNAVAILABLE', 409,
      )
      await expectTeamError(
        discardMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member, confirm: true }),
        'TEAM_WORKTREE_UNAVAILABLE', 409,
      )
    }
    expect(existsSync(wtDir)).toBe(true)
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(fx.initHead)
    expect(git(fx.repo, ['branch', '--list', fx.wt.branch])).toContain(fx.wt.branch)
  }, 20_000)

  it('refuses to discard a worktree from a different repository than the lead workspace', async () => {
    const fx = await setupWorktreeMember()
    const otherRepo = await makeRepo()
    const prov = await provisionWorktree(fx.stateDir, 'abcdef04', otherRepo, {
      baseCwd: otherRepo,
      baseSha: git(otherRepo, ['rev-parse', 'HEAD']),
    })
    const member: TeamWorktreeMemberInput = {
      id: 'abcdef04',
      name: 'dev4',
      cwd: prov.worktreePath,
      worktree: {
        mainRepoPath: otherRepo,
        branch: prov.branch,
        baseSha: prov.baseSha,
        path: prov.worktreePath,
      },
      busy: false,
    }
    const err = await expectTeamError(
      discardMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member, confirm: true }),
      'TEAM_WORKTREE_UNAVAILABLE', 409,
    )
    expect(err.message).toContain('different repository')
    expect(existsSync(prov.worktreePath)).toBe(true)
    expect(git(otherRepo, ['branch', '--list', prov.branch])).toContain(prov.branch)
  }, 20_000)

  it('refuses to discard a branch the lead workspace currently has checked out', async () => {
    const fx = await setupWorktreeMember()
    const branch = 'crw/deadbeef'
    git(fx.repo, ['checkout', '-q', '-b', branch])
    const member: TeamWorktreeMemberInput = {
      id: 'deadbeef',
      name: 'ghost',
      worktree: {
        mainRepoPath: fx.repo,
        branch,
        baseSha: fx.initHead,
        path: join(fx.stateDir, 'worktrees', 'deadbeef'),
      },
      busy: false,
    }
    const err = await expectTeamError(
      discardMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member, confirm: true }),
      'TEAM_WORKTREE_UNAVAILABLE', 409,
    )
    expect(err.message).toContain('checked out')
    expect(git(fx.repo, ['symbolic-ref', '--short', 'HEAD'])).toBe(branch)
    expect(git(fx.repo, ['branch', '--list', branch])).toContain(branch)
  }, 20_000)

  it('resolves the lead workspace inside the queue for discard (shared cwd comes from resolveLead)', async () => {
    const fx = await setupWorktreeMember()
    const otherRepo = await makeRepo()
    const repoint = vi.fn(async (cwd: string) => cwd)
    const result = await discardMemberWorktree({
      stateDir: fx.stateDir,
      lead: { sessionId: 'lead', cwd: otherRepo },
      member: fx.member,
      confirm: true,
      resolveLead: () => fx.lead,
      repointToShared: repoint,
    })
    expect(repoint).toHaveBeenCalledWith(fx.repo)
    expect(result.cwd).toBe(fx.repo)
  }, 20_000)
})

describe('merge failure classification and fresh lead resolution', () => {
  it('classifies a rejecting pre-merge-commit hook as UNAVAILABLE (not CONFLICT) and aborts cleanly', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'x\n')
    git(wtDir, ['add', 'b.txt'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])
    // A non-conflicting advance on main so the merge actually runs.
    writeFile(fx.repo, 'lead.txt', 'lead\n')
    git(fx.repo, ['add', 'lead.txt'])
    git(fx.repo, ['commit', '-q', '-m', 'lead'])
    const before = git(fx.repo, ['rev-parse', 'HEAD'])
    const hookDir = join(fx.repo, '.git', 'hooks')
    mkdirSync(hookDir, { recursive: true })
    const hook = join(hookDir, 'pre-merge-commit')
    writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n')
    try { chmodSync(hook, 0o755) } catch { /* Windows runs hooks by shebang */ }

    const err = await expectTeamError(
      mergeMemberWorktree({ stateDir: fx.stateDir, lead: fx.lead, member: fx.member }),
      'TEAM_WORKTREE_UNAVAILABLE', 409,
    )
    expect(err.message).toContain('hook says no')
    expect(err.message).not.toContain('conflicts')
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(before)
    expect(existsSync(join(fx.repo, '.git', 'MERGE_HEAD'))).toBe(false)
    expect(git(fx.repo, ['status', '--porcelain'])).toBe('')
  }, 20_000)

  it('uses resolveLead inside the queue: a stale lead snapshot does not decide where the merge lands', async () => {
    const fx = await setupWorktreeMember()
    const wtDir = fx.wt.path!
    writeFile(wtDir, 'b.txt', 'x\n')
    git(wtDir, ['add', 'b.txt'])
    git(wtDir, ['commit', '-q', '-m', 'feat'])
    // The lead entered its own worktree after the caller snapshotted it: the
    // stale snapshot says the main repo (no active worktree), resolveLead
    // reports the current active EnterWorktree path.
    const prov = await provisionWorktree(fx.stateDir, 'lead-wt', fx.repo, {
      baseCwd: fx.repo,
      baseSha: fx.initHead,
    })
    const result = await mergeMemberWorktree({
      stateDir: fx.stateDir,
      lead: fx.lead,
      member: fx.member,
      resolveLead: () => ({ sessionId: 'lead', cwd: fx.repo, activeWorktreePath: prov.worktreePath }),
    })
    expect(result).toMatchObject({ merged: true, targetBranch: prov.branch })
    expect(existsSync(join(prov.worktreePath, 'b.txt'))).toBe(true)
    expect(existsSync(join(fx.repo, 'b.txt'))).toBe(false)
    expect(git(fx.repo, ['rev-parse', 'HEAD'])).toBe(fx.initHead)
  }, 20_000)
})

describe('git queue key parity', () => {
  it('matches probeRepo.gitCommonDir to resolve(getGitCommonDir) for the main repo and a linked worktree', async () => {
    const fx = await setupWorktreeMember()
    // Canonical (non-8.3) spellings: on Windows the temp dir is often reached
    // through an 8.3 short alias, where a relative `.git` resolved against the
    // short cwd differs textually from git's `--path-format=absolute` output.
    // Real session cwds are canonical, so that is the form queue keys share.
    const paths = [realpathSync.native(fx.repo), realpathSync.native(fx.wt.path!)]
    for (const cwd of paths) {
      const probe = await probeRepo(cwd)
      expect(probe).not.toBeNull()
      expect(probe!.gitCommonDir).toBe(resolve(await getGitCommonDir(cwd)))
    }
    const leadKey = (await probeRepo(paths[0]!))!.gitCommonDir
    const worktreeKey = (await probeRepo(paths[1]!))!.gitCommonDir
    expect(worktreeKey).toBe(leadKey)
  }, 20_000)
})
