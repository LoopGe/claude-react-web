// server/providers/native/tools/powershell.test.ts
import { describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { ENCODING_PREAMBLE, powershellTool, resolvePowerShellPath } from './powershell.js'
import { ToolInputError } from './types.js'

const ctx = (cwd: string, signal = new AbortController().signal) => ({ cwd, signal })

describe('resolvePowerShellPath', () => {
  it('is Windows-only', () => {
    expect(() => resolvePowerShellPath({ platform: 'linux', env: {}, exists: () => true }))
      .toThrow('PowerShell is only available on Windows')
  })

  it('honors CLAUDE_CODE_POWERSHELL_PATH when it exists', () => {
    const path = 'C:\\custom\\pwsh.exe'
    expect(resolvePowerShellPath({
      platform: 'win32',
      env: { CLAUDE_CODE_POWERSHELL_PATH: path },
      exists: (p) => p === path,
    })).toBe(path)
  })

  it('rejects a configured CLAUDE_CODE_POWERSHELL_PATH that does not exist', () => {
    expect(() => resolvePowerShellPath({
      platform: 'win32',
      env: { CLAUDE_CODE_POWERSHELL_PATH: 'C:\\nope\\pwsh.exe' },
      exists: () => false,
    })).toThrow('CLAUDE_CODE_POWERSHELL_PATH: C:\\nope\\pwsh.exe')
  })

  it('prefers the in-box Windows PowerShell 5.1', () => {
    const expected = join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    expect(resolvePowerShellPath({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      exists: (p) => p === expected,
    })).toBe(expected)
  })

  it('derives %SystemRoot% from SystemDrive when SystemRoot is absent', () => {
    const expected = join('D:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    expect(resolvePowerShellPath({
      platform: 'win32',
      env: { SystemDrive: 'D:' },
      exists: (p) => p === expected,
    })).toBe(expected)
  })

  it('falls back to a standard PowerShell 7 install', () => {
    const expected = join('C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')
    expect(resolvePowerShellPath({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      exists: (p) => p === expected,
    })).toBe(expected)
  })

  it('fails loudly when no PowerShell exists', () => {
    expect(() => resolvePowerShellPath({
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      exists: () => false,
    })).toThrow('Windows PowerShell not found')
  })
})

describe('powershellTool', () => {
  it('declares shell background metadata using the command as its description', () => {
    expect(powershellTool.name).toBe('PowerShell')
    expect(powershellTool.promptOrder).toBe(91)
    expect(powershellTool.backgroundable?.taskType).toBe('shell')
    expect(powershellTool.backgroundable?.describe({ command: 'Get-Location' })).toBe('Get-Location')
    expect(powershellTool.backgroundable?.shouldBackground?.({ command: 'Get-Location', run_in_background: true })).toBe(true)
    expect(powershellTool.backgroundable?.shouldBackground?.({ command: 'Get-Location', run_in_background: false })).toBe(false)
    expect(powershellTool.backgroundable?.shouldBackground?.({ command: 'Get-Location' })).toBe(false)
  })

  it('description and guidance state execution semantics', () => {
    expect(powershellTool.description).toContain('PowerShell command')
    expect(powershellTool.description).toContain('does not carry over')
    expect(powershellTool.guidance).toContain('[exit code: N]')
    expect(powershellTool.guidance).toContain('Bash runs Git Bash')
    expect(powershellTool.guidance).toContain('Never prepend `cd <working-directory>`')
  })

  it('schema asks for a permission-prompt description without gating hook rewrites', () => {
    const schema = powershellTool.schema as {
      properties: Record<string, { type?: string; description?: string }>
      required?: string[]
    }
    expect(schema.properties.description?.type).toBe('string')
    expect(schema.properties.description?.description).toContain("the language of the user's request")
    expect(schema.required).toEqual(['command'])
  })

  it('advertises command escalation fields and the sandbox capability', () => {
    expect(powershellTool.sandboxEscalation).toBe('command')
    const schema = powershellTool.schema as { properties: Record<string, unknown> }
    expect(schema.properties.sandbox_permissions).toMatchObject({ type: 'string', enum: ['danger-full-access'] })
    expect(schema.properties.justification).toMatchObject({ type: 'string' })
  })

  it('ships the UTF-8 preamble that keeps Windows PowerShell 5.1 output decodable', () => {
    expect(ENCODING_PREAMBLE).toContain('[Console]::OutputEncoding')
    expect(ENCODING_PREAMBLE).toContain('[System.Text.UTF8Encoding]::new($false)')
  })

  it('exposes a total validate hook the loop calls before registration', () => {
    expect(() => powershellTool.validate!({} as never)).toThrow(ToolInputError)
    expect(() => powershellTool.validate!({ command: 42 } as never)).toThrow(ToolInputError)
    expect(() => powershellTool.validate!({ command: '   ' })).toThrow(ToolInputError)
    expect(() => powershellTool.validate!({ command: 'Get-Location', timeout_ms: NaN })).toThrow(ToolInputError)
    expect(() => powershellTool.validate!({ command: 'Get-Location', timeout_ms: 'fast' as never })).toThrow(ToolInputError)
    expect(() => powershellTool.validate!({ command: 'Get-Location' })).not.toThrow()
    expect(() => powershellTool.validate!({ command: 'Get-Location', timeout_ms: 500, run_in_background: true })).not.toThrow()
  })
})

describe.runIf(process.platform === 'win32')('powershellTool win32 execution', () => {
  it('runs a command in the session cwd and appends the exit marker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ps-tool-'))
    try {
      const res = await powershellTool.run({ command: '(Get-Location).Path; Write-Output "hello"' }, ctx(dir))
      // PowerShell can report the 8.3 short form of a path containing spaces
      // (C:\Users\GEZELI~1\...); the unique directory name is the stable
      // assertion.
      expect(res.text.toLowerCase()).toContain(basename(dir).toLowerCase())
      expect(res.text).toContain('hello')
      expect(res.text.endsWith('[exit code: 0]')).toBe(true)
      expect(res.isError).toBeFalsy()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('decodes Chinese output through the UTF-8 preamble', async () => {
    const res = await powershellTool.run({ command: 'Write-Output "中文输出"' }, ctx(process.cwd()))
    expect(res.text).toContain('中文输出')
    expect(res.text).not.toContain('锟')
  })

  it('reports a non-zero exit without is_error', async () => {
    const res = await powershellTool.run({ command: 'exit 3' }, ctx(process.cwd()))
    expect(res.text.endsWith('[exit code: 3]')).toBe(true)
    expect(res.isError).toBeFalsy()
  })

  it('captures stderr', async () => {
    const res = await powershellTool.run({ command: '[Console]::Error.WriteLine("oops")' }, ctx(process.cwd()))
    expect(res.text).toContain('oops')
    expect(res.text.endsWith('[exit code: 0]')).toBe(true)
  })

  it('times out and kills the command without a task manager', async () => {
    const res = await powershellTool.run({ command: 'Start-Sleep -Seconds 5', timeout_ms: 200 }, ctx(process.cwd()))
    expect(res.isError).toBe(true)
    expect(res.text).toContain('timed out after 200ms')
  }, 10_000)

  it('promotes at the deadline instead of killing when the task manager claims the run', async () => {
    const promote = vi.fn((ms: number) => {
      expect(ms).toBe(150)
      return true
    })
    const res = await powershellTool.run(
      { command: 'Start-Sleep -Milliseconds 400; Write-Output "SURVIVED"', timeout_ms: 150 },
      { ...ctx(process.cwd()), promoteToBackground: promote },
    )
    expect(promote).toHaveBeenCalledTimes(1)
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('SURVIVED')
    expect(res.text.endsWith('[exit code: 0]')).toBe(true)
  }, 15_000)

  it('falls back to the deadline kill when no background record can take the run', async () => {
    const res = await powershellTool.run(
      { command: 'Start-Sleep -Seconds 5', timeout_ms: 200 },
      { ...ctx(process.cwd()), promoteToBackground: () => false },
    )
    expect(res.isError).toBe(true)
    expect(res.text).toContain('timed out after 200ms')
  }, 10_000)

  it('a run_in_background command has no timeout deadline', async () => {
    const res = await powershellTool.run(
      { command: 'Start-Sleep -Milliseconds 300; Write-Output "BGDONE"', timeout_ms: 50, run_in_background: true },
      ctx(process.cwd()),
    )
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('BGDONE')
    expect(res.text.endsWith('[exit code: 0]')).toBe(true)
  }, 15_000)

  it('aborts and kills the command', async () => {
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 100)
    const res = await powershellTool.run({ command: 'Start-Sleep -Seconds 5' }, ctx(process.cwd(), controller.signal))
    expect(res.isError).toBe(true)
    expect(res.text).toBe('command aborted')
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 10_000)

  it('truncates oversized output', async () => {
    const res = await powershellTool.run({ command: 'Write-Output ("x" * 40000)' }, ctx(process.cwd()))
    expect(res.text).toContain('...[truncated]...')
    expect(res.text.length).toBeLessThan(31_000)
  }, 15_000)

  it('rejects an empty or missing command', async () => {
    await expect(powershellTool.run({ command: '' }, ctx(process.cwd()))).rejects.toThrow(ToolInputError)
    await expect(powershellTool.run({} as never, ctx(process.cwd()))).rejects.toThrow(ToolInputError)
  })
})
describe.runIf(process.platform === 'win32')('powershellTool sandbox seam', () => {
  const sandbox = (confine: (argv: readonly string[]) => Promise<{ argv: string[]; env: NodeJS.ProcessEnv; enforcement: 'full' | 'partial' }>) => ({
    mode: 'workspace-write' as const,
    workspaceRoot: process.cwd(),
    writableRoots: [],
    confine,
  })

  it('runs the argv returned by the sandbox', async () => {
    const confine = vi.fn(async (argv: readonly string[]) => ({ argv: [...argv], env: process.env, enforcement: 'full' as const }))
    const res = await powershellTool.run(
      { command: 'Write-Output "sandboxed-ps"' },
      { ...ctx(process.cwd()), sandbox: sandbox(confine) },
    )
    expect(res.text).toContain('sandboxed-ps')
    expect(res.text).toContain('[exit code: 0]')
    expect(confine).toHaveBeenCalledTimes(1)
    expect(confine.mock.calls[0][0]).toContain('-Command')
  })

  it('fails closed before spawning when the backend is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ps-sandbox-'))
    try {
      const marker = join(dir, 'escaped.txt')
      const confine = vi.fn(async () => {
        throw new Error('no sandbox backend is available on this host')
      })
      const res = await powershellTool.run(
        { command: `Set-Content -Path '${marker}' -Value 'escaped'` },
        { ...ctx(dir), sandbox: sandbox(confine) },
      )
      expect(res.isError).toBe(true)
      expect(res.text).toContain('SANDBOX_UNAVAILABLE')
      expect(existsSync(marker)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
