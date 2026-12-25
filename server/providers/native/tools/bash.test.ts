// server/providers/native/tools/bash.test.ts
import { describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeTaskManager, type TaskNotificationFacts } from '../task-manager.js'
import type { OperationalFrame } from '../vocabulary/live-frame.js'
import { runTurn, type LoopDeps } from '../loop.js'
import { defaultFrameContext } from '../../native-frames.js'
import type { CanonicalEvent } from '../canonical.js'
import { projectNativeHistoryToWire } from '../wire/wire-projection.js'
import { bashTool } from './bash.js'
import { ToolInputError } from './types.js'

const ctx = (cwd: string, signal = new AbortController().signal) => ({ cwd, signal })

describe('bashTool', () => {
  it('declares shell background metadata using the command as its description', () => {
    expect(bashTool.backgroundable?.taskType).toBe('shell')
    expect(bashTool.backgroundable?.describe({ command: 'sleep 10' })).toBe('sleep 10')
    // Opt-in only: absent/false keeps the foreground wait-for-output contract.
    expect(bashTool.backgroundable?.shouldBackground?.({ command: 'sleep 10', run_in_background: true })).toBe(true)
    expect(bashTool.backgroundable?.shouldBackground?.({ command: 'sleep 10', run_in_background: false })).toBe(false)
    expect(bashTool.backgroundable?.shouldBackground?.({ command: 'sleep 10' })).toBe(false)
  })

  it('description states execution semantics', () => {
    expect(bashTool.description).toBe('Run a shell command and return its output. Every call starts in the session working directory; a `cd` does not carry over to the next call, and shell state (env vars, functions) does not persist.')
  })

  it('guidance keeps exit-code rule and adds the absolute-path strategy', () => {
    expect(bashTool.guidance).toContain('[exit code: N]')
    expect(bashTool.guidance).toContain('absolute paths')
    expect(bashTool.guidance).toContain('Never prepend `cd <working-directory>`')
    expect(bashTool.guidance).not.toContain('permission prompt')
  })

  it('schema asks for a permission-prompt description without gating hook rewrites', () => {
    const schema = bashTool.schema as {
      properties: Record<string, { type?: string; description?: string }>
      required?: string[]
    }
    expect(schema.properties.description?.type).toBe('string')
    expect(schema.properties.description?.description).toContain("the language of the user's request")
    // NOT required: updatedInputRefusal schema-checks hook rewrites, and a UI
    // label must never fail a hook that only rewrites the command.
    expect(schema.required).toEqual(['command'])
  })

  it('advertises command escalation fields only when platform-sandboxed', () => {
    const schema = bashTool.schema as { properties: Record<string, unknown> }
    if (process.platform !== 'win32') {
      expect(bashTool.sandboxEscalation).toBe('command')
      expect(schema.properties.sandbox_permissions).toMatchObject({ type: 'string', enum: ['danger-full-access'] })
      expect(schema.properties.justification).toMatchObject({ type: 'string' })
    } else {
      expect(bashTool.sandboxEscalation).toBeUndefined()
      expect(schema.properties).not.toHaveProperty('sandbox_permissions')
      expect(schema.properties).not.toHaveProperty('justification')
    }
  })

  it('runs a command and appends the exit marker', async () => {
    const res = await bashTool.run({ command: 'echo hello' }, ctx(process.cwd()))
    expect(res.text).toContain('hello')
    expect(res.text.endsWith('[exit code: 0]')).toBe(true)
    expect(res.isError).toBeFalsy()
  })

  it('reports non-zero exit without is_error', async () => {
    const res = await bashTool.run({ command: 'exit 3' }, ctx(process.cwd()))
    expect(res.text.endsWith('[exit code: 3]')).toBe(true)
    expect(res.isError).toBeFalsy()
  })

  it('captures stderr', async () => {
    const res = await bashTool.run({ command: 'echo oops >&2' }, ctx(process.cwd()))
    expect(res.text).toContain('oops')
  })

  it('times out and kills the command without a task manager', async () => {
    const res = await bashTool.run({ command: 'sleep 5', timeout_ms: 200 }, ctx(process.cwd()))
    expect(res.isError).toBe(true)
    expect(res.text).toContain('timed out after 200ms')
  }, 10_000)

  it('promotes at the deadline instead of killing when the task manager claims the run', async () => {
    const promote = vi.fn((ms: number) => {
      expect(ms).toBe(150)
      return true
    })
    const res = await bashTool.run(
      { command: 'sleep 0.4; echo SURVIVED', timeout_ms: 150 },
      { ...ctx(process.cwd()), promoteToBackground: promote },
    )
    expect(promote).toHaveBeenCalledTimes(1)
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('SURVIVED')
    expect(res.text.endsWith('[exit code: 0]')).toBe(true)
  }, 15_000)

  it('falls back to the deadline kill when no background record can take the run', async () => {
    const res = await bashTool.run(
      { command: 'sleep 5', timeout_ms: 200 },
      { ...ctx(process.cwd()), promoteToBackground: () => false },
    )
    expect(res.isError).toBe(true)
    expect(res.text).toContain('timed out after 200ms')
  }, 10_000)

  it('a run_in_background command has no timeout deadline', async () => {
    const res = await bashTool.run(
      { command: 'sleep 0.3; echo BGDONE', timeout_ms: 50, run_in_background: true },
      ctx(process.cwd()),
    )
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('BGDONE')
    expect(res.text.endsWith('[exit code: 0]')).toBe(true)
  }, 15_000)

  it('rejects an empty command', async () => {
    await expect(bashTool.run({ command: '' }, ctx(process.cwd()))).rejects.toThrow(ToolInputError)
  })

  it('rejects a missing or non-string command', async () => {
    await expect(bashTool.run({} as never, ctx(process.cwd()))).rejects.toThrow(ToolInputError)
    await expect(bashTool.run({ command: 42 } as never, ctx(process.cwd()))).rejects.toThrow(ToolInputError)
  })

  it('rejects a non-number or non-finite timeout_ms', async () => {
    await expect(bashTool.run({ command: 'echo hi', timeout_ms: 'fast' as never }, ctx(process.cwd()))).rejects.toThrow(ToolInputError)
    await expect(bashTool.run({ command: 'echo hi', timeout_ms: NaN }, ctx(process.cwd()))).rejects.toThrow(ToolInputError)
    await expect(bashTool.run({ command: 'echo hi', timeout_ms: Infinity }, ctx(process.cwd()))).rejects.toThrow(ToolInputError)
  })

  it('exposes a total validate hook the loop calls before registration', () => {
    expect(() => bashTool.validate!({} as never)).toThrow(ToolInputError)
    expect(() => bashTool.validate!({ command: 42 } as never)).toThrow(ToolInputError)
    expect(() => bashTool.validate!({ command: '   ' })).toThrow(ToolInputError)
    expect(() => bashTool.validate!({ command: 'echo hi', timeout_ms: NaN })).toThrow(ToolInputError)
    expect(() => bashTool.validate!({ command: 'echo hi', timeout_ms: 'fast' as never })).toThrow(ToolInputError)
    expect(() => bashTool.validate!({ command: 'echo hi' })).not.toThrow()
    expect(() => bashTool.validate!({ command: 'echo hi', timeout_ms: 500, run_in_background: true })).not.toThrow()
  })

  it('truncates oversized output', async () => {
    const res = await bashTool.run({ command: 'seq 1 20000' }, ctx(process.cwd()))
    expect(res.text).toContain('...[truncated]...')
    expect(res.text.length).toBeLessThan(31_000)
  }, 15_000)
})

/** Poll until `process.kill(pid, 0)` throws — the process is gone. */
async function expectGone(pid: number, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
      await new Promise((r) => setTimeout(r, 20))
    } catch {
      return
    }
  }
  throw new Error(`pid ${pid} still alive after ${ms}ms`)
}

/** Reserve a free localhost port, release it, and return the number. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

/** Can a TCP client connect to the port right now? */
function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: 'localhost', port })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(500, () => done(false))
  })
}

/** Poll until something accepts connections on the port. */
async function expectPortListening(port: number, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await canConnect(port)) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`port ${port} never accepted connections`)
}

/** Poll until nothing accepts connections on the port. */
async function expectPortClosed(port: number, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (!(await canConnect(port))) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`port ${port} is still accepting connections`)
}

describe.runIf(process.platform === 'win32')('bashTool win32 tree kill', () => {
  // Git Bash's bash.exe is a launcher: the real shell and the command run as
  // descendants, so the kill must take the whole tree — a direct-child kill
  // would leave the sleeping node process behind. The timeout trigger is used
  // because its result carries the captured stdout (the descendant's pid
  // line); the abort result discards output. Both triggers call the same
  // killTree. The script-file shape keeps quoting out of the shell's parser
  // (same convention as exec.test.ts).
  it('timeout kills the sleeping descendant, not just the shell launcher', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bash-tree-'))
    let descendantPid = 0
    try {
      await writeFile(join(dir, 't.js'), 'console.log(process.pid); setInterval(() => {}, 1000)', 'utf8')
      const res = await bashTool.run({ command: 'node t.js & wait', timeout_ms: 1500 }, ctx(dir))
      expect(res.isError).toBe(true)
      expect(res.text).toContain('timed out after 1500ms')
      const pidLine = /^(\d+)\r?$/m.exec(res.text)
      expect(pidLine).not.toBeNull()
      descendantPid = Number(pidLine![1])
      await expectGone(descendantPid)
    } finally {
      // Backstop: a failed assertion must not leak the sleeper.
      if (descendantPid > 0) {
        spawnSync('taskkill', ['/PID', String(descendantPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      }
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  // Regression for the 2026-12-22 session: the npx → cmd → vite tree's
  // ParentProcessId chain runs through a dead intermediate, so taskkill /T
  // rooted at the spawned bash pid reached only the outer bash and vite kept
  // listening. Job-object membership does not depend on that chain.
  it('timeout kills the whole npx → vite tree and frees its port', async () => {
    const port = await freePort()
    const run = bashTool.run(
      { command: `npx vite --port ${port} --strictPort`, timeout_ms: 6000 },
      ctx(process.cwd()),
    )
    // The port must actually be bound before the timeout — otherwise a failed
    // npx launch would make the closed-port assertion pass vacuously.
    try {
      await expectPortListening(port, 5000)
    } catch (err) {
      const late = await run
      throw new Error(`${err instanceof Error ? err.message : String(err)}; result: ${late.text.slice(0, 300)}`)
    }
    const res = await run
    expect(res.isError).toBe(true)
    expect(res.text).toContain('timed out after 6000ms')
    await expectPortClosed(port)
  }, 30_000)

  it('kills detached leftovers when the command exits normally', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bash-leftover-'))
    try {
      await writeFile(join(dir, 'sleeper.js'), 'console.log(process.pid); setInterval(() => {}, 1000)', 'utf8')
      // The subshell detaches the sleeper; bash sleeps so the sleeper can
      // print its pid, then exits normally. Strict cleanup must kill it.
      const res = await bashTool.run({ command: '(node sleeper.js &) ; sleep 0.5; echo started' }, ctx(dir))
      expect(res.isError).toBeFalsy()
      const pidLine = /^(\d+)\r?$/m.exec(res.text)
      expect(pidLine).not.toBeNull()
      await expectGone(Number(pidLine![1]))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)
})

describe('Bash input validation through the real loop', () => {
  it('a backgrounded call with a missing command is a clean error tool result — no background record, no injection', async () => {
    const injected: TaskNotificationFacts[] = []
    const managerFrames: OperationalFrame[] = []
    const manager = new NativeTaskManager((f) => managerFrames.push(f), (n) => injected.push(n))

    const start: CanonicalEvent = { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } }
    const scripts: CanonicalEvent[][] = [
      [
        start,
        { kind: 'block_start', index: 0, block: { type: 'tool_use', id: 'bash-1', name: 'Bash' } },
        { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: JSON.stringify({ run_in_background: true }) } },
        { kind: 'block_end', index: 0 },
        { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
      ],
      [
        start,
        { kind: 'block_start', index: 0, block: { type: 'text' } },
        { kind: 'block_delta', index: 0, delta: { type: 'text', text: 'recovered' } },
        { kind: 'block_end', index: 0 },
        { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
      ],
    ]
    let call = 0
    const requests: unknown[] = []
    const deps: LoopDeps = {
      stream: async function* (req) {
        requests.push(structuredClone(await projectNativeHistoryToWire(req.messages, {}, req.signal)))
        for (const ev of scripts[call++] ?? []) yield ev
      },
      tools: [bashTool],
      cwd: '/work',
      tasks: manager,
      requestPermission: async (_t, input) => ({ allowed: true, input }),
      emit: () => {},
      persistToolResult: () => {},
      system: 'SYS',
    }

    const res = await runTurn(
      deps, defaultFrameContext('sess'), [],
      { role: 'user', content: [{ type: 'text', text: 'go' }] }, 'm1', new AbortController().signal,
    )

    // The turn recovers via an error tool result, not an errored wake turn.
    expect(res.isError).toBe(false)
    expect(res.finalText).toBe('recovered')
    // The wire carries a clean ToolInputError tool result for the Bash call —
    // not the TaskOutput launch acknowledgement of a doomed background record.
    const lastMsg = (requests[1] as Array<{ role: string; content: Array<{ type: string; tool_use_id?: string; is_error?: boolean; content?: Array<{ text: string }> }> }>).at(-1)!
    const tr = lastMsg.content.find((b) => b.type === 'tool_result')!
    expect(tr.tool_use_id).toBe('bash-1')
    expect(tr.is_error).toBe(true)
    expect(tr.content![0].text).toContain('command is required')
    // Nothing was registered or injected: no lost failure notification, no
    // undefined-description wake (taskNotificationXml would throw on it).
    expect(managerFrames.some((f) => f.type === 'task/started')).toBe(false)
    expect(injected).toHaveLength(0)
    await expect(manager.output('bash-1', {}))
      .resolves.toMatchObject({ text: expect.stringContaining('Unknown'), isError: true })
  })
})

describe('Bash foreground timeout promotion through the real loop', () => {
  it('moves the command to the background at its deadline and delivers the real output as a task notification', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bash-promote-loop-'))
    try {
      const started = join(dir, 'started')
      const release = join(dir, 'release')
      const script = join(dir, 'late.cjs')
      await writeFile(script, [
        "const fs = require('node:fs')",
        'const [started, release] = process.argv.slice(2)',
        "fs.writeFileSync(started, 'started')",
        'const timer = setInterval(() => {',
        '  if (!fs.existsSync(release)) return',
        '  clearInterval(timer)',
        "  console.log('LATE-OUTPUT')",
        '}, 10)',
      ].join('\n'), 'utf8')
      const quote = (p: string) => `'${p.replaceAll("'", "'\\''")}'`
      const command = `node ${quote(script)} ${quote(started)} ${quote(release)}`

      const injected: TaskNotificationFacts[] = []
      const managerFrames: OperationalFrame[] = []
      const manager = new NativeTaskManager((f) => managerFrames.push(f), (n) => injected.push(n))

      const start: CanonicalEvent = { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } }
      const scripts: CanonicalEvent[][] = [
        [
          start,
          { kind: 'block_start', index: 0, block: { type: 'tool_use', id: 'promote-1', name: 'Bash' } },
          { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: JSON.stringify({ command, timeout_ms: 250 }) } },
          { kind: 'block_end', index: 0 },
          { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
        ],
        [
          start,
          { kind: 'block_start', index: 0, block: { type: 'text' } },
          { kind: 'block_delta', index: 0, delta: { type: 'text', text: 'still working' } },
          { kind: 'block_end', index: 0 },
          { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
        ],
      ]
      let call = 0
      const requests: unknown[] = []
      const deps: LoopDeps = {
        stream: async function* (req) {
          requests.push(structuredClone(await projectNativeHistoryToWire(req.messages, {}, req.signal)))
          for (const ev of scripts[call++] ?? []) yield ev
        },
        tools: [bashTool],
        cwd: dir,
        tasks: manager,
        requestPermission: async (_t, input) => ({ allowed: true, input }),
        emit: () => {},
        persistToolResult: () => {},
        system: 'SYS',
      }

      const res = await runTurn(
        deps, defaultFrameContext('sess'), [],
        { role: 'user', content: [{ type: 'text', text: 'go' }] }, 'm1', new AbortController().signal,
      )

      expect(res.isError).toBe(false)
      expect(res.finalText).toBe('still working')
      // The command is blocked on its release file, so the deadline fired: the
      // tool_result is the promotion acknowledgement — not an error, not the
      // command's output.
      const lastMsg = (requests[1] as Array<{ role: string; content: Array<{ type: string; tool_use_id?: string; is_error?: boolean; content?: Array<{ text: string }> }> }>).at(-1)!
      const tr = lastMsg.content.find((b) => b.type === 'tool_result')!
      expect(tr.tool_use_id).toBe('promote-1')
      expect(tr.is_error).toBe(false)
      expect(tr.content![0].text).toContain('moved to background task promote-1')
      expect(tr.content![0].text).not.toContain('LATE-OUTPUT')
      // Detach surfaced as a backgrounded shell task; no completion yet.
      expect(managerFrames).toContainEqual(expect.objectContaining({
        type: 'task/started', taskId: 'promote-1', taskType: 'local_bash', isBackgrounded: true,
      }))
      expect(injected).toHaveLength(0)

      // Let the promoted command finish: the real output arrives as the task
      // notification (the process survived the deadline; it was not killed).
      await writeFile(release, 'release', 'utf8')
      await vi.waitFor(() => expect(injected).toHaveLength(1), { timeout: 5000 })
      expect(injected[0]).toMatchObject({ taskId: 'promote-1', toolUseId: 'promote-1', status: 'completed' })
      expect(injected[0].result).toContain('LATE-OUTPUT')
      expect(injected[0].result).toContain('[exit code: 0]')
      expect(managerFrames).toContainEqual(expect.objectContaining({
        type: 'task/notification', taskId: 'promote-1', status: 'completed',
      }))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)
})

describe('bashTool sandbox seam', () => {
  const sandbox = (confine: (argv: readonly string[]) => Promise<{ argv: string[]; env: NodeJS.ProcessEnv; enforcement: 'full' | 'partial' }>) => ({
    mode: 'workspace-write' as const,
    workspaceRoot: process.cwd(),
    writableRoots: [],
    confine,
  })

  it('runs the argv returned by the sandbox', async () => {
    const confine = vi.fn(async (argv: readonly string[]) => ({ argv: [...argv], env: process.env, enforcement: 'full' as const }))
    const res = await bashTool.run(
      { command: 'echo sandboxed' },
      { ...ctx(process.cwd()), sandbox: sandbox(confine) },
    )
    expect(res.text).toContain('sandboxed')
    expect(res.text).toContain('[exit code: 0]')
    expect(confine).toHaveBeenCalledTimes(1)
    expect(confine.mock.calls[0][0].slice(1)).toEqual(['-c', 'echo sandboxed'])
  })

  it('fails closed before spawning when the backend is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bash-sandbox-'))
    try {
      const marker = join(dir, 'escaped.txt')
      const confine = vi.fn(async () => {
        throw new Error('no sandbox backend is available on this host')
      })
      const res = await bashTool.run(
        { command: `echo escaped > "${marker}"` },
        { ...ctx(dir), sandbox: sandbox(confine) },
      )
      expect(res.isError).toBe(true)
      expect(res.text).toContain('SANDBOX_UNAVAILABLE')
      expect(res.text).toContain('no sandbox backend')
      expect(existsSync(marker)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
