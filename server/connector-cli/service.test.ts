import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCliAccountService, cliRuntimeContextText, normalizeAuthorizationHost } from './service.js'
import { ConnectorAccountRegistry } from '../connector-accounts/registry.js'
import { connectorContextRegistry } from '../connector-context/registry.js'
import type { CliAccountRegistration } from '../../shared/app-plugins/connector.js'

const NODE = process.execPath

type AccountState = 'unchecked' | 'unprepared' | 'out' | 'in'
type OpKind = 'check' | 'sign-in' | 'downloading' | 'preparing'

interface Fixture {
  dir: string
  script: string
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'crw-cli-service-'))
  const script = join(dir, 'fake-cli.cjs')
  writeFileSync(script, `
const mode = process.argv[2] || 'status'
if (mode === 'status') {
  process.stdout.write(process.argv[3] === 'in' ? 'authorized' : 'not logged in')
} else if (mode === 'login') {
  process.stdout.write((process.argv[3] || 'https://auth.acme.example/go') + '\\n')
  process.stdout.write('done\\n')
} else if (mode === 'fail') {
  process.stderr.write('denied')
  process.exit(3)
} else if (mode === 'stderr-link') {
  process.stderr.write('https://auth.acme.example/device\\n')
} else if (mode === 'slow') {
  process.stdout.write('ready\\n')
  setTimeout(() => {}, 10000)
}
`, 'utf8')
  return { dir, script }
}

function registration(f: Fixture, overrides: Partial<CliAccountRegistration<AccountState, OpKind>> = {}) {
  let nextLogin = 'https://auth.acme.example/go'
  const reg: CliAccountRegistration<AccountState, OpKind> = {
    name: 'acme',
    cli: { product: 'Acme', program: 'acme-cli', executable: NODE, scripts: true },
    account: 'unchecked',
    check: 'check',
    cancellable: ['sign-in'],
    authorizationHosts: ['auth.acme.example'],
    operations: () => ['check', 'sign-in'] as const,
    copy: { title: 'Acme account' },
    present: (account) => {
      if (account === 'in') {
        return {
          phase: 'connected',
          buttons: [{ id: 'reauth', action: { kind: 'start', operation: 'sign-in' } }],
        }
      }
      return {
        phase: account === 'unchecked' ? 'checking' : 'disconnected',
        buttons: [{ id: 'check', action: { kind: 'start', operation: 'check' } }],
        activation: { operation: 'sign-in' },
      }
    },
    async perform(kind, control) {
      if (kind === 'check') {
        const result = await control.run('status', [f.script, 'status', 'in'])
        control.publish(result.stdout === 'authorized' ? 'in' : 'out')
        return
      }
      const result = await control.run('login', [f.script, 'login', nextLogin], {
        onLine: (line) => {
          if (line.startsWith('https://')) control.offer(line)
        },
      })
      if (result.exitCode !== 0) throw new Error('login failed')
      control.publish('in')
    },
    ...overrides,
  }
  return { reg, setNextLogin: (url: string) => { nextLogin = url } }
}

