// Connector platform contracts shared by the host runtime, the account
// registry, and (mirrored in packages/plugin-api) plugin authors.
//
// A connector plugin declares `contributes.connector` in its manifest and
// registers one of two host services at activation:
//   - ctx.mcpServers: a host-managed global MCP server + OAuth account
//   - ctx.cliAccounts: a vendor CLI + account operations
// Both produce one host-side account entry rendered by the Plugin Center, and
// upstream-skill registrations feed the skill catalog through the existing
// session contribution sources.

import type { LocalizedText } from './localized-text.js'
import type { SkillRecord } from '../skills.js'

export const CONNECTOR_KINDS = ['mcp', 'cli'] as const
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number]

/** Managed MCP server names are stable: tool FQNs (`mcp__<server>__*`) and
 *  credential keys derive from them. */
export const MANAGED_MCP_SERVER_NAME = /^[a-z][a-z0-9-]{0,31}$/

export function isValidManagedMcpServerName(name: string): boolean {
  return MANAGED_MCP_SERVER_NAME.test(name)
}

export function mcpAccountKey(server: string): string {
  return `mcp:${server}`
}

export function cliAccountKey(name: string): string {
  return `cli:${name}`
}

// ── Managed MCP ───────────────────────────────────────────────────────

export interface ManagedMcpTransport {
  type: 'http' | 'sse'
  url: string
}

export interface ManagedMcpOAuth {
  /** Stable credential key; defaults to `mcp-client/<server>`. */
  credentialKey?: string
  scopes?: string[]
  clientId?: string
}

export interface ManagedMcpServerEntry {
  server: string
  transport: ManagedMcpTransport
  oauth?: ManagedMcpOAuth
  /** Static request headers (never long-lived tokens — those go through OAuth). */
  headers?: Record<string, string>
  title?: LocalizedText
}

export type ManagedMcpServerStatus = 'pending' | 'connected' | 'needs-auth' | 'failed' | 'disabled'

export interface ManagedMcpServerSnapshot {
  status: ManagedMcpServerStatus
  error?: string
}

export interface ManagedMcpServerHandle {
  readonly serverName: string
  snapshot(): ManagedMcpServerSnapshot
  observe(listener: () => void): () => void
  check(): Promise<void>
  retry(): Promise<void>
  dispose(): void
}

// ── Connector account display ─────────────────────────────────────────

export const CONNECTOR_ACCOUNT_PHASES = [
  'checking',
  'connecting',
  'connected',
  'disconnected',
  'unavailable',
] as const
export type ConnectorAccountPhase = (typeof CONNECTOR_ACCOUNT_PHASES)[number]

export type ConnectorAccountButtonAction =
  | { kind: 'start'; operation: string }
  | { kind: 'cancel' }
  | { kind: 'open-auth' }

export interface ConnectorAccountButton {
  id: string
  action: ConnectorAccountButtonAction
  /** Overrides the shared default label for the action/phase. */
  label?: LocalizedText
  /** Ask for confirmation with this message before starting. */
  confirm?: LocalizedText
  disabled?: boolean
}

export interface ConnectorAccountDisplay {
  phase: ConnectorAccountPhase
  detail?: LocalizedText
  /** Phase refinement for shared client copy (e.g. 'expired' | 'failed'). */
  reason?: string
  buttons: ConnectorAccountButton[]
  /** Operation the activation banner's connect button starts. */
  activation?: { operation: string }
}

/** Plugin-provided wording for the activation banner. Omitted fields fall
 *  back to the shared client dictionary. */
export interface ConnectorAccountActivationCopy {
  title?: LocalizedText
  body?: LocalizedText
  connect?: LocalizedText
}

/** Service-naming copy for an account section. Shared lifecycle words live in
 *  the client dictionary; these keys only appear where the plugin's own words
 *  are needed. */
export interface ConnectorAccountCopy {
  title: LocalizedText
  hint?: LocalizedText
  connect?: LocalizedText
  connected?: LocalizedText
  disconnected?: LocalizedText
  activation?: ConnectorAccountActivationCopy
  [key: string]: LocalizedText | ConnectorAccountActivationCopy | undefined
}

// ── CLI accounts ──────────────────────────────────────────────────────

export interface CliCommandResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export interface CliRunOptions {
  /** Waits for the user (sign-in / scan): host grants the long deadline. */
  awaitsUser?: boolean
  /** Lines from stdout/stderr as they arrive (\n, \r\n and lone \r end a line). */
  onLine?: (line: string) => void
}

export interface CliAccountControl<Account> {
  /** Run the registered CLI once. Gated by process.execute and serialized per
   *  registration; resolves with raw output for the plugin to parse. */
  run(command: string, args?: readonly string[], options?: CliRunOptions): Promise<CliCommandResult>
  /** Move to another operation phase (withdraws the previous authorization URL). */
  stage(phase: string): void
  /** Offer an authorization URL; host accepts only HTTPS on authorizationHosts. */
  offer(url: string): boolean
  /** Replace the account state. */
  publish(account: Account): void
}

export interface CliPrepareStep<Account> {
  phase: string
  unprepared: Account
  ready(): boolean | Promise<boolean>
  run(signal: AbortSignal): Promise<void>
}

export interface CliAccountRegistration<Account = unknown, OpKind extends string = string> {
  /** Short plugin/service name: log prefix and runtime-context prefix. */
  name: string
  cli: {
    product: string
    program: string
    /** Absolute executable path; may resolve lazily once `prepare` is ready. */
    executable: string | (() => string)
    /** Skill scripts call `program` by name (adds the PATH hint line). */
    scripts?: boolean
  }
  prepare?: CliPrepareStep<Account>
  account: Account
  check: OpKind
  cancellable: readonly OpKind[]
  /** Lowercase ASCII / punycode hosts allowed for authorization URLs. */
  authorizationHosts: readonly string[]
  perform(kind: OpKind, control: CliAccountControl<Account>, signal: AbortSignal): Promise<void>
  operations(): readonly OpKind[]
  copy: ConnectorAccountCopy
  present(account: Account): ConnectorAccountDisplay
}

export interface CliAccountHandle<Account = unknown> {
  snapshot(): Account
  publish(account: Account): void
  refresh(): Promise<void>
  dispose(): void
}

// ── Upstream skills ───────────────────────────────────────────────────

export interface UpstreamSkillSet {
  /** `owner/repo` on GitHub. */
  repository: string
  /** Full commit SHA. */
  commit: string
  /** Directory inside the repository to keep. */
  directory: string
  /** Relative paths inside `directory` to drop. */
  exclude?: string[]
  /** License file path that must exist in the kept set. */
  license: string
  /** Upper bound in bytes for the kept files. */
  bytes: number
  /** Digest over the kept files (see the upstream-skills design). */
  sha256: string
}

export interface UpstreamSkillRegistration {
  /** Provider name: cache subdirectory and log prefix. */
  name: string
  /** Absolute path to the entry SKILL.md inside the plugin package. */
  entry: string
  set: UpstreamSkillSet
  /** Prepared local directory (no download when set). */
  skillsDir?: string
}

export interface UpstreamSkillHandle {
  readonly directory: string | undefined
  installed(): boolean
  install(signal?: AbortSignal): Promise<void>
  /** Entry skill record once installed (scope 'plugin', baseDir = directory). */
  entrySkill(): SkillRecord | null
  dispose(): void
}
