// PowerShell tool (Windows only).
//
// The Windows counterpart to the Bash tool: one fresh `powershell.exe`
// process per call, cwd = the session working directory, bounded output,
// abort tree-kill, foreground-timeout promotion to the background, and the
// same backgroundable shell contract.
//
// `-Command` is passed as ONE argv element (no cmd.exe quoting layer). The
// UTF-8 preamble mirrors DSH's pwsh executor: Windows PowerShell 5.1 writes
// redirected output in the OEM codepage without it (CP936/GBK on a Chinese
// host), which would mojibake both the tool result and the task-output pane.
// pwsh 7 defaults to UTF-8 and is unaffected. The statements ride on line 1
// after `; ` separators so PowerShell error line numbers stay accurate.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ToolInputError, type ToolDef } from './types.js'
import { sandboxUnavailableText } from '../sandbox-types.js'
import { withSandboxEscalationSchema } from '../../../../shared/sandbox-escalation.js'
import { CappedOutput, HEAD_CHARS, TAIL_CHARS, TRUNCATION_MARK } from './process-output.js'
import { armForegroundWait, resolveTimeoutMs, TIMEOUT_MS_DESCRIPTION } from './shell-timeout.js'
import { spawnTracked } from '../../../process-tree.js'

export const ENCODING_PREAMBLE =
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); '

/** Bytes → text rules shared with the Bash tool: head+tail truncation with a
 *  visible marker; exported so the task manager and tests use one contract. */
export function capToolText(text: string): string {
  if (text.length <= HEAD_CHARS + TAIL_CHARS) return text
  return text.slice(0, HEAD_CHARS) + `\n${TRUNCATION_MARK}\n` + text.slice(-TAIL_CHARS)
}

export interface PowerShellResolutionDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
}

/** Locate the PowerShell executable.
 *
 *  `CLAUDE_CODE_POWERSHELL_PATH` wins when set (and must exist — a broken
 *  override is a loud config error, never a silent fallback to another
 *  shell). Otherwise the in-box Windows PowerShell 5.1 is preferred because
 *  it is present on every supported Windows and is what the ACL sandbox was
 *  verified against (S0, 2026-12-14); PowerShell 7 standard install roots are
 *  the fallback for hosts without 5.1. */
export function resolvePowerShellPath(deps: PowerShellResolutionDeps = {}): string {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') throw new Error('PowerShell is only available on Windows')
  const env = deps.env ?? process.env
  const exists = deps.exists ?? existsSync

  const configured = env.CLAUDE_CODE_POWERSHELL_PATH
  if (configured) {
    if (exists(configured)) return configured
    throw new Error(`PowerShell not found at CLAUDE_CODE_POWERSHELL_PATH: ${configured}`)
  }

  const systemRoot = env.SystemRoot ?? (env.SystemDrive ? `${env.SystemDrive}\\Windows` : 'C:\\Windows')
  const candidates = [
    join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ...powershell7Candidates(env),
  ]
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  throw new Error(
    'Windows PowerShell not found: expected %SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe '
    + 'or set CLAUDE_CODE_POWERSHELL_PATH',
  )
}

function powershell7Candidates(env: NodeJS.ProcessEnv): string[] {
  const roots = [env.ProgramFiles, env.ProgramW6432]
  const candidates: string[] = []
  for (const root of roots) {
    if (!root) continue
    candidates.push(join(root, 'PowerShell', '7', 'pwsh.exe'))
    candidates.push(join(root, 'PowerShell', '7-preview', 'pwsh.exe'))
  }
  return candidates
}

let cachedPowerShell: string | undefined

/** Resolved once per process; a resolution failure throws a loud config error
 *  (the PowerShell tool is unusable without the executable). */
function powershellPath(): string {
  return (cachedPowerShell ??= resolvePowerShellPath())
}

export type PowerShellInput = {
  command: string
  /** Model-authored UI label: what the command does, phrased as a bare verb
   *  phrase that completes "Allow the assistant to …". Optional at runtime —
   *  it only feeds the permission prompt's intent line, never execution. */
  description?: string
  timeout_ms?: number
  run_in_background?: boolean
}