describe('CLI account service', () => {
  let fixture: Fixture
  let accounts: ConnectorAccountRegistry
  let stateDir: string

  beforeEach(() => {
    connectorContextRegistry.clear()
    fixture = makeFixture()
    stateDir = mkdtempSync(join(tmpdir(), 'crw-cli-state-'))
    accounts = new ConnectorAccountRegistry()
  })

  afterEach(() => {
    accounts.dispose()
    connectorContextRegistry.clear()
    rmSync(fixture.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('builds the runtime context text with and without the scripts PATH hint', () => {
    const base = { product: 'Acme', program: 'acme-cli', executable: NODE }
    const withoutScripts = cliRuntimeContextText({ cli: base }, 'C:\\tools\\acme\\acme-cli.exe')
    expect(withoutScripts).toContain('run `acme-cli` by its absolute path "C:/tools/acme/acme-cli.exe"')
    expect(withoutScripts).not.toContain('PATH=')
    const withScripts = cliRuntimeContextText({ cli: { ...base, scripts: true } }, '/opt/acme/acme-cli')
    expect(withScripts).toContain('PATH="/opt/acme:$PATH"')
    expect(withScripts).toContain('never export PATH')
  })

  it('rejects misconfigured registrations', () => {
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const { reg } = registration(fixture)
    expect(() => service.register({ ...reg, name: 'Bad Name' })).toThrow(/invalid CLI account name/)
    expect(() => service.register({ ...reg, authorizationHosts: ['https://bad'] })).toThrow(/invalid authorization host/)
    expect(() => service.register({
      ...reg,
      cli: { ...reg.cli, executable: 'relative/cli' },
    })).toThrow(/absolute path/)
    expect(() => service.register({ ...reg, operations: () => ['sign-in'] as const })).toThrow(/must include the check operation/)
    expect(normalizeAuthorizationHost('Auth.Acme.Example')).toBe('auth.acme.example')
    expect(normalizeAuthorizationHost('example.com:443')).toBeNull()
    expect(normalizeAuthorizationHost('user@example.com')).toBeNull()
  })

  it('runs one background check on registration, updates state, and exposes context + account copy', async () => {
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const { reg } = registration(fixture)
    const handle = service.register(reg)

    expect(handle.snapshot()).toBe('unchecked')
    const context = connectorContextRegistry.list()
    expect(context).toEqual([
      expect.objectContaining({ id: 'cli:acme' }),
    ])
    expect(context[0].text).toContain('run `acme-cli` by its absolute path')
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.phase).toBe('connected'), { timeout: 5000 })
    expect(accounts.get('cli:acme')).toMatchObject({ pluginId: 'com.acme.connector', phase: 'connected' })
    expect(handle.snapshot()).toBe('in')

    handle.dispose()
    expect(accounts.get('cli:acme')).toBeUndefined()
    expect(connectorContextRegistry.list()).toEqual([])
  })

  it('offers an authorization link from command output and completes the operation', async () => {
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const { reg } = registration(fixture)
    service.register(reg)

    const { operationId } = accounts.startOperation('cli:acme', 'sign-in')
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.operation?.status).toBe('done'), { timeout: 5000 })
    const entry = accounts.get('cli:acme')!
    expect(entry.operation).toMatchObject({
      id: operationId,
      status: 'done',
      authorizationUrl: 'https://auth.acme.example/go',
    })
    expect(entry.phase).toBe('connected')
  })

  it('rejects an authorization link on an undeclared host', async () => {
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const built = registration(fixture, {
      async perform(_kind, control) {
        const result = await control.run('login', [fixture.script, 'login', 'https://evil.example/go'], {
          onLine: (line) => {
            if (line.startsWith('https://')) control.offer(line)
          },
        })
        expect(result.exitCode).toBe(0)
        control.publish('in')
      },
    })
    service.register(built.reg)
    accounts.startOperation('cli:acme', 'sign-in')
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.operation?.status).toBe('done'), { timeout: 5000 })
    expect(accounts.get('cli:acme')?.operation?.authorizationUrl).toBeUndefined()
  })

  it('reads authorization links from stderr as well', async () => {
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const { reg } = registration(fixture, {
      async perform(_kind, control) {
        await control.run('login', [fixture.script, 'stderr-link'], {
          onLine: (line) => {
            if (line.startsWith('https://')) control.offer(line)
          },
        })
        control.publish('in')
      },
    })
    service.register(reg)
    accounts.startOperation('cli:acme', 'sign-in')
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.operation?.status).toBe('done'), { timeout: 5000 })
    expect(accounts.get('cli:acme')?.operation?.authorizationUrl).toBe('https://auth.acme.example/device')
  })

  it('reports failures as the last command plus its exit code, without raw output', async () => {
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const { reg } = registration(fixture, {
      async perform(_kind, control) {
        const result = await control.run('login', [fixture.script, 'fail'])
        if (result.exitCode !== 0) throw new Error('CLI said: denied (raw output)')
      },
    })
    service.register(reg)
    accounts.startOperation('cli:acme', 'sign-in')
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.operation?.status).toBe('failed'), { timeout: 5000 })
    const failure = accounts.get('cli:acme')?.operation?.failure
    expect(failure?.diagnostics).toEqual(['login', 'exit 3'])
    expect(JSON.stringify(failure)).not.toContain('denied')
  })

  it('runs the prepare step before a check and exposes context only once ready', async () => {
    const marker = join(stateDir, 'prepared.marker')
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const { reg } = registration(fixture, {
      prepare: {
        phase: 'preparing',
        unprepared: 'unprepared',
        ready: () => existsSync(marker),
        async run() {
          writeFileSync(marker, 'ready', 'utf8')
        },
      },
      account: 'out',
      present: (account) => account === 'in'
        ? { phase: 'connected', buttons: [] }
        : account === 'unprepared'
          ? { phase: 'unavailable', buttons: [{ id: 'retry', action: { kind: 'start', operation: 'check' } }] }
          : { phase: 'disconnected', buttons: [{ id: 'check', action: { kind: 'start', operation: 'check' } }], activation: { operation: 'sign-in' } },
    })
    const handle = service.register(reg)
    expect(handle.snapshot()).toBe('unprepared')
    expect(connectorContextRegistry.list()).toEqual([])
    expect(accounts.get('cli:acme')?.phase).toBe('unavailable')

    accounts.startOperation('cli:acme', 'check')
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.operation?.status).toBe('done'), { timeout: 5000 })
    expect(handle.snapshot()).toBe('in')
    expect(accounts.get('cli:acme')?.phase).toBe('connected')
    expect(connectorContextRegistry.list()).toHaveLength(1)
  })

  it('cancels a check while its prepare step is running when that phase is cancellable', async () => {
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const { reg } = registration(fixture, {
      prepare: {
        phase: 'downloading',
        unprepared: 'unprepared',
        ready: () => false,
        run: (signal) => new Promise<void>((_resolve, reject) => {
          const abort = () => reject(new Error('aborted'))
          if (signal.aborted) abort()
          else signal.addEventListener('abort', abort, { once: true })
        }),
      },
      cancellable: ['downloading'],
      account: 'unprepared',
      present: (account) => account === 'unprepared'
        ? { phase: 'unavailable', buttons: [{ id: 'retry', action: { kind: 'start', operation: 'check' } }] }
        : { phase: 'disconnected', buttons: [{ id: 'check', action: { kind: 'start', operation: 'check' } }] },
    })
    const handle = service.register(reg)
    expect(handle.snapshot()).toBe('unprepared')
    const { operationId } = accounts.startOperation('cli:acme', 'check')
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.operation?.phase).toBe('downloading'), { timeout: 5000 })
    expect(accounts.cancelOperation('cli:acme', operationId)).toBe(true)
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.operation?.status).toBe('cancelled'))
  })

  it('cancels a running operation only when its kind or phase is declared cancellable', async () => {
    const service = createCliAccountService({ pluginId: 'com.acme.connector', accounts })
    const { reg } = registration(fixture, {
      async perform(_kind, control) {
        await control.run('login', [fixture.script, 'slow'], { awaitsUser: true })
        control.publish('in')
      },
    })
    service.register(reg)
    const { operationId } = accounts.startOperation('cli:acme', 'sign-in')
    expect(accounts.cancelOperation('cli:acme', operationId)).toBe(true)
    await vi.waitFor(() => expect(accounts.get('cli:acme')?.operation?.status).toBe('cancelled'))
  })
})
