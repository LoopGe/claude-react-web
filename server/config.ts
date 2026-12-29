// Server-side configuration runtime state and public facade.
//
// Pure normalization lives in ./config-normalize.ts; file read/write, locking
// and write queueing live in ./config-file.ts. This module owns the frozen
// in-memory snapshot, config path selection, load/migrate orchestration and the
// public exports existing callers import.

import { promises as fs } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { writeAtomic } from './json-file-store.js'
import { setWebAuth } from './auth.js'
import { HttpError } from './errors.js'
import { createLogger, disableFileLogging, enableFileLogging, setLogConfig } from './log.js'
import type { ProviderProfile } from '../shared/profile.js'
import { findProfile, profileFromLegacyFields, resolveActiveProfile, type LegacyProfileFields } from './profiles.js'
import { DEFAULT_PROFILE, DEFAULTS, normalizeConfigFile, type ConfigFile, type ServerConfig } from './config-normalize.js'
import { createConfigFileStore, tryParseConfigObject, WRITABLE_CONFIG_KEYS } from './config-file.js'

const log = createLogger('config')

// Profile types live in shared/profile.ts (neutral, host-free); config
// re-exports them so consumers can keep importing from here.
export type { ProviderProfile } from '../shared/profile.js'
export type { ServerConfig } from './config-normalize.js'
export { DEFAULT_PROFILE }
export { WRITABLE_CONFIG_KEYS }

/** Hard cap on the total size of pasted images in one message. NOT a user
 *  setting: those bytes ride the buffered JSON message body (base64, ~1.33x),
 *  so this is a memory-safety limit, not a preference. Shared with the
 *  composer fallback and the wire cap in `shared/upload-limits.ts`; the
 *  user-facing file upload knob is `maxUploadBytes`. */
export { MAX_PASTED_IMAGE_BYTES } from '../shared/upload-limits.js'

/** Current server config. Frozen after loadConfig() — reads are safe,
 *  writes throw at runtime. */
export let config: ServerConfig = DEFAULTS

/** Return the configured auth token or throw. Use at request time so a
 *  missing token surfaces as an HTTP 401 rather than a silent fallback. */
export function requireAuthToken(): string {
  const token = config.authToken
  if (!token) {
    throw new HttpError(
      401,
      'authToken is not configured. Set `authToken` in config.json (and optionally `baseUrl`).',
    )
  }
  return token
}

/** Test-only: merge overrides into the current frozen config and re-freeze.
 *  Production code loads config via loadConfig(); tests call this to set
 *  authToken/baseUrl without writing a temp file. */
export function __setConfigForTest(overrides: Partial<ServerConfig>): void {
  config = Object.freeze({ ...config, ...overrides })
}

/** The effective default provider. Native is the only provider (Phase 4 of
 *  the native-only removal); the function stays as the single source so
 *  callers need no change. An explicit SessionManager `defaultProvider`
 *  override still wins over this. */
export function effectiveDefaultProvider(): 'native' {
  return 'native'
}

/** The profile a session should use: its pinned profile when present, else the
 *  active profile. A dangling pin self-heals to the active profile. Lives with
 *  the config it reads (formerly exported from session-manager). */
export function effectiveProfileFor(profileId: string | undefined): ProviderProfile {
  if (profileId) {
    const found = findProfile(config.profiles, profileId)
    if (found) return found
    log.warn(`[profile] ${profileId} no longer exists — falling back to active profile`)
  }
  return resolveActiveProfile(config.profiles, config.activeProfileId, DEFAULT_PROFILE)
}

/** Explicit config.json path set by the CLI `--config` flag. Module-level so
 *  every reader/writer of the config file — loadConfig, readConfigFile, the
 *  write queue, clearCredentials — follows one path without threading it
 *  through each signature. Unset = derive `<stateDir>/config.json`. */
let configPathOverride: string | null = null

/** Point config.json at an explicit file for the life of the process. A
 *  leading `~` is expanded here so `--config ~/.claude-react-web/config.json`
 *  works even where the shell does not expand it. Pass undefined to reset. */
export function setConfigPath(filePath?: string): void {
  if (!filePath) {
    configPathOverride = null
    return
  }
  configPathOverride = resolve(filePath.replace(/^~(?=$|[\\/])/, homedir()))
}

/** The config file this process reads and writes: the `--config` override when
 *  set, else `<stateDir>/config.json`. */
export function getConfigPath(stateDir: string): string {
  return configPathOverride ?? join(stateDir, 'config.json')
}

/**
 * Load config from `<stateDir>/config.json`, replacing the config object
 * with a frozen merge of defaults + file values. If the file is missing a
 * starter config is scaffolded; if it is malformed, defaults are used
 * silently.
 */
