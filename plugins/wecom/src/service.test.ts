import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { activate } from './service.js'

function loadPlugin() {
  const dataDir = mkdtempSync(join(tmpdir(), 'wecom-plugin-'))
  let cli: any
  let source: any
  let refresh = vi.fn()
  let skillReady = false
  let upstreamEntry: any
  const ctx = {
    pluginId: 'wecom.claude-react-web',
    dataDir,
    log: { warn: vi.fn() },
    upstreamSkills: {
      register(entry: any) {
        upstreamEntry = entry
        return {
          installed: () => skillReady,
          install: async () => { skillReady = true },
          entrySkill: () => skillReady
            ? {
                scope: 'plugin', name: 'wecom', description: 'WeCom', path: entry.entry,
                relativePath: entry.entry, readOnly: true, valid: true, errors: [],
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
  return { dataDir, cli, source, refresh, upstreamEntry, markReady: () => { skillReady = true } }
}

describe('WeCom connector plugin', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('registers a CLI account, the pinned guide set, and a skill contribution source', () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    expect(plugin.cli.name).toBe('wecom')
    expect(plugin.cli.operations()).toEqual(['check', 'connect'])
    expect(plugin.cli.authorizationHosts).toEqual(['work.weixin.qq.com'])
    expect(plugin.cli.cli.executable()).toMatch(/wecom-cli/)
    expect(plugin.upstreamEntry.set.repository).toBe('WecomTeam/wecom-cli')
    expect(plugin.source.id).toBe('wecom.claude-react-web:skills:wecom')
    expect(plugin.source.list()).toEqual({ namespace: 'wecom' })
    plugin.markReady()
    expect(plugin.source.list().skills).toHaveLength(1)
  })

  it('maps auth states to host account views and actions', () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    expect(plugin.cli.present({ state: 'unchecked' }).phase).toBe('checking')
    expect(plugin.cli.present({ state: 'not-installed' }).phase).toBe('unavailable')
    const disconnected = plugin.cli.present({ state: 'unauthorized' })
    expect(disconnected).toMatchObject({
      phase: 'disconnected',
      activation: { operation: 'connect' },
      buttons: [{ action: { kind: 'start', operation: 'connect' } }],
    })
    const connected = plugin.cli.present({ state: 'authorized', botId: 'bot-1' })
    expect(connected.phase).toBe('connected')
    expect(connected.detail).toEqual({ en: 'Bound bot: bot-1', zh: '已绑定机器人：bot-1' })
    expect(connected.buttons[0].confirm).toBeTruthy()
  })

  it('checks auth status and publishes the parsed account', async () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    const publishAccount = vi.fn()
    await plugin.cli.perform('check', {
      run: async () => ({ exitCode: 0, stdout: 'Status: authorized\nBot ID: bot-9\n' }),
      publish: publishAccount,
      stage: vi.fn(),
      offer: vi.fn(() => true),
    }, new AbortController().signal)
    expect(publishAccount).toHaveBeenCalledWith({ state: 'authorized', botId: 'bot-9' })
    const publish = plugin.cli.present({ state: 'authorized', botId: 'bot-9' })
    expect(publish.phase).toBe('connected')
  })

  it('offers the QR authorization link and verifies the resulting authorization', async () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    const offered: string[] = []
    const published: unknown[] = []
    const stages: string[] = []
    let call = 0
    const control = {
      run: async (_command: string, _args: string[], options?: { onLine?: (line: string) => void }) => {
        call += 1
        if (call === 1) {
          options?.onLine?.('https://work.weixin.qq.com/auth/qr?state=abc')
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        return { exitCode: 0, stdout: 'Status: authorized\nBot ID: bot-7\n', stderr: '' }
      },
      publish: (account: unknown) => { published.push(account) },
      stage: (phase: string) => { stages.push(phase) },
      offer: (url: string) => { offered.push(url); return true },
    }
    await plugin.cli.perform('connect', control, new AbortController().signal)
    expect(stages).toEqual(['authorizing', 'checking'])
    expect(offered).toEqual(['https://work.weixin.qq.com/auth/qr?state=abc'])
    expect(published).toEqual([{ state: 'authorized', botId: 'bot-7' }])
  })
})
