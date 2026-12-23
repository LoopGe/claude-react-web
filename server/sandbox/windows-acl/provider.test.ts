// server/sandbox/windows-acl/provider.test.ts
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWindowsAclProvider } from './provider.js'
import { canonicalSandboxPath } from './paths.js'

let dir: string
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

describe.runIf(process.platform === 'win32')('createWindowsAclProvider', () => {
  it('builds the out-of-process runner argv with the workspace and temp root', async () => {
    dir = mkdtempSync(join(tmpdir(), 'acl-provider-'))
    const entry = join(dir, 'sandbox-runner.mjs')
    writeFileSync(entry, '')
    const tempRoot = join(dir, 'temp')
    const provider = createWindowsAclProvider({ runnerEntry: entry, tempRoot })!
    const confined = await provider.confine(['cmd.exe', '/d', '/c', 'echo hi'], {
      mode: 'workspace-write',
      workspaceRoot: dir,
      writableRoots: [join(dir, 'shared')],
      sessionId: 's1',
    })
    expect(provider.backend).toBe('windows-acl')
    expect(provider.enforcement).toBe('partial')
    // The exact execArgv shape varies by host; assert the runner contract instead.
    const at = confined.argv.indexOf(entry)
    expect(at).toBeGreaterThan(0)
    expect(confined.argv.slice(at + 1)).toEqual([
      '--workspace', canonicalSandboxPath(dir),
      '--temp', canonicalSandboxPath(tempRoot),
      '--mode', 'workspace-write',
      '--', 'cmd.exe', '/d', '/c', 'echo hi',
    ])
    expect(confined.env).toBe(process.env)
    expect(confined.enforcement).toBe('partial')
    expect(confined.denialSignatures).toContain('access is denied')
    expect(confined.runnerFailure).toEqual({ exitCodes: [127], stderrPrefix: 'windows-acl-run:' })
    expect(existsSync(tempRoot)).toBe(true)
  })

  it('fails closed when no runner entry exists', async () => {
    dir = mkdtempSync(join(tmpdir(), 'acl-provider-'))
    const provider = createWindowsAclProvider({ runnerEntry: join(dir, 'missing.mjs'), tempRoot: join(dir, 'temp') })!
    // The explicit entry is returned even when missing; the child spawn fails
    // before the command runs, and the tool surfaces SANDBOX_UNAVAILABLE.
    const confined = await provider.confine(['cmd.exe', '/d', '/c', 'echo hi'], {
      mode: 'workspace-write', workspaceRoot: dir, writableRoots: [], sessionId: 's1',
    })
    expect(confined.argv).toContain(join(dir, 'missing.mjs'))
  })

  it('builds a direct argv for the native runner executable', async () => {
    dir = mkdtempSync(join(tmpdir(), 'acl-provider-'))
    const entry = join(dir, 'crw-sandbox-runner.exe')
    writeFileSync(entry, '')
    const tempRoot = join(dir, 'temp')
    const provider = createWindowsAclProvider({ runnerEntry: entry, tempRoot })!
    const confined = await provider.confine(['cmd.exe', '/d', '/c', 'echo hi'], {
      mode: 'workspace-write',
      workspaceRoot: dir,
      writableRoots: [join(dir, 'shared')],
      sessionId: 's1',
    })
    expect(confined.argv).toEqual([
      entry,
      '--workspace', canonicalSandboxPath(dir),
      '--temp', canonicalSandboxPath(tempRoot),
      '--mode', 'workspace-write',
      '--', 'cmd.exe', '/d', '/c', 'echo hi',
    ])
    expect(confined.env).toBe(process.env)
    expect(confined.enforcement).toBe('partial')
    expect(confined.denialSignatures).toContain('access is denied')
    expect(confined.runnerFailure).toEqual({ exitCodes: [127], stderrPrefix: 'windows-acl-run:' })
  })

  it('ignores additional writable roots for the Windows process backend', async () => {
    dir = mkdtempSync(join(tmpdir(), 'acl-provider-'))
    const provider = createWindowsAclProvider({ runnerEntry: join(dir, 'r.mjs'), tempRoot: join(dir, 'temp') })!
    const confined = await provider.confine(['cmd.exe'], {
      mode: 'workspace-write', workspaceRoot: dir, writableRoots: [join(dir, 'shared')], sessionId: 's1',
    })
    expect(confined.argv).not.toContain(join(dir, 'shared'))
  })
})