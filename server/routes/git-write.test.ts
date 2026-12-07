import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildGitWriteRouter } from './git-write.js'
import type { SessionManager } from '../session-manager.js'

let repo: string

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
}

function manager(): SessionManager {
  return {
    get: (id: string) => (id === 's1' ? { id: 's1', cwd: repo } : undefined),
    broadcastGitStatusChanged: vi.fn(),
  } as unknown as SessionManager
}

function app() {
  return buildGitWriteRouter(manager())
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'crw-git-route-'))
  git(['init', '--quiet'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git(['add', 'a.txt'])
  git(['commit', '--quiet', '-m', 'init'])
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
})

afterEach(() => {
  try {
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    // Windows can keep a transient handle on the temp repo; the OS cleans it.
  }
})

describe('session-scoped git write routes', () => {
  it('reads status through the session id (no cwd query)', async () => {
    const res = await app().request('/sessions/s1/git/status')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ isRepo: true })
  })

  it('requires path for a file diff', async () => {
    const res = await app().request('/sessions/s1/git/diff')
    expect(res.status).toBe(400)
  })

  it('stages paths and returns the refreshed status', async () => {
    const res = await app().request('/sessions/s1/git/stage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: ['a.txt'] }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: { isRepo: true } })
    expect(git(['diff', '--cached', '--name-only']).trim()).toBe('a.txt')
  })

  it('refuses a destructive op without confirm:true', async () => {
    const res = await app().request('/sessions/s1/git/discard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: ['a.txt'] }),
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('confirm')
    // The file still has its uncommitted change.
    expect(git(['diff', '--name-only']).trim()).toBe('a.txt')
  })

  it('rejects an empty commit message in the service layer', async () => {
    const res = await app().request('/sessions/s1/git/commit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '   ' }),
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('must not be empty')
  })

  it('rejects unknown sessions with 404', async () => {
    const res = await app().request('/sessions/nope/git/status')
    expect(res.status).toBe(404)
  })

  it('serves the GitPanel data path with the git-tools tool server disabled', async () => {
    // Phase F independence: the GitPanel drives these session-scoped HTTP
    // routes directly. The manager stub below exposes no tool-server registry
    // at all — the state a session is in when the git-tools plugin is disabled
    // or uninstalled — so this read+write pair must still work.
    const read = await app().request('/sessions/s1/git/status')
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ isRepo: true })

    const write = await fetchStage()
    expect(write.status).toBe(200)
    expect(git(['diff', '--cached', '--name-only']).trim()).toBe('a.txt')
  })

  async function fetchStage() {
    return app().request('/sessions/s1/git/stage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: ['a.txt'] }),
    })
  }
})
