// server/providers/native/tools/bash.ts
import { spawn } from 'node:child_process'
import { captureBirthTime } from '../../../win32-job.js'
import { ToolInputError, type ToolDef } from './types.js'
import { sandboxUnavailableText } from '../sandbox-types.js'
import { withSandboxEscalationSchema } from '../../../../shared/sandbox-escalation.js'
import { resolveBashShell } from './shell.js'
import { CappedOutput, killTree, HEAD_CHARS, TAIL_CHARS, TRUNCATION_MARK } from './process-output.js'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000

let cachedShell: string | undefined

/** Resolved once per process; resolution failure throws a loud config error
 *  (the Bash tool is unusable without a shell). */
function shellPath(): string {
  return (cachedShell ??= resolveBashShell())
}

/** Head+tail truncation for command / tool output: keeps the first
 *  `HEAD_CHARS` and the last `TAIL_CHARS` characters. Shared with the MCP
 *  connection manager so an MCP tool result is bounded the same way. */
export function capToolText(text: string): string {
  if (text.length <= HEAD_CHARS + TAIL_CHARS) return text
  return text.slice(0, HEAD_CHARS) + `\n${TRUNCATION_MARK}\n` + text.slice(-TAIL_CHARS)
}

export type BashInput = {
  command: string
  /** Model-authored UI label: what the command does, phrased as a bare verb
   *  phrase that completes "Allow the assistant to …". Optional at runtime —
   *  it only feeds the permission prompt's intent line, never execution. */
  description?: string
  timeout_ms?: number
  run_in_background?: boolean
}

/** Total input validation, shared by the loop's pre-registration `validate`
 *  hook and `run` (direct calls). Throws ToolInputError on malformed input so a
 *  bad call never registers a background record (the loop validates before
 *  describe()/runForeground — a detached record whose run then throws would
 *  inject a completion with an undefined description). `description` is
 *  deliberately NOT validated (or schema-required): it is a permission-prompt
 *  label, and hook `updatedInput` rewrites are schema-checked — a UI label must
 *  not fail a legitimate hook rewrite, and its absence degrades that line,
 *  never the command. */
function validateBashInput(input: BashInput): void {
  if (typeof input.command !== 'string' || input.command.trim() === '') {
    throw new ToolInputError('command is required')
  }
  if (input.timeout_ms !== undefined && (typeof input.timeout_ms !== 'number' || !Number.isFinite(input.timeout_ms))) {
    throw new ToolInputError('timeout_ms must be a finite number')
  }
}

const bashSandboxed = process.platform !== 'win32'

const bashSchema = {
  type: 'object',
  properties: {
    description: {
      type: 'string',
      description:
        'Always provide this field. Clear, concise description of what this command does, ' +
        "in the language of the user's request: a bare verb phrase that completes " +
        '"Allow the assistant to …" — active voice, 5-10 words (shown in the permission prompt). ' +
        'Examples: "ls" → "list files in the current directory"; "git status" → "show working tree status"; ' +
        '"npm install" → "install package dependencies".',
    },
    command: { type: 'string', description: 'The shell command to run.' },
    timeout_ms: { type: 'number', description: `Kill the command after this many ms. Defaults to ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}.` },
    run_in_background: {
      type: 'boolean',
      description:
        'Set to true to run this command in the background: the call returns immediately with a task id ' +
        'instead of waiting. The command then reports its own output and exit through a completion ' +
        'notification, so do not follow it with a sleep loop or a poll. Use for long-running commands ' +
        '(servers, watches) so the turn can continue. Defaults to false.',
    },
  },
  required: ['command'],
}

export const bashTool: ToolDef<BashInput> = {
  name: 'Bash',
  sandboxed: bashSandboxed,
  ...(bashSandboxed ? { sandboxEscalation: 'command' as const } : {}),
  description: 'Run a shell command and return its output. Every call starts in the session working directory; a `cd` does not carry over to the next call, and shell state (env vars, functions) does not persist.',
  guidance: 'Check the [exit code: N] marker on every bash result; investigate failures before moving on. Maintain the working directory by using absolute paths; use `cd` only when the user explicitly requests it. Never prepend `cd <working-directory>` to a command — it already runs in the session working directory, so the prefix is redundant (this applies to `git` commands especially).',
  promptOrder: 90,
  schema: bashSandboxed ? withSandboxEscalationSchema(bashSchema, 'command') : bashSchema,
  backgroundable: {
    taskType: 'shell',
    describe: (input) => input.command,
    shouldBackground: (input) => input.run_in_background === true,
  },
  validate: validateBashInput,
  async run(input, ctx) {
    validateBashInput(input)
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(input.timeout_ms ?? DEFAULT_TIMEOUT_MS)))
    let argv = [shellPath(), '-c', input.command]
    let env = process.env
    if (ctx.sandbox) {
      try {
        const confined = await ctx.sandbox.confine(argv)
        argv = confined.argv
        env = confined.env
      } catch (err) {
        // Fail closed: a configured sandbox whose backend cannot enforce the
        // policy must not run the command unconfined.
        return { text: sandboxUnavailableText(err), isError: true }
      }
    }
    return new Promise((resolvePromise) => {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: ctx.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      // Spawn-time creation identity: the win32 tree kill refuses a PID whose
      // live creation time no longer matches (PID reuse fence).
      const birthTime = process.platform === 'win32' && child.pid !== undefined
        ? captureBirthTime(child.pid)
        : null
      const stdout = new CappedOutput()
      const stderr = new CappedOutput()
      let timedOut = false
      let settled = false
      const settle = (result: { text: string; isError?: boolean; exitCode?: number }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ctx.signal.removeEventListener('abort', onAbort)
        resolvePromise(result)
      }
      const kill = () => {
        killTree(child, birthTime)
        // The killed tree's stdio pipes can outlive the processes by seconds;
        // our read ends must not keep the call (or the event loop) waiting.
        child.stdout?.destroy()
        child.stderr?.destroy()
      }
      const onAbort = () => {
        kill()
        settle({ text: 'command aborted', isError: true })
      }
      child.stdout.on('data', (d: Buffer) => {
        stdout.push(d)
        ctx.onOutput?.('stdout', d)
      })
      child.stderr.on('data', (d: Buffer) => {
        stderr.push(d)
        ctx.onOutput?.('stderr', d)
      })
      // Settle on the kill, not on 'close': at this point the command has
      // already been terminated, and waiting for the pipes to drain would let
      // a long-running child hold the tool call open past its timeout.
      const timer = setTimeout(() => {
        timedOut = true
        kill()
        settle({ text: `command timed out after ${timeoutMs}ms\n${capToolText(stdout.text() + stderr.text())}`, isError: true })
      }, timeoutMs)
      ctx.signal.addEventListener('abort', onAbort, { once: true })
      child.on('error', (err) => {
        settle({ text: `failed to spawn: ${err.message}`, isError: true })
      })
      child.on('close', (code) => {
        if (timedOut) return
        const combined = capToolText((stdout.text() + (stderr.text() ? '\n' + stderr.text() : '')).trimEnd())
        settle({ text: `${combined}\n[exit code: ${code ?? -1}]`, exitCode: code ?? -1 })
      })
    })
  },
}
