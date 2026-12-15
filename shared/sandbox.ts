// Sandbox vocabulary shared by the host and the client.
//
// The sandbox is a FILE-EFFECT boundary for model-initiated processes: the
// `workspace-write` mode confines the platform's sandboxed shell tools
// (Bash/Monitor on Linux and macOS, PowerShell on Windows) to the session
// working directory, the user's additional directories, and the platform's
// temp area. It does not cover reads, network, process visibility, MCP server
// processes, user commands, hooks or the terminal.
//
// `off` is the bypassPermissions mapping and the explicit opt-out: the tools
// run exactly as before. The built-in config default is `workspace-write`.
// The host owns execution types; this module stays neutral so the client can
// render status without importing server code.

export type SandboxMode = 'off' | 'workspace-write'

export type SandboxEnforcement = 'full' | 'partial'

/** The confined-process backends the host can select. */
export type SandboxBackend = 'windows-acl' | 'bwrap' | 'landlock' | 'seatbelt'

export const SANDBOX_MODES: readonly SandboxMode[] = ['off', 'workspace-write']

export function isSandboxMode(value: unknown): value is SandboxMode {
  return value === 'off' || value === 'workspace-write'
}

/** A session-visible projection of the effective sandbox. `unavailableReason`
 *  is set when the configured mode is `workspace-write` but no backend can
 *  enforce it on this host — tools fail closed with SANDBOX_UNAVAILABLE. */
export interface SandboxStatus {
  mode: Exclude<SandboxMode, 'off'>
  /** Omitted when no backend can enforce the configured mode. */
  enforcement?: SandboxEnforcement
  backend: SandboxBackend | null
  unavailableReason?: string
}