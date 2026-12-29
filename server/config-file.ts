// Config-file persistence: path-aware read/update helpers, cross-host lock,
// serialized write queue and atomic writes. Runtime state and normalization
// live in config.ts / config-normalize.ts; this module only owns file I/O.

import { promises as fs } from 'node:fs'
import { basename, dirname } from 'node:path'
import { writeAtomic } from './json-file-store.js'
import { acquireFileWriteLease } from './file-lease.js'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'

const log = createLogger('config')

/** Mutable fields the client is allowed to update via PUT /api/config. */
export const WRITABLE_CONFIG_KEYS = [
  'profiles',
  'activeProfileId',
  'maxUploadBytes',
  'historyCap',
  'maxGroupPanels',
  // Legacy alias ? still writable so an app-settings reset can clear it from
  // an old config.json alongside the canonical key.
  'maxOpenPanels',
  'workingStuckMs',
  'logToFile',
  'logLevel',
  'logScopes',
  'updateCheckRegistry',
  'updateCheckIntervalMs',
  'skillLoadMode',
  'enabledSkills',
  'autoClassifierModel',
  'autoClassifierTimeout',
  'smallFastModel',
  'claudeHooksPath',
  'showPinnedUserMessage',
  'autoRecap',
  'transcriptDetail',
  'rowGap',
  'textSpacing',
  'fontSize',
  'animationSpeed',
  'language',
  'cliDebug',
  'appToolsGit',
  'firstPartyTools',
  'maxOutputTokens',
  'fileSnapshots',
  // Nested kill switch, written as config.json's `mentions.payload.enabled`.
  // A dotted key keeps PUT /config and `cli config set` flat while the file
  // keeps the spec's shape; see NESTED_WRITABLE_PATHS.
  'mentions.payload.enabled',
  'autoStart',
  'fileSnapshotsMaxUntrackedBytes',
  // Nested process-sandbox mode, written as config.json's `sandbox.mode`.
  'sandbox.mode',
  // Nested automation scheduler switches, written as config.json's
  // `automations.enabled` / `automations.maxConcurrentRuns`.
  'automations.enabled',
  'automations.maxConcurrentRuns',
] as const

/** Dotted writable keys that live in a nested config.json object. */
const NESTED_WRITABLE_PATHS: Readonly<Record<string, readonly string[]>> = {
  'mentions.payload.enabled': ['mentions', 'payload', 'enabled'],
  'sandbox.mode': ['sandbox', 'mode'],
  'automations.enabled': ['automations', 'enabled'],
  'automations.maxConcurrentRuns': ['automations', 'maxConcurrentRuns'],
}

/** Set a nested value, creating only the objects on the path. */
function setNestedConfigValue(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  let node = target
  for (const segment of path.slice(0, -1)) {
    const next = node[segment]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      const fresh: Record<string, unknown> = {}
      node[segment] = fresh
      node = fresh
    } else {
      node = next as Record<string, unknown>
    }
  }
  node[path[path.length - 1]!] = value
}

/** Remove a nested value, pruning the now-empty parent objects so a reverted
 *  override does not leave `{ "mentions": { "payload": {} } }` behind. */
function deleteNestedConfigValue(
  target: Record<string, unknown>,
  path: readonly string[],
): void {
  const parents: Record<string, unknown>[] = [target]
  let node = target
  for (const segment of path.slice(0, -1)) {
    const next = node[segment]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) return
    node = next as Record<string, unknown>
    parents.push(node)
  }
  delete node[path[path.length - 1]!]
  for (let i = parents.length - 1; i > 0; i--) {
    if (Object.keys(parents[i]!).length > 0) break
    delete parents[i - 1]![path[i - 1]!]
  }
}

/** Parse raw config.json text. Shared by BOTH readers so they cannot disagree
 *  about what a valid config is ? one shape rule, defined once. */
export function tryParseConfigObject(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; why: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return { ok: false, why: (err as Error).message }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, why: 'valid JSON but not an object' }
  }
  return { ok: true, value: parsed as Record<string, unknown> }
}

/** Copy a config.json we could not use beside itself, so the caller can start
 *  clean WITHOUT destroying it. If even the backup fails there is nothing safe
 *  left to do: refuse the write with an actionable message rather than let a
 *  writer run over a file we could not preserve. */
