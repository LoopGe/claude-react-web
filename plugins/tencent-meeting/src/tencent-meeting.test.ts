import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { extractNpmTarball, TMEET_INTEGRITY } from './tmeet-cli.js'
import { activate, parseTmeetStatus, TMEET_SKILLS } from './service.js'
import { buildTarGz } from '../../../server/__test-utils__/upstream-tar.js'

function loadPlugin() {
  const dataDir = mkdtempSync(join(tmpdir(), 'tmeet-plugin-'))
  let cli: any
  let source: any
  let refresh = vi.fn()
  let skillReady = false
  const ctx = {
    pluginId: 'tencent-meeting.claude-react-web',
    dataDir,
    log: { warn: vi.fn() },
    upstreamSkills: {
      register() {
        return {
          installed: () => skillReady,
          install: async () => { skillReady = true },
          entrySkill: () => skillReady
            ? {
                scope: 'plugin', name: 'tencent-meeting', description: 'Tencent Meeting',
                path: '/entry/SKILL.md', relativePath: '/entry/SKILL.md', readOnly: true, valid: true, errors: [],
                baseDir: '/cache/skills',
              }
            : null,
          dispose() {},
        }
      },
    },
    contributions: {
      register(familyId: string, registered: any) {
        expect(familyId).toBe('skills')
        source = registered
        return { dispose() {} }
      },
      refresh,
    },
    cliAccounts: {
      register(registered: any) {
        cli = registered
        return { snapshot: () => registered.account, publish() {}, refresh: async () => {}, dispose() {} }
      },
    },
  }
  activate(ctx)
  return { dataDir, cli, source, markReady: () => { skillReady = true } }
}

describe('Tencent Meeting connector plugin', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('extracts npm package files safely and pins package/guide digests', () => {
    const files = extractNpmTarball(buildTarGz([
      { path: 'package/', type: '5' },
      { path: 'package/dist/tmeet-Linux-x86_64', content: 'binary' },
    ]))
    expect(files.get('dist/tmeet-Linux-x86_64')?.toString()).toBe('binary')
    expect(() => extractNpmTarball(buildTarGz([
      { path: 'package/../evil', content: 'x' },
    ]))).toThrow(/unsafe tar path/)
    expect(TMEET_INTEGRITY.startsWith('sha512-')).toBe(true)
    expect(TMEET_SKILLS.repository).toBe('TencentCloud/tencentmeeting-cli')
  })

  it('parses tmeet auth status text', () => {
    expect(parseTmeetStatus('Not logged in.\n')).toEqual({ state: 'signed-out' })
    expect(parseTmeetStatus('Logged in\n  RefreshToken: expired\n')).toEqual({ state: 'signed-out' })
    expect(parseTmeetStatus('Logged in\n  UserName: Ada\n')).toEqual({ state: 'connected', userName: 'Ada' })
    expect(parseTmeetStatus('Logged in\n')).toEqual({ state: 'connected' })
    expect(parseTmeetStatus('something else')).toBeNull()
  })

  it('registers the CLI account, pinned guide set, and skill contribution source', () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    expect(plugin.cli.name).toBe('tencent-meeting')
    expect(plugin.cli.operations()).toEqual(['check', 'sign-in', 'sign-out'])
    expect(plugin.cli.authorizationHosts).toEqual(['meeting.tencent.com'])
    expect(plugin.source.id).toBe('tencent-meeting.claude-react-web:skills:tencent-meeting')
    expect(plugin.source.list()).toEqual({ namespace: 'tencent-meeting' })
    plugin.markReady()
    expect(plugin.source.list().skills).toHaveLength(1)
  })

  it('maps account states to host views', () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    expect(plugin.cli.present({ state: 'signed-out' })).toMatchObject({
      phase: 'disconnected',
      activation: { operation: 'sign-in' },
    })
    const connected = plugin.cli.present({ state: 'connected', userName: 'Ada' })
    expect(connected.phase).toBe('connected')
    expect(connected.detail).toEqual({
      en: 'Signed in as Ada. Ask the agent to use Tencent Meeting directly in a conversation.',
      zh: '已登录为 Ada。可以在对话中直接请 Agent 使用腾讯会议。',
    })
    expect(connected.buttons[0]).toMatchObject({
      action: { kind: 'start', operation: 'sign-out' },
      confirm: expect.anything(),
    })
  })

  it('signs in from the authorization link and signs out only when signed in', async () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    const offered: string[] = []
    const stages: string[] = []
    const commands: string[] = []
    let signedIn = false
    const control = {
      run: async (command: string, _args: string[], options?: { onLine?: (line: string) => void }) => {
        commands.push(command)
        if (command === 'auth-login') {
          options?.onLine?.('authorize url: https://meeting.tencent.com/auth/oauth')
          signedIn = true
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        if (command === 'auth-status') {
          return signedIn
            ? { exitCode: 0, stdout: 'Logged in\n  UserName: Ada\n', stderr: '' }
            : { exitCode: 0, stdout: 'Not logged in.\n', stderr: '' }
        }
        signedIn = false
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      publish: vi.fn(),
      stage: (phase: string) => { stages.push(phase) },
      offer: (url: string) => { offered.push(url); return true },
    }
    await plugin.cli.perform('sign-in', control)
    expect(offered).toEqual(['https://meeting.tencent.com/auth/oauth'])
    expect(stages).toEqual(['authorizing', 'checking'])
    await plugin.cli.perform('sign-out', control)
    expect(stages).toContain('signing-out')
    expect(commands.filter((command) => command === 'auth-logout')).toHaveLength(1)

    // Already signed out: sign-out checks first and skips auth logout.
    commands.length = 0
    await plugin.cli.perform('sign-out', control)
    expect(commands).toEqual(['auth-status'])
  })
})
