import { CliError, type CliGroup } from './types.js'
import type { ParsedOptions } from './parser.js'
import type { SandboxCleanupResult } from '../sandbox/windows-acl/cleanup.js'

async function runCleanup(_ctx: { stateDir: string }, parsed: ParsedOptions): Promise<SandboxCleanupResult> {
  if (process.platform !== 'win32') throw new CliError('sandbox cleanup is Windows-only', 2)
  const dir = parsed.positionals[0]
  if (dir === undefined) throw new CliError('expected a workspace directory', 2)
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