/** Same total validation contract as Bash: malformed input throws
 *  ToolInputError so the loop fails the call before registering a background
 *  record, and a hook's `updatedInput` rewrite is never gated on the UI-only
 *  description field. */
function validatePowerShellInput(input: PowerShellInput): void {
  if (typeof input.command !== 'string' || input.command.trim() === '') {
    throw new ToolInputError('command is required')
  }
  if (input.timeout_ms !== undefined && (typeof input.timeout_ms !== 'number' || !Number.isFinite(input.timeout_ms))) {
    throw new ToolInputError('timeout_ms must be a finite number')
  }
}

export const powershellTool: ToolDef<PowerShellInput> = {
  name: 'PowerShell',
  sandboxed: true,
  sandboxEscalation: 'command',
  description: 'Run a PowerShell command and return its output. Every call starts in the session working directory; a `cd` does not carry over to the next call, and shell state (variables, functions) does not persist.',
  guidance: 'Use PowerShell for Windows-native commands and scripts; Bash runs Git Bash. Check the [exit code: N] marker on every PowerShell result; investigate failures before moving on. Use native Windows paths (C:\\...); maintain the working directory by using absolute paths, and use `cd` only when the user explicitly requests it. Never prepend `cd <working-directory>` to a command — it already runs in the session working directory.',
  promptOrder: 91,
  schema: withSandboxEscalationSchema({
    type: 'object',
    properties: {
      description: {
        type: 'string',
        description:
          'Always provide this field. Clear, concise description of what this command does, ' +
          "in the language of the user's request: a bare verb phrase that completes " +
          '"Allow the assistant to …" — active voice, 5-10 words (shown in the permission prompt). ' +
          'Examples: "Get-Location" → "show the working directory"; "Get-ChildItem" → "list directory contents".',
      },
      command: { type: 'string', description: 'The PowerShell command to run.' },
      timeout_ms: { type: 'number', description: TIMEOUT_MS_DESCRIPTION },
      run_in_background: {
        type: 'boolean',
        description:
          'Set to true to run this command in the background: the call returns immediately with a task id ' +
          'instead of waiting. The command then reports its own output and exit through a completion ' +
          'notification, so do not follow it with a sleep loop or a poll. Use for long-running commands ' +
          '(servers, watches) so the turn can continue. A background command has no timeout — stop it with ' +
          'TaskStop if needed. Anything left behind when the call ends ' +
          '(Start-Process, background jobs) is killed, so use this flag instead of detaching processes. Defaults to false.',
      },
    },
    required: ['command'],
  }, 'command'),
  backgroundable: {
    taskType: 'shell',
    describe: (input) => input.command,
    shouldBackground: (input) => input.run_in_background === true,
  },
  validate: validatePowerShellInput,
  async run(input, ctx) {
    validatePowerShellInput(input)
    const timeoutMs = resolveTimeoutMs(input.timeout_ms)
    let argv = [powershellPath(), '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${ENCODING_PREAMBLE}${input.command}`]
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
      const tracked = spawnTracked(argv[0], argv.slice(1), {
        cwd: ctx.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const child = tracked.child
      const stdout = new CappedOutput()
      const stderr = new CappedOutput()
      let timedOut = false
      let settled = false
      const settle = (result: { text: string; isError?: boolean; exitCode?: number }) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        ctx.signal.removeEventListener('abort', onAbort)
        tracked.dispose()
        resolvePromise(result)
      }
      const kill = () => {
        tracked.kill()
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
      const timer = armForegroundWait({
        runInBackground: input.run_in_background === true,
        timeoutMs,
        hasExited: () => child.exitCode !== null || child.signalCode !== null,
        ...(ctx.promoteToBackground ? { promoteToBackground: ctx.promoteToBackground } : {}),
        onDeadline: () => {
          timedOut = true
          kill()
          // Settle on the kill, not on 'close': at this point the command has
          // already been terminated, and waiting for the pipes to drain would let
          // a long-running child hold the tool call open past its timeout.
          settle({ text: `command timed out after ${timeoutMs}ms\n${capToolText(stdout.text() + stderr.text())}`, isError: true })
        },
      })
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