async function backUpUnreadable(file: string, why: string): Promise<Record<string, unknown>> {
  // At most ONE backup: a persistently broken config plus repeatedly rejected
  // writes would otherwise stamp a fresh timestamped copy per attempt. The
  // first copy already preserves the original damage.
  const prefix = `${basename(file)}.unreadable-`
  let names: string[] = []
  try { names = await fs.readdir(dirname(file)) } catch { /* let copyFile surface it */ }
  if (names.some((n) => n.startsWith(prefix))) {
    log.warn(`config.json is unreadable (${why}); keeping the existing backup`)
    return {}
  }
  const backup = `${file}.unreadable-${Date.now()}`
  try {
    await fs.copyFile(file, backup)
  } catch {
    throw new HttpError(400, `${file} is unreadable (${why}) and could not be backed up ? fix or remove it, then retry`)
  }
  log.warn(`config.json was unreadable (${why}); backed up to ${backup} and continuing`)
  return {}
}

/** Cross-process contention on a config read-modify-write. The per-process
 *  queue serializes callers in one host; this gate serializes the two hosts
 *  sharing the state root. */
class ConfigFileLockedError extends Error {
  constructor() {
    super('config.json is locked by another process')
    this.name = 'ConfigFileLockedError'
  }
}

export interface ConfigFileStoreOptions {
  getPath(stateDir: string): string
  /** Apply a normalized persisted object to the live runtime state. */
  applyConfig(raw: Record<string, unknown>, stateDir: string, file: string): void
  /** Base URL restored by clearCredentials. */
  defaultBaseUrl: string
}

export interface ConfigFileStore {
  readConfigFile(stateDir: string): Promise<Record<string, unknown>>
  updateConfigFile(stateDir: string, updates: Record<string, unknown>): Promise<void>
  queueConfigWrite(
    stateDir: string,
    mutate: (existing: Record<string, unknown>) => Promise<void> | void,
  ): Promise<void>
  clearCredentials(stateDir: string): Promise<void>
}

