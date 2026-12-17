import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { dwsSkillRoot, extractZip } from './dws-cli.js'
import { activate, parseDwsStatus } from './service.js'

function storedZip(entries: Array<{ name: string; content: string }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.from(entry.content, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

function loadPlugin() {
  const dataDir = mkdtempSync(join(tmpdir(), 'dingtalk-plugin-'))
  let cli: any
  let source: any
  const ctx = {
    pluginId: 'dingtalk.claude-react-web',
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

describe('DingTalk connector plugin helpers', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('extracts stored zip entries and rejects unsafe paths', () => {
    const zip = storedZip([
      { name: 'multi/dingtalk-shared/SKILL.md', content: 'guide' },
      { name: 'LICENSE', content: 'MIT' },
    ])
    const files = extractZip(zip)
    expect(files.get('multi/dingtalk-shared/SKILL.md')?.toString()).toBe('guide')
    expect(files.get('LICENSE')?.toString()).toBe('MIT')
    expect(() => extractZip(storedZip([{ name: '../evil', content: 'x' }]))).toThrow(/unsafe archive path/)
  })

  it('parses dws auth status into connected, signed-out, and unverified states', () => {
    expect(parseDwsStatus(JSON.stringify({
      authenticated: true, user_name: 'Ada', corp_name: 'Acme', corp_id: 'c1', user_id: 'u1',
    }))).toEqual({
      account: { state: 'connected', userName: 'Ada', corpName: 'Acme' },
      profile: 'c1:u1',
    })
    expect(parseDwsStatus(JSON.stringify({ authenticated: false }))).toEqual({
      account: { state: 'signed-out' },
    })
    expect(parseDwsStatus(JSON.stringify({
      authenticated: false, reason: 'keychain_unavailable',
    }))).toEqual({ account: { state: 'unverified' } })
    expect(parseDwsStatus('not json')).toBeNull()
  })

  it('registers the CLI account and lists the skill once guides are present', () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    expect(plugin.cli.name).toBe('dingtalk')
    expect(plugin.cli.operations()).toEqual(['check', 'sign-in', 'sign-out'])
    expect(plugin.cli.authorizationHosts).toEqual(['login.dingtalk.com'])
    expect(plugin.source.list()).toEqual({ namespace: 'dingtalk' })

    const root = dwsSkillRoot(plugin.dataDir)
    mkdirSync(join(root, 'guides', 'dingtalk-shared'), { recursive: true })
    writeFileSync(join(root, 'guides', 'dingtalk-shared', 'SKILL.md'), '# Shared\n')
    const list = plugin.source.list()
    expect(list.skills).toHaveLength(1)
    expect(list.skills[0]).toMatchObject({ name: 'dingtalk', baseDir: root })
  })

  it('maps account states to host views', () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    expect(plugin.cli.present({ state: 'unchecked' }).phase).toBe('checking')
    expect(plugin.cli.present({ state: 'unverified' }).phase).toBe('unavailable')
    expect(plugin.cli.present({ state: 'signed-out' })).toMatchObject({
      phase: 'disconnected',
      activation: { operation: 'sign-in' },
    })
    const connected = plugin.cli.present({ state: 'connected', userName: 'Ada', corpName: 'Acme' })
    expect(connected.phase).toBe('connected')
    expect(connected.detail).toEqual({
      en: 'Signed in as Ada at Acme. Ask the agent to use DingTalk directly in a conversation.',
      zh: '已登录为 Acme 的 Ada。可以在对话中直接请 Agent 使用钉钉。',
    })
    expect(connected.buttons.some((button: any) => button.action.operation === 'sign-out' && button.confirm)).toBe(true)
  })

  it('signs in via the offered link and signs out with the checked profile', async () => {
    const plugin = loadPlugin()
    dirs.push(plugin.dataDir)
    const offered: string[] = []
    const stages: string[] = []
    const commands: string[] = []
    let calls = 0
    const control = {
      run: async (command: string, _args: string[], options?: { onLine?: (line: string) => void }) => {
        calls += 1
        commands.push(command)
        if (command === 'auth-login') {
          options?.onLine?.('https://login.dingtalk.com/oauth2/auth?state=abc')
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        if (command === 'auth-status') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              authenticated: true, user_name: 'Ada', corp_name: 'Acme', corp_id: 'c1', user_id: 'u1',
            }),
            stderr: '',
          }
        }
        return { exitCode: 0, stdout: '{}', stderr: '' }
      },
      publish: vi.fn(),
      stage: (phase: string) => { stages.push(phase) },
      offer: (url: string) => { offered.push(url); return true },
    }
    await plugin.cli.perform('sign-in', control)
    await plugin.cli.perform('sign-out', control)
    expect(stages).toContain('authorizing')
    expect(stages).toContain('checking')
    expect(stages).toContain('signing-out')
    expect(offered).toEqual(['https://login.dingtalk.com/oauth2/auth?state=abc'])
    expect(commands.filter((command) => command === 'auth-logout')).toHaveLength(1)
    expect(calls).toBeGreaterThanOrEqual(4)
  })
})
