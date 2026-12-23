import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CliError, type CliGroup } from './types.js'
import type { ParsedOptions } from './parser.js'
import type { SandboxCleanupResult } from '../sandbox/windows-acl/cleanup.js'
import { resolveNativeRunnerExePath } from '../sandbox/windows-acl/native-runner.js'

const execFileAsync = promisify(execFile)

async function runNativeCleanup(exe: string, dir: string): Promise<SandboxCleanupResult> {
  try {
    const { stdout } = await execFileAsync(exe, ['cleanup', dir], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 30_000,
    })
    const parsed = JSON.parse(stdout.trim()) as Partial<SandboxCleanupResult>
    if (
      typeof parsed.dir !== 'string' ||
      typeof parsed.sid !== 'string' ||
      typeof parsed.cleaned !== 'boolean'
    ) {
      throw new CliError(`native sandbox cleanup returned an unexpected result: ${stdout.trim()}`, 2)
    }
    return { dir: parsed.dir, sid: parsed.sid, cleaned: parsed.cleaned }
  } catch (err) {
    if (err instanceof CliError) throw err
    const detail = (err as { stderr?: string; message?: string }).stderr?.trim() ||
      (err as Error).message ||
      String(err)
    throw new CliError(`sandbox cleanup failed: ${detail}`, 2)
  }
}

async function runCleanup(_ctx: { stateDir: string }, parsed: ParsedOptions): Promise<SandboxCleanupResult> {
  if (process.platform !== 'win32') throw new CliError('sandbox cleanup is Windows-only', 2)
  const dir = parsed.positionals[0]
  if (dir === undefined) throw new CliError('expected a workspace directory', 2)
  const nativeRunner = resolveNativeRunnerExePath()
  if (nativeRunner) return runNativeCleanup(nativeRunner, dir)
  const { revokeWorkspaceGrant } = await import('../sandbox/windows-acl/cleanup.js')
  return revokeWorkspaceGrant(dir)
}

export const sandboxGroup: CliGroup = {
  name: 'sandbox',
  summary: 'Inspect or clean up the process-sandbox permissions',
  subcommands: [
    {
      name: 'cleanup',
      usage: 'cleanup <dir>',
      description: 'Remove the standing workspace ACE this app added for a workspace (never touches other ACEs).',
      parseSpec: { minPositional: 1, maxPositional: 1 },
      run: runCleanup,
      render: (data) => {
        const r = data as SandboxCleanupResult
        return `${r.cleaned ? 'removed' : 'no matching ACE'} for ${r.sid}\nworkspace: ${r.dir}`
      },
    },
  ],
}