export function createConfigFileStore(opts: ConfigFileStoreOptions): ConfigFileStore {
  const { getPath, applyConfig, defaultBaseUrl } = opts

  /** The read half of a read-modify-write, for writers.
   *
   *  `readConfigFile` collapses "no file" and "file is unusable" into the same
   *  `{}` ? harmless for a read, which just reports unconfigured ? but a WRITER
   *  that then stores its own fields over that `{}` would silently discard
   *  everything the damaged file still contained. So anything short of "the file
   *  does not exist" gets backed up first: a read failure (EACCES, a Windows lock,
   *  EIO) or a parse/shape failure alike. This lives HERE so no writer has to
   *  reimplement (or forget) it. */
  async function readConfigForWrite(stateDir: string): Promise<Record<string, unknown>> {
    const file = getPath(stateDir)
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch (err) {
      // Only "no file yet" is a clean slate. Any other error means the file
      // EXISTS but cannot be read ? treat it like an unusable one, or the writer
      // would clobber the real config with no backup.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      return backUpUnreadable(file, (err as Error).message)
    }
    const parsed = tryParseConfigObject(raw)
    if (!parsed.ok) return backUpUnreadable(file, parsed.why)
    return parsed.value
  }

  /** Run one config read-modify-write under the shared config lock. The critical
   *  section is a small read + atomic write; a short retry budget covers it. If
   *  it is still held (a wedged writer), fail with 409 instead of silently
   *  overwriting the other host's fields. */
  async function withConfigLock<T>(stateDir: string, fn: () => Promise<T>): Promise<T> {
    const lockPath = `${getPath(stateDir)}.lock`
    for (let attempt = 0; attempt < 200; attempt += 1) {
      let lease
      try {
        lease = acquireFileWriteLease(lockPath, () => new ConfigFileLockedError())
      } catch (err) {
        if (!(err instanceof ConfigFileLockedError)) throw err
        await new Promise((resolve) => setTimeout(resolve, 10))
        continue
      }
      try {
        return await fn()
      } finally {
        lease.release()
      }
    }
    throw new HttpError(409, 'config.json is being updated by another running instance; retry')
  }

  async function doUpdateConfigFileLocked(
    stateDir: string,
    updates: Record<string, unknown>,
  ): Promise<void> {
    const existing = await readConfigForWrite(stateDir)
    for (const key of WRITABLE_CONFIG_KEYS) {
      if (key in updates) {
        const val = updates[key]
        const nestedPath = NESTED_WRITABLE_PATHS[key]
        // Treat null / empty-string as "remove the override" (revert to default).
        // For a model field whose default is itself '' (unset = "use the
        // session's model"), deleting the key and storing '' are equivalent ?
        // both reload as ''. See DEFAULTS.
        if (nestedPath) {
          if (val === null || val === '') deleteNestedConfigValue(existing, nestedPath)
          else setNestedConfigValue(existing, nestedPath, val)
        } else if (val === null || val === '') {
          delete existing[key]
        } else {
          existing[key] = val
        }
        // Writing the canonical key retires the legacy `maxOpenPanels` alias in
        // the same pass ? both when setting a value and when clearing it. Without
        // this, a stale legacy value left in the file would be resurrected by the
        // `??` fallback on a later partial clear instead of reverting to default.
        if (key === 'maxGroupPanels') delete existing.maxOpenPanels
      }
    }
    const file = getPath(stateDir)
    // Atomic (tmp + rename): a torn config.json is unrecoverable ? the next load
    // falls back to defaults and the write after that persists them, wiping every
    // credential and setting. The queue serializes writers; this makes each
    // individual write crash-safe.
    await writeAtomic(dirname(file), file, existing)
    // Apply the merged result directly instead of re-reading from disk.
    applyConfig(existing, stateDir, file)
  }

  async function doUpdateConfigFile(stateDir: string, updates: Record<string, unknown>): Promise<void> {
    return withConfigLock(stateDir, () => doUpdateConfigFileLocked(stateDir, updates))
  }

  async function doRawConfigUpdateLocked(
    stateDir: string,
    mutate: (existing: Record<string, unknown>) => Promise<void> | void,
  ): Promise<void> {
    const existing = await readConfigForWrite(stateDir)
    await mutate(existing)
    const file = getPath(stateDir)
    await writeAtomic(dirname(file), file, existing)
    applyConfig(existing, stateDir, file)
  }

  async function doRawConfigUpdate(
    stateDir: string,
    mutate: (existing: Record<string, unknown>) => Promise<void> | void,
  ): Promise<void> {
    return withConfigLock(stateDir, () => doRawConfigUpdateLocked(stateDir, mutate))
  }

  /**
   * Merge partial updates into config.json on disk, then apply the merged
   * in-memory config. Only fields listed in WRITABLE_CONFIG_KEYS are accepted.
   */
  let configWriteQueue: Promise<void> = Promise.resolve()

  function updateConfigFile(
    stateDir: string,
    updates: Record<string, unknown>,
  ): Promise<void> {
    // Two concerns to balance:
    //   1. The caller MUST see the real outcome of THIS write (resolve or
    //      reject) ? otherwise we'd hide write failures from the HTTP layer.
    //   2. The queue MUST NOT be poisoned by a prior failure. If a previous
    //      doUpdateConfigFile rejected, a naive queue.then(thisWrite) would skip
    //      the handler and propagate the old rejection to every subsequent
    //      caller forever ? one transient ENOSPC / EPERM and every later config
    //      write silently no-ops.
    // Solution: the queue swallows errors so it stays fulfilled, but we return
    // a separate promise that exposes the current write's outcome.
    const thisWrite = configWriteQueue.then(() => doUpdateConfigFile(stateDir, updates))
    configWriteQueue = thisWrite.catch(() => {
      // Don't propagate ? the next caller's chained .then() must still run.
    })
    return thisWrite
  }

  /** Enqueue an arbitrary read-modify-write on the same serialized queue as
   *  updateConfigFile, for fields that aren't in WRITABLE_CONFIG_KEYS. */
  function queueConfigWrite(
    stateDir: string,
    mutate: (existing: Record<string, unknown>) => Promise<void> | void,
  ): Promise<void> {
    const thisWrite = configWriteQueue.then(() => doRawConfigUpdate(stateDir, mutate))
    configWriteQueue = thisWrite.catch(() => {
      // Don't poison the queue ? same rationale as updateConfigFile.
    })
    return thisWrite
  }

  async function readConfigFile(stateDir: string): Promise<Record<string, unknown>> {
    try {
      const parsed = tryParseConfigObject(await fs.readFile(getPath(stateDir), 'utf8'))
      if (parsed.ok) return parsed.value
    } catch { /* ignore ? missing or unreadable both read as no config */ }
    return {}
  }

  async function clearCredentials(stateDir: string): Promise<void> {
    await queueConfigWrite(stateDir, (existing) => {
      delete existing.accessToken
      const profiles = Array.isArray(existing.profiles) ? existing.profiles : []
      existing.profiles = profiles.map((p) => {
        if (typeof p !== 'object' || p === null || Array.isArray(p)) return p
        const next = { ...p, authToken: '', baseUrl: defaultBaseUrl }
        // Capacities belong to the old route, not the official-endpoint default.
        delete next.modelContextWindows
        return next
      })
    })
  }

  return { readConfigFile, updateConfigFile, queueConfigWrite, clearCredentials }
}