export async function loadConfig(stateDir: string): Promise<void> {
  const file = getConfigPath(stateDir)
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    // Only a MISSING file may be scaffolded. Any other read failure means the
    // file exists but cannot be read, and writeAtomic's tmp+rename needs only
    // DIRECTORY permission — so scaffolding here would atomically replace the
    // real config (credentials included) with defaults. Leave it alone; the
    // setup wizard's write path backs it up and heals it instead.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`could not read ${file} (${(err as Error).message}); leaving it untouched`)
      return
    }
    // File doesn't exist — scaffold a starter config so the user has a
    // concrete file to edit (fill in authToken, adjust models, etc.).
    try {
      const scaffold = {
        profiles: [{
          id: 'default',
          name: 'Default',
          authToken: '',
          baseUrl: DEFAULTS.baseUrl,
          modelList: [...config.modelList],
          // recapModel is deliberately NOT scaffolded: writing a concrete
          // model id here would bake in a model the user's provider may not
          // serve (and it is what made a fresh install's recaps 401 on
          // third-party gateways). Absent = use the session's own model.
        }],
        activeProfileId: 'default',
        maxUploadBytes: config.maxUploadBytes,
        historyCap: config.historyCap,
        maxGroupPanels: config.maxGroupPanels,
      }
      // writeAtomic mkdir -p'd its own dir; plain writeFile does not, so the
      // target directory has to exist first (a --config override pointing into
      // a missing dir must still scaffold).
      await fs.mkdir(dirname(file), { recursive: true })
      // Plain writeFile, NOT writeAtomic: the ENOENT guard above means there is no
      // existing file to clobber, and rename-over-the-path would REPLACE a
      // dangling symlink instead of healing the target it points at — writeFile
      // follows it, which is what a dotfiles setup that symlinks this file needs.
      // mode 0600 because the file holds credentials.
      await fs.writeFile(file, JSON.stringify(scaffold, null, 2), { encoding: 'utf8', mode: 0o600 })
      log.info(`created ${file} - fill in authToken to get started`)
    } catch (err) {
      log.warn(`could not scaffold ${file}:`, (err as Error).message)
    }
    return
  }

  const parsed = tryParseConfigObject(raw)
  if (!parsed.ok) {
    log.warn(`${file} is unusable (${parsed.why}); using defaults`)
    return
  }

  const migrated = await migrateLegacyProfiles(parsed.value, file)
  applyParsedConfig(migrated as unknown as ConfigFile, stateDir, file)
}

/** The pre-`profiles` top-level credential/model keys. Exported because writers
 *  that materialize a profile also have to retire them in the same pass —
 *  leaving one behind lets a later empty `profiles` resurrect a stale value. */
export const LEGACY_PROFILE_KEYS = ['authToken', 'baseUrl', 'modelList', 'modelContextWindows', 'recapModel'] as const

/** Hard-migrate the five legacy top-level credential/model fields into a
 *  `profiles[0]` + `activeProfileId` on first load. Runs once: when `profiles`
 *  is already present it is a no-op. Never throws — a write failure is logged
 *  and the in-memory migration still proceeds. */
async function migrateLegacyProfiles(
  parsed: Record<string, unknown>,
  file: string,
): Promise<Record<string, unknown>> {
  if (Array.isArray(parsed.profiles)) return parsed
  const hasLegacy = LEGACY_PROFILE_KEYS.some((k) => k in parsed)
  if (!hasLegacy) return parsed
  const profile = profileFromLegacyFields(parsed as unknown as LegacyProfileFields, DEFAULT_PROFILE)
  const migrated: Record<string, unknown> = { ...parsed, profiles: [profile], activeProfileId: 'default' }
  for (const k of LEGACY_PROFILE_KEYS) delete migrated[k]
  try {
    await writeAtomic(dirname(file), file, migrated)
    log.info(`migrated legacy authToken/model fields into profiles[0] (${file})`)
  } catch (err) {
    log.warn(`could not write back migrated config:`, (err as Error).message)
  }
  return migrated
}

/** Merge a parsed config.json object into the live frozen config without
 *  touching disk. Pure normalization is delegated to config-normalize.ts;
 *  this wrapper replays notices and applies logging side effects in the
 *  original order (notices -> global config -> file logger -> log config). */
function applyParsedConfig(file_: ConfigFile, stateDir: string, _file: string): void {
  const normalized = normalizeConfigFile(file_)
  for (const notice of normalized.notices) {
    if (notice.level === 'warn') log.warn(notice.message)
    else log.info(notice.message)
  }
  config = normalized.config
  // Enable or disable file logging based on the loaded config.
  if (config.logToFile) {
    enableFileLogging(stateDir)
  } else {
    disableFileLogging()
  }
  // Restore persisted log level / scopes (env overrides already handled by
  // normalizeConfigFile via the LOG_*_FROM_ENV constants).
  if (normalized.logUpdate.level !== undefined || normalized.logUpdate.scopes !== undefined) {
    setLogConfig(normalized.logUpdate)
  }
}

const configFileStore = createConfigFileStore({
  getPath: getConfigPath,
  applyConfig: (raw, stateDir, file) => applyParsedConfig(raw as unknown as ConfigFile, stateDir, file),
  defaultBaseUrl: DEFAULTS.baseUrl,
})

/** Read raw config.json from disk; missing/malformed collapses to {}. */
export function readConfigFile(stateDir: string): Promise<Record<string, unknown>> {
  return configFileStore.readConfigFile(stateDir)
}

/** Merge partial updates into config.json on disk, then re-apply the in-memory
 *  config without a second read. Only WRITABLE_CONFIG_KEYS are accepted. */
export function updateConfigFile(stateDir: string, updates: Record<string, unknown>): Promise<void> {
  return configFileStore.updateConfigFile(stateDir, updates)
}

/** Enqueue an arbitrary read-modify-write on the same serialized queue as
 *  updateConfigFile, persist + re-apply config automatically. */
export function queueConfigWrite(
  stateDir: string,
  mutate: (existing: Record<string, unknown>) => Promise<void> | void,
): Promise<void> {
  return configFileStore.queueConfigWrite(stateDir, mutate)
}

/** Clear connection credentials: authToken + baseUrl (-> defaults) and the web
 *  access token, then reload config and clear live web-auth state. */
export async function clearCredentials(stateDir: string): Promise<void> {
  await configFileStore.clearCredentials(stateDir)
  await loadConfig(stateDir)
  setWebAuth('', false)
}
