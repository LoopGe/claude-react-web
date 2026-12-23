// server/sandbox/windows-acl/e2e-sandbox.test.ts
//
// OPT-IN real-machine proof for S3: requires `npm run build:server` first
// (dist/sandbox-runner.mjs). Skipped automatically when the artifact is absent.
// Proves the full path: native session → provider confine → runner ACL token →
// PowerShell writes, plus the D3-B rule that Bash stays UNSANDBOXED on Windows.

import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { __setConfigForTest, config } from '../../config.js'
import { NativeProvider } from '../../providers/native/native-provider.js'
import { makeNativePorts } from '../../providers/native-host-adapters.js'
import { SandboxService, createLocalSandboxProvider } from '../../sandbox/index.js'
import type { CanonicalEvent } from '../../providers/native/canonical.js'
import type { Frame } from '../../providers/native-frames.js'

const legacyRunnerPath = fileURLToPath(new URL('../../../dist/sandbox-runner.mjs', import.meta.url))
const nativeRunnerPath = fileURLToPath(
  new URL('../../../native/prebuilds/win32-x64/crw-sandbox-runner.exe', import.meta.url),
)
const runnerPath = existsSync(nativeRunnerPath) ? nativeRunnerPath : legacyRunnerPath
const enabled = process.platform === 'win32' && existsSync(runnerPath)
const dirs: string[] = []

function userMsg(text: string) {
  return {
    type: 'user' as const,
    message: { role: 'user' as const, content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: '',
    uuid: `u-${Math.random().toString(36).slice(2)}`,
  }
}

function toolTurn(id: string, name: string, input: Record<string, unknown>): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'tool_use', id, name } },
    { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: JSON.stringify(input) } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
  ]
}

function textTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}

async function runTurn(scripts: CanonicalEvent[][], toolName: string, input: Record<string, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), 'acl-e2e-'))
  dirs.push(dir)
  const sandbox = new SandboxService({ mode: () => config.sandbox.mode, provider: createLocalSandboxProvider() })
  const provider = new NativeProvider({ stateDir: dir, ports: makeNativePorts({ stateDir: dir, sandbox }) })
  ;(provider as unknown as { _testStream: unknown })._testStream = async function* () {
    for (const ev of scripts.shift() ?? []) yield ev
  }
  const session = provider.createSession({
    id: `acl-e2e-${Math.random().toString(36).slice(2)}`, cwd: dir, permissionMode: 'default',
    canUseTool: async (_name: unknown, input: unknown) => ({ behavior: 'allow', updatedInput: input }),
  })
  const frames: Frame[] = []
  void (async () => { for await (const frame of session.messages) frames.push(frame as Frame) })()
  try {
    session.enqueueUserMessage(userMsg('run') as never)
    await vi.waitFor(() => expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1), { timeout: 30000 })
    return { dir, frames, toolName, input }
  } finally {
    await session.destroy()
  }
}

describe.runIf(enabled)('Windows ACL sandbox end to end', () => {
  const previousRunner = process.env.CRW_SANDBOX_RUNNER
  beforeAll(() => {
    process.env.CRW_SANDBOX_RUNNER = runnerPath
    __setConfigForTest({ sandbox: { mode: 'workspace-write' } })
  })
  afterAll(async () => {
    __setConfigForTest({ sandbox: { mode: 'off' } })
    if (previousRunner === undefined) delete process.env.CRW_SANDBOX_RUNNER
    else process.env.CRW_SANDBOX_RUNNER = previousRunner
    for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('runs a PowerShell command under the ACL token and blocks an outside write', async () => {
    const command = [
      "Set-Content -Path 'inside.txt' -Value 'ok'",
      "Write-Output 'acl-e2e'",
      "try { Set-Content -Path (Join-Path (Split-Path -Parent (Get-Location).Path) 'escape.txt') -Value 'x' -ErrorAction Stop; Write-Output 'ESCAPED' } catch { Write-Output 'DENIED' }",
    ].join('; ')
    const { dir, frames } = await runTurn(
      [toolTurn('ps-acl', 'PowerShell', { command }), textTurn('done')],
      'PowerShell', { command },
    )
    const json = JSON.stringify(frames)
    expect(json).toContain('acl-e2e')
    expect(json).toContain('DENIED')
    expect(json).not.toContain('SANDBOX_UNAVAILABLE')
    expect((await readFile(join(dir, 'inside.txt'), 'utf8')).trim()).toBe('ok')
    expect(existsSync(join(dir, '..', 'escape.txt'))).toBe(false)
  }, 60_000)

  it('kills the runner process tree when the tool times out', async () => {
    const command = "$PID | Set-Content -Path 'child.pid'; Start-Sleep -Seconds 30"
    const { dir, frames } = await runTurn(
      [toolTurn('ps-timeout', 'PowerShell', { command, timeout_ms: 5000 }), textTurn('done')],
      'PowerShell', { command, timeout_ms: 5000 },
    )
    expect(JSON.stringify(frames)).toContain('timed out after 5000ms')
    const pid = Number((await readFile(join(dir, 'child.pid'), 'utf8')).trim())
    expect(Number.isInteger(pid)).toBe(true)
    await vi.waitFor(() => {
      let alive = true
      try { process.kill(pid, 0) } catch { alive = false }
      expect(alive).toBe(false)
    }, { timeout: 10000 })
  }, 60_000)

  it('leaves Bash unsandboxed on Windows (Git Bash cannot run under the token)', async () => {
    const { frames } = await runTurn(
      [toolTurn('bash-raw', 'Bash', { command: 'echo bash-raw-ok' }), textTurn('done')],
      'Bash', { command: 'echo bash-raw-ok' },
    )
    const json = JSON.stringify(frames)
    expect(json).toContain('bash-raw-ok')
    expect(json).not.toContain('SANDBOX_UNAVAILABLE')
  }, 60_000)
})