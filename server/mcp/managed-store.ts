// Persistent OAuth state for plugin-managed MCP servers (connectors).
//
// Separate from the user's `mcp-config.json`: managed servers are registered
// at plugin activation and never editable in the MCP settings form, but their
// grants must survive plugin disable/uninstall and be shared by the web and
// desktop hosts. Records are keyed by credential key (default
// `mcp-client/<server>`), so a reinstalled connector reuses its grant.

import { promises as fs } from 'node:fs'
import { JsonFileStore, DEFAULT_DIR_NAME, type JsonFileStoreOptions } from '../json-file-store.js'
import { isMcpOAuthState, type StoredMcpOAuthState } from '../mcp-config.js'
import { createLogger } from '../log.js'

const log = createLogger('mcp-connectors')

export interface ManagedMcpRecord {
  credentialKey: string
  /** The managed server name that last used this credential key. */
  server?: string
  oauth?: StoredMcpOAuthState
  updatedAt: number
}

export type ManagedMcpFile = Record<string, ManagedMcpRecord>

export function managedMcpCredentialKey(server: string): string {
  return `mcp-client/${server}`
}

export class ManagedMcpStore extends JsonFileStore<ManagedMcpRecord> {
  private readonly onDiskFile: string

  constructor(opts: JsonFileStoreOptions = {}) {
    super(opts, 'mcp-connectors.json', DEFAULT_DIR_NAME, 'mcp-connectors')
    this.onDiskFile = this.file
  }

  protected override get sharedAcrossProcesses(): boolean {
    return true
  }

  protected override get tracksRemoteChanges(): boolean {
    return true
  }

  protected getKey(record: ManagedMcpRecord): string {
    return record.credentialKey
  }

  protected parseItems(raw: string): ManagedMcpRecord[] {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      log.warn(`${this.onDiskFile} is not valid JSON; ignoring: ${(err as Error).message}`)
      return []
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn(`${this.onDiskFile} is not an object; ignoring`)
      return []
    }
    const entries: ManagedMcpRecord[] = []
    for (const [key, value] of Object.entries(parsed as ManagedMcpFile)) {
      const record = coerceManagedMcpRecord(value, key)
      if (record) entries.push(record)
    }
    return entries
  }

  protected serializeForWrite(items: ManagedMcpRecord[]): unknown {
    const record: ManagedMcpFile = {}
    for (const item of items) record[item.credentialKey] = item
    return record
  }

  /** Load from disk. Missing or corrupt file → empty store. */
  async load(): Promise<ManagedMcpRecord[]> {
    try {
      const raw = await fs.readFile(this.file, 'utf8')
      const entries = this.parseItems(raw)
      this.initEntries(entries)
      return entries
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code === 'ENOENT') return []
      log.warn(`failed to read ${this.file}: ${e.message}`)
      return []
    }
  }
}

function coerceManagedMcpRecord(raw: unknown, fallbackKey?: string): ManagedMcpRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const credentialKey = typeof r.credentialKey === 'string' && r.credentialKey.trim()
    ? r.credentialKey.trim()
    : typeof fallbackKey === 'string' && fallbackKey.trim()
      ? fallbackKey.trim()
      : null
  if (!credentialKey) return null
  const record: ManagedMcpRecord = {
    credentialKey,
    updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : Date.now(),
  }
  if (typeof r.server === 'string' && r.server) record.server = r.server
  if (isMcpOAuthState(r.oauth)) record.oauth = r.oauth
  return record
}
