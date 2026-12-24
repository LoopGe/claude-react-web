import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir, rmRf } from '../../__test-utils__/index.js'
import {
  WindowsRegister,
  buildWindowsRunCommand,
  parseLegacyVbsPath,
  parseWindowsCommandExecutable,
  quoteWindowsArg,
  resolveDaemonLauncherPath,
  type WindowsRunRegistry,
} from './windows.js'
import type { DaemonEntryPaths } from '../paths.js'
import { daemonLogPaths } from '../paths.js'

const PATHS: DaemonEntryPaths = {
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  daemonEntry: 'C:\\app dir\\dist\\daemon.mjs',
  serverEntry: 'C:\\app dir\\dist\\cli.mjs',
}
const STATE = 'C:\\state dir'
const LAUNCHER = 'C:\\Program Files\\claude-react-web\\native\\prebuilds\\win32-x64\\crw-daemon-launcher.exe'

function fakeRegistry(initial: Record<string, string> = {}): {
  registry: WindowsRunRegistry
  values: Map<string, string>
  calls: Array<{ op: 'read' | 'write' | 'delete'; name: string; value?: string }>
  failWrite?: Error
  failDelete?: Error
} {
  const values = new Map(Object.entries(initial))
  const calls: Array<{ op: 'read' | 'write' | 'delete'; name: string; value?: string }> = []
  const state = {
    values,
    calls,
    registry: {
      read(name: string): string | null {
        calls.push({ op: 'read', name })
        return values.get(name) ?? null
      },
      write(name: string, value: string): void {
        calls.push({ op: 'write', name, value })
        if (state.failWrite) throw state.failWrite
        values.set(name, value)
      },
      delete(name: string): boolean {
        calls.push({ op: 'delete', name })
        if (state.failDelete) throw state.failDelete
        return values.delete(name)
      },
    } satisfies WindowsRunRegistry,
    failWrite: undefined as Error | undefined,
    failDelete: undefined as Error | undefined,
  }
  return state
}

function registerDeps(state: ReturnType<typeof fakeRegistry>, launcher = LAUNCHER, files: readonly string[] = [launcher]) {
  return {
    registry: state.registry,
    resolveLauncher: () => launcher,
    fileExists: (p: string) => files.includes(p),
  }
}

describe('Windows daemon launcher pure helpers', () => {
  it('quotes Windows command-line arguments with spaces, quotes and backslashes', () => {
    expect(quoteWindowsArg('plain')).toBe('plain')
    expect(quoteWindowsArg('C:\\Program Files\\node.exe')).toBe('"C:\\Program Files\\node.exe"')
    expect(quoteWindowsArg('C:\\dir with space\\')).toBe('"C:\\dir with space\\\\"')
    expect(quoteWindowsArg('a"b')).toBe('"a\\"b"')
    expect(quoteWindowsArg('')).toBe('""')
  })

  it('builds the HKCU Run command from the Rust launcher and daemon paths', () => {
    const cmd = buildWindowsRunCommand(LAUNCHER, PATHS, STATE)
    expect(cmd).toContain(`"${LAUNCHER}"`)
    expect(cmd).toContain(`--node "${PATHS.nodePath}"`)
    expect(cmd).toContain(`--entry "${PATHS.daemonEntry}"`)
    expect(cmd).toContain(`--state-dir "${STATE}"`)
    expect(cmd).toContain(`--log "${daemonLogPaths(STATE).daemonLog}"`)
    expect(cmd).not.toContain('wscript')
    expect(parseWindowsCommandExecutable(cmd)).toBe(LAUNCHER)
  })

  it('parses legacy VBS values and plain executable paths', () => {
    expect(parseLegacyVbsPath('wscript.exe "C:\\state\\daemon\\run-hidden.vbs"')).toBe(
      'C:\\state\\daemon\\run-hidden.vbs',
    )
    expect(parseLegacyVbsPath(`"${LAUNCHER}" --node x`)).toBeNull()
    expect(parseWindowsCommandExecutable('C:\\no-spaces\\launcher.exe --node x')).toBe(
      'C:\\no-spaces\\launcher.exe',
    )
    expect(parseWindowsCommandExecutable('')).toBeNull()
    expect(parseWindowsCommandExecutable('"unterminated')).toBeNull()
  })

  it('resolves the launcher from CRW_DAEMON_LAUNCHER when set and exists', () => {
    const prev = process.env.CRW_DAEMON_LAUNCHER
    try {
      process.env.CRW_DAEMON_LAUNCHER = 'C:\\custom\\crw-daemon-launcher.exe'
      expect(resolveDaemonLauncherPath((p) => p === 'C:\\custom\\crw-daemon-launcher.exe')).toBe(
        'C:\\custom\\crw-daemon-launcher.exe',
      )
      expect(resolveDaemonLauncherPath(() => false)).toBeUndefined()
    } finally {
      if (prev === undefined) delete process.env.CRW_DAEMON_LAUNCHER
      else process.env.CRW_DAEMON_LAUNCHER = prev
    }
  })
})

const realLauncher = resolveDaemonLauncherPath()

describe.runIf(process.platform === 'win32' && realLauncher !== undefined)('Windows daemon launcher executable', () => {
  it('spawns node hidden, redirects output to the daemon log and returns immediately', async () => {
    const base = tempDir('win-launcher')
    try {
      const stateDir = join(base, 'state dir')
      mkdirSync(stateDir, { recursive: true })
      const log = join(base, 'logs', 'daemon.log')
      const marker = join(stateDir, 'marker.txt')
      const script = join(base, 'fake daemon.mjs')
      writeFileSync(
        script,
        `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join('|') + '\\n')\nconsole.log('launcher-out')\nconsole.error('launcher-err')\n`,
        'utf8',
      )
      const launched = spawnSync(
        realLauncher!,
        ['--node', process.execPath, '--entry', script, '--state-dir', stateDir, '--log', log],
        { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
      )
      expect(launched.status).toBe(0)
      const deadline = Date.now() + 5_000
      while (!existsSync(marker) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(existsSync(marker)).toBe(true)
      expect(readFileSync(marker, 'utf8').trim()).toBe(`--state-dir|${stateDir}`)
      expect(readFileSync(log, 'utf8')).toContain('launcher-out')
      expect(readFileSync(log, 'utf8')).toContain('launcher-err')
    } finally {
      rmRf(base)
    }
  })
})

describe('WindowsRegister — HKCU Run interactions', () => {
  let dir: string
  beforeEach(() => { dir = tempDir('win-reg') })
  afterEach(() => rmRf(dir))

  it('writes a native Run value pointing at the Rust launcher (no VBS or reg.exe)', async () => {
    const state = fakeRegistry()
    await new WindowsRegister(registerDeps(state)).register(PATHS, dir, async () => ({ code: 1, stdout: '', stderr: 'runner must not be called' }))
    expect(state.failWrite).toBeUndefined()
    const value = state.values.get('claude-react-web')!
    expect(value).toContain(`"${LAUNCHER}"`)
    expect(value).toContain('--node')
    expect(value).toContain('--state-dir')
    expect(value).not.toContain('wscript.exe')
    expect(state.calls.filter((c) => c.op === 'write')).toHaveLength(1)
    expect(existsSync(join(dir, 'daemon', 'run-hidden.vbs'))).toBe(false)
  })

  it('propagates a native registry write failure', async () => {
    const state = fakeRegistry()
    state.failWrite = new Error('RegSetKeyValueW failed (Win32 5): access denied')
    await expect(
      new WindowsRegister(registerDeps(state)).register(PATHS, dir, async () => ({ code: 0, stdout: '', stderr: '' })),
    ).rejects.toThrow(/access denied/)
  })

  it('fails loudly when the launcher executable is missing', async () => {
    const state = fakeRegistry()
    await expect(
      new WindowsRegister({ registry: state.registry, resolveLauncher: () => undefined }).register(
        PATHS,
        dir,
        async () => ({ code: 0, stdout: '', stderr: '' }),
      ),
    ).rejects.toThrow(/daemon launcher executable not found/)
    expect(state.values.size).toBe(0)
  })

  it('migrates an existing legacy VBS registration by removing the old script', async () => {
    const legacy = join(dir, 'daemon', 'run-hidden.vbs')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'daemon'), { recursive: true })
    writeFileSync(legacy, 'old', 'utf8')
    const state = fakeRegistry({ 'claude-react-web': `wscript.exe "${legacy}"` })
    await new WindowsRegister(registerDeps(state)).register(PATHS, dir, async () => ({ code: 0, stdout: '', stderr: '' }))
    expect(state.values.get('claude-react-web')).toContain(LAUNCHER)
    expect(existsSync(legacy)).toBe(false)
  })

  it('query reports registered + targetMissing for the new launcher value', async () => {
    const state = fakeRegistry()
    const files = new Set([LAUNCHER])
    const reg = new WindowsRegister({ registry: state.registry, resolveLauncher: () => LAUNCHER, fileExists: (p) => files.has(p) })
    await reg.register(PATHS, dir, async () => ({ code: 0, stdout: '', stderr: '' }))
    expect(await reg.query(PATHS, async () => ({ code: 0, stdout: '', stderr: '' }))).toEqual({
      registered: true,
      targetMissing: false,
    })

    files.delete(LAUNCHER)
    expect(await reg.query(PATHS, async () => ({ code: 0, stdout: '', stderr: '' }))).toEqual({
      registered: true,
      targetMissing: true,
    })

    expect(await new WindowsRegister({ registry: fakeRegistry().registry, fileExists: () => false }).query(PATHS, async () => ({ code: 0, stdout: '', stderr: '' }))).toEqual({
      registered: false,
      targetMissing: false,
    })
  })

  it('query still recognizes a legacy wscript Run value and reports its VBS file state', async () => {
    const legacy = join(dir, 'daemon', 'run-hidden.vbs')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'daemon'), { recursive: true })
    writeFileSync(legacy, 'old', 'utf8')
    const state = fakeRegistry({ 'claude-react-web': `wscript.exe "${legacy}"` })
    const reg = new WindowsRegister({ registry: state.registry, fileExists: (p) => p === legacy && existsSync(p) })
    expect(await reg.query(PATHS, async () => ({ code: 0, stdout: '', stderr: '' }))).toEqual({
      registered: true,
      targetMissing: false,
    })
    rmSync(legacy)
    expect(await new WindowsRegister({ registry: state.registry, fileExists: (p) => p === legacy && existsSync(p) }).query(PATHS, async () => ({ code: 0, stdout: '', stderr: '' }))).toEqual({
      registered: true,
      targetMissing: true,
    })
  })

  it('unregister deletes the Run value and removes a legacy VBS script (tolerates absent value)', async () => {
    const legacy = join(dir, 'daemon', 'run-hidden.vbs')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'daemon'), { recursive: true })
    writeFileSync(legacy, 'old', 'utf8')
    const state = fakeRegistry({ 'claude-react-web': `wscript.exe "${legacy}"` })
    await new WindowsRegister({ registry: state.registry }).unregister(PATHS, async () => ({ code: 0, stdout: '', stderr: '' }))
    expect(state.values.has('claude-react-web')).toBe(false)
    expect(existsSync(legacy)).toBe(false)

    await expect(
      new WindowsRegister({ registry: fakeRegistry().registry }).unregister(PATHS, async () => ({ code: 0, stdout: '', stderr: '' })),
    ).resolves.toBeUndefined()

    const failing = fakeRegistry()
    failing.failDelete = new Error('RegDeleteKeyValueW failed (Win32 5)')
    await expect(
      new WindowsRegister({ registry: failing.registry }).unregister(PATHS, async () => ({ code: 0, stdout: '', stderr: '' })),
    ).rejects.toThrow(/Win32 5/)
  })

  it('isSupported is always true on Windows', async () => {
    const runner = async () => ({ code: 0, stdout: '', stderr: '' })
    await expect(new WindowsRegister().isSupported(runner)).resolves.toEqual({ supported: true })
  })
})
