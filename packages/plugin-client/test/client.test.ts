import { describe, expect, it, vi } from 'vitest'
import {
  createGitClient,
  GitClientError,
  isGitSnapshotFrame,
  watchGitSnapshots,
  type GitSnapshotFrame,
} from '../src/index.js'

interface Call {
  url: string
  init?: RequestInit
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response): {
  fetch: typeof globalThis.fetch
  calls: Call[]
} {
  const calls: Call[] = []
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    return handler(url, init)
  })
  return { fetch: mock as unknown as typeof globalThis.fetch, calls }
}

describe('createGitClient', () => {
  it('binds every read to the session-scoped canonical route', async () => {
    const { fetch, calls } = stubFetch(() => json({ isRepo: false }))
    const git = createGitClient({ sessionId: 's 1', fetch })

    await expect(git.status()).resolves.toEqual({ isRepo: false })
    expect(calls[0]?.url).toBe('/api/sessions/s%201/git/status')
  })

  it('encodes diff / log / range query parameters', async () => {
    const { fetch, calls } = stubFetch((url) => {
      if (url.includes('/log')) return json({ commits: [] })
      if (url.includes('/diff-range')) return json({ from: 'a', to: 'b', files: [] })
      return json({ path: 'x', staged: true, truncated: false, totalLines: 0, text: '', isBinary: false })
    })
    const git = createGitClient({ sessionId: 's1', fetch })

    await git.diff({ path: 'src/a b.ts', staged: true, full: true })
    await git.log({ limit: 5 })
    await git.diffRange({ from: 'main', to: 'worktree-x', mergeBase: true })

    expect(calls[0]?.url).toBe('/api/sessions/s1/git/diff?path=src%2Fa+b.ts&staged=1&full=1')
    expect(calls[1]?.url).toBe('/api/sessions/s1/git/log?limit=5')
    expect(calls[2]?.url).toBe('/api/sessions/s1/git/diff-range?from=main&to=worktree-x&mode=mergeBase')
  })

  it('unwraps the list envelopes to plain values', async () => {
    const { fetch } = stubFetch((url) => {
      if (url.includes('/branch-exists')) return json({ exists: true })
      if (url.includes('/branches'))
        return json({ branches: [{ name: 'main', current: true, upstream: null }] })
      if (url.includes('/stashes'))
        return json({ stashes: [{ index: 0, ref: 'stash@{0}', message: 'wip', date: 0 }] })
      if (url.includes('/worktrees')) {
        return json({ worktrees: [{ path: '/repo', branch: 'main', locked: false, lockMessage: null }] })
      }
      return json({ commits: [{ hash: 'h', shortHash: 'h', author: 'a', date: 0, subject: 's' }] })
    })
    const git = createGitClient({ sessionId: 's1', fetch })

    await expect(git.branches()).resolves.toEqual([{ name: 'main', current: true, upstream: null }])
    await expect(git.branchExists({ name: 'main' })).resolves.toBe(true)
    await expect(git.stashes()).resolves.toHaveLength(1)
    await expect(git.worktrees()).resolves.toHaveLength(1)
    await expect(git.log()).resolves.toHaveLength(1)
  })

  it('posts JSON bodies and sends an empty object for parameterless writes', async () => {
    const { fetch, calls } = stubFetch(() => json({ status: { isRepo: true } }))
    const git = createGitClient({ sessionId: 's1', fetch })

    await git.stage({ paths: ['a.ts'] })
    await git.commitMessage()

    const stage = calls[0]!
    expect(stage.init?.method).toBe('POST')
    expect(stage.init?.body).toBe('{"paths":["a.ts"]}')
    expect((stage.init?.headers as Headers).get('Content-Type')).toBe('application/json')
    expect(calls[1]?.init?.body).toBe('{}')
  })

  it('surfaces a structured server error as GitClientError', async () => {
    const { fetch } = stubFetch(() =>
      json({ error: { code: 'confirm-required', message: 'confirm required', operation: 'discard' } }, 409),
    )
    const git = createGitClient({ sessionId: 's1', fetch })

    const error = await git.discard({ paths: ['a.ts'] }).catch((err: unknown) => err)
    expect(error).toBeInstanceOf(GitClientError)
    expect(error).toMatchObject({
      status: 409,
      code: 'confirm-required',
      operation: 'discard',
      message: 'confirm required',
    })
  })

  it('surfaces a legacy string error body', async () => {
    const { fetch } = stubFetch(() => json({ error: 'not a git repository' }, 400))
    const git = createGitClient({ sessionId: 's1', fetch })

    await expect(git.status()).rejects.toThrow('not a git repository')
    await expect(git.status()).rejects.toMatchObject({ status: 400, body: { error: 'not a git repository' } })
  })
})

describe('snapshot bridge', () => {
  const frame: GitSnapshotFrame = {
    kind: 'git-snapshot',
    sessionId: 's1',
    cwd: '/repo',
    repoRoot: '/repo',
    status: { isRepo: false },
    branches: [],
    stashes: [],
  }

  it('forwards the host service and returns its unsubscribe', () => {
    const stop = vi.fn()
    const listener = vi.fn()
    const unsubscribe = watchGitSnapshots(
      {
        watchGitSnapshot: (push) => {
          push(frame)
          return stop
        },
      },
      listener,
    )

    expect(listener).toHaveBeenCalledWith(frame)
    unsubscribe()
    expect(stop).toHaveBeenCalledOnce()
  })

  it('degrades to a no-op when the host has no frame channel', () => {
    const listener = vi.fn()
    const unsubscribe = watchGitSnapshots(undefined, listener)
    expect(() => unsubscribe()).not.toThrow()
    expect(listener).not.toHaveBeenCalled()
  })

  it('recognizes the frame discriminator', () => {
    expect(isGitSnapshotFrame(frame)).toBe(true)
    expect(isGitSnapshotFrame({ kind: 'other' })).toBe(false)
    expect(isGitSnapshotFrame(null)).toBe(false)
  })
})
