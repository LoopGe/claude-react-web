import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { extractNpmTarball, installerEnv, LARK_CLI_INTEGRITY } from './lark-cli.js'
import {
  activate,
  isNotConfiguredOutput,
  parseAuthStatusOutput,
  parseLoginEvent,
} from './service.js'
import { buildTarGz } from '../../../server/__test-utils__/upstream-tar.js'

function authStatus(user: Record<string, unknown>, appId = 'cli_app') {
  return JSON.stringify({ appId, identities: { user } })
}

function loadPlugin() {
  const dataDir = mkdtempSync(join(tmpdir(), 'feishu-plugin-'))
  let cli: any
  let source: any
  const ctx = {
    pluginId: 'feishu.claude-react-web',
    dataDir,
    log: { warn: vi.fn() },
    contributions: {
      register(familyId: string, registered: any) {
        expect(familyId).toBe('skills')
        source = registered
        return { dispose() {} }
      },
      refresh: vi.fn(),
    },
    cliAccounts: {
      register(registered: any) {
        cli = registered
        return { snapshot: () => registered.account, publish() {}, refresh: async () => {}, dispose() {} }
      },
    },
  }
  activate(ctx)
  return { dataDir, cli, source }
}

describe('Feishu connector plugin helpers', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('extracts npm package files safely and pins the lark package integrity', () => {
    const archive = buildTarGz([
      { path: 'package/', type: '5' },
      { path: 'package/scripts/install.js', content: 'install' },
      { path: 'package/checksums.txt', content: 'hash  file' },
    ])
    const files = extractNpmTarball(archive)
    expect(files.get('scripts/install.js')?.toString()).toBe('install')
    expect(files.get('checksums.txt')?.toString()).toBe('hash  file')
    expect(() => extractNpmTarball(buildTarGz([
      { path: 'package/../../evil', content: 'x' },
    ]))).toThrow(/unsafe tar path/)
    expect(LARK_CLI_INTEGRITY.startsWith('sha512-')).toBe(true)
  })

  it('runs the installer as Node when the host binary is Electron', () => {
    expect(installerEnv({ PATH: '/bin' }, {})).toEqual({ PATH: '/bin', LARK_CLI_RUN: 'true' })
    expect(installerEnv({ PATH: '/bin' }, { electron: '45.7.0' })).toEqual({
      PATH: '/bin',
      LARK_CLI_RUN: 'true',
      ELECTRON_RUN_AS_NODE: '1',
    })
  })

  it('parses auth status and not-configured outputs', () => {
    expect(isNotConfiguredOutput(JSON.stringify({ ok: false, error: { subtype: 'not_configured' } }))).toBe(true)
    expect(isNotConfiguredOutput('{"ok":true}')).toBe(false)

    expect(parseAuthStatusOutput(authStatus({
      status: 'active', available: true, verified: true, userName: 'Ada', openId: 'ou_1',
    }))).toEqual({
      account: { state: 'connected', appId: 'cli_app', userName: 'Ada' },
      openId: 'ou_1',
    })
    expect(parseAuthStatusOutput(authStatus({
      status: 'missing', available: false, openId: 'ou_2',
    }))).toEqual({
      account: { state: 'signed-out', appId: 'cli_app' },
      openId: 'ou_2',
    })
    expect(parseAuthStatusOutput(authStatus({
      status: 'active', available: true, verified: false,
    }))?.account).toEqual({ state: 'unverified', appId: 'cli_app' })
    expect(parseAuthStatusOutput('not json')).toBeNull()
  })

  it('parses login stream events for device authorization and completion', () => {
    expect(parseLoginEvent(JSON.stringify({
      event: 'device_authorization', verification_uri_complete: 'https://accounts.feishu.cn/oauth',
    }))).toEqual({ type: 'link', url: 'https://accounts.feishu.cn/oauth' })
    expect(parseLoginEvent(JSON.stringify({
      event: 'authorization_complete', user_open_id: 'ou_9', missing: ['scope_a'],
    }))).toEqual({ type: 'complete', openId: 'ou_9', missing: ['scope_a'] })
    expect(parseLoginEvent('plain line')).toBeNull()
  })

  it('registers the Feishu CLI account and packaged skill contribution', () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    expect(plugin.cli.name).toBe('feishu')
    expect(plugin.cli.operations()).toEqual(['check', 'link-app', 'sign-in', 'sign-out'])
    expect(plugin.cli.authorizationHosts).toEqual(['feishu.cn', 'larksuite.com'])
    expect(plugin.source.id).toBe('feishu.claude-react-web:skills:feishu')
    expect(plugin.source.list().skills).toHaveLength(1)
    expect(plugin.source.list().skills[0].path).toMatch(/skills[\\/]feishu[\\/]SKILL\.md$/)
  })

  it('maps account states to host views with actions and confirmations', () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    expect(plugin.cli.present({ state: 'unconfigured' })).toMatchObject({
      phase: 'disconnected',
      activation: { operation: 'link-app' },
    })
    const signedOut = plugin.cli.present({ state: 'signed-out', appId: 'cli_app' })
    expect(signedOut.phase).toBe('disconnected')
    expect(signedOut.activation).toEqual({ operation: 'sign-in' })
    expect(signedOut.buttons.some((b: any) => b.action.operation === 'link-app' && b.confirm)).toBe(true)
    const connected = plugin.cli.present({ state: 'connected', appId: 'cli_app', userName: 'Ada' })
    expect(connected.phase).toBe('connected')
    expect(connected.buttons[0]).toMatchObject({
      action: { kind: 'start', operation: 'sign-out' },
      confirm: expect.anything(),
    })
  })

  it('links an app and signs in using lark-cli output', async () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    const offered: string[] = []
    const stages: string[] = []
    const published: unknown[] = []
    let call = 0
    const control = {
      run: async (_command: string, _args: string[], options?: { onLine?: (line: string) => void }) => {
        call += 1
        if (call === 1) {
          options?.onLine?.('https://open.feishu.cn/app/register')
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        if (call === 2) {
          return { exitCode: 0, stdout: authStatus({ status: 'missing', available: false }), stderr: '' }
        }
        if (call === 3) {
          options?.onLine?.(JSON.stringify({ event: 'device_authorization', verification_uri_complete: 'https://accounts.feishu.cn/device' }))
          options?.onLine?.(JSON.stringify({ event: 'authorization_complete', user_open_id: 'ou_9', missing: [] }))
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: authStatus({ status: 'active', available: true, verified: true, userName: 'Ada', openId: 'ou_9' }),
          stderr: '',
        }
      },
      publish: (account: unknown) => { published.push(account) },
      stage: (phase: string) => { stages.push(phase) },
      offer: (url: string) => { offered.push(url); return true },
    }
    await plugin.cli.perform('link-app', control)
    await plugin.cli.perform('sign-in', control)
    expect(stages).toEqual(['configuring', 'checking', 'authorizing', 'verifying'])
    expect(offered).toEqual(['https://open.feishu.cn/app/register', 'https://accounts.feishu.cn/device'])
    expect(published[published.length - 1]).toEqual({ state: 'connected', appId: 'cli_app', userName: 'Ada' })
  })
})
