// Per-plugin declarative configuration persistence.
//
// Stores the user-edited values for the manifest's
// `contributes.configuration.properties` under
// <stateDir>/app-plugins/data/<id>/config.json. Both hosts share this file;
// reads cache by file revision, and writes are read-merge-write under the
// shared file lock so one host's edit cannot erase the other's keys.

import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLogger } from '../log.js'
import { writeAtomic } from '../json-file-store.js'
import { applyConfigDefaults, validateConfigValue, type ConfigValue } from '../../shared/app-plugins/configuration.js'
import type { PluginConfigurationProperty } from '../../shared/app-plugins/contributions.js'
import { jsonFileRevision, withJsonFileLock } from './json-file-lock.js'

const log = createLogger('app-plugins:config')

export class ConfigurationStore {
  private cache: Record<string, unknown> | null = null
  private revision: string | undefined
  /** In-flight load so concurrent first-access calls share one read. */
  private loading: Promise<void> | null = null

  constructor(
    private readonly pluginId: string,
    private readonly dataDir: string,
  ) {}

  private file(): string {
    return join(this.dataDir, 'config.json')
  }

  private async readFromDisk(): Promise<Record<string, unknown>> {
    try {
      const raw = await fs.readFile(this.file(), 'utf8')
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code !== 'ENOENT') log.warn(`[${this.pluginId}] failed to read config: ${e.message}`)
      return {}
    }
  }

  private async load(): Promise<Record<string, unknown>> {
    if (this.loading) return this.loading.then(() => this.cache!)
    const revision = await jsonFileRevision(this.file())
    if (this.cache && revision === this.revision) return this.cache
    this.loading = (async () => {
      this.cache = await this.readFromDisk()
      const after = await jsonFileRevision(this.file())
      // A write between the revision probe and the read leaves content whose
      // revision we cannot trust; force the next get to read again.
      this.revision = revision === after ? after : undefined
    })().finally(() => {
      this.loading = null
    })
    await this.loading
    return this.cache!
  }

  /** Read with defaults applied. A config written by the other host is
   *  picked up when its file revision changed. */
  async get(props: PluginConfigurationProperty[]): Promise<Record<string, ConfigValue>> {
    const raw = await this.load()
    return applyConfigDefaults(props, raw)
  }

  /** Validate + merge `values` into the CURRENT on-disk config under the
   *  shared lock. Returns validation errors (empty on success) and whether the
   *  effective config changed, so the manager can skip a runtime reload. */
  async set(
    props: PluginConfigurationProperty[],
    values: Record<string, unknown>,
  ): Promise<{ errors: string[]; changed: boolean }> {
    const file = this.file()
    return withJsonFileLock(file, async () => {
      const loaded = await this.readFromDisk()
      const known = new Map(props.map((p) => [p.key, p]))
      const errors: string[] = []
      const next = { ...loaded }
      for (const [key, value] of Object.entries(values)) {
        const prop = known.get(key)
        if (!prop) continue // unknown key — drop
        const verr = validateConfigValue(prop, value)
        if (verr) {
          errors.push(verr.message)
          continue
        }
        // null/undefined → clear the stored key so the next read applies the
        // declared default (defaults only fill missing keys).
        if (value === null || value === undefined) {
          delete next[key]
        } else {
          next[key] = value
        }
      }
      if (errors.length > 0) return { errors, changed: false }
      // Compare the EFFECTIVE config: writing a declared default explicitly
      // (or clearing a stored key back to its default) leaves what a plugin
      // reads unchanged, so it must not trigger a service reload.
      const before = applyConfigDefaults(props, loaded)
      const after = applyConfigDefaults(props, next)
      const changed = !configsEqual(before, after)
      this.cache = changed ? next : loaded
      if (changed) await writeAtomic(dirname(file), file, next)
      this.revision = await jsonFileRevision(file)
      return { errors, changed }
    })
  }
}

/** Deep equality for persisted config values (JSON-serializable: string /
 *  number / boolean / string[] / nested objects). Key order is ignored. */
function configsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => configsEqual(v, b[i]))
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, unknown>
    const bo = b as Record<string, unknown>
    const ka = Object.keys(ao)
    const kb = Object.keys(bo)
    return ka.length === kb.length && ka.every((k) => configsEqual(ao[k], bo[k]))
  }
  return false
}