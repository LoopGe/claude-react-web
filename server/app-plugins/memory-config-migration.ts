// One-time migration of the legacy config.json dream thresholds into the
// bundled memory plugin's configuration (`contributes.configuration`).
//
// The old native auto-dream thresholds lived in config.json as
// `nativeDreamAfterMs` / `nativeDreamSessionCount`. The memory plugin owns the
// policy now and reads its own qualified keys from
// `<stateDir>/app-plugins/data/memory.claude-react-web/config.json`. This
// helper copies valid legacy values into that file (existing plugin values
// win) and strips the legacy keys from config.json so the migration runs once.
// Both files are read-modify-written under the shared cross-process file lock;
// an unreadable/corrupt plugin config is left untouched rather than clobbered.

import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { getConfigPath } from '../config.js'
import { writeAtomic } from '../json-file-store.js'
import { createLogger } from '../log.js'
import { withJsonFileLock } from './json-file-lock.js'

const log = createLogger('config-migration')

const MEMORY_PLUGIN_ID = 'memory.claude-react-web'
const AFTER_KEY = `${MEMORY_PLUGIN_ID}.dreamAfterMs`
const COUNT_KEY = `${MEMORY_PLUGIN_ID}.dreamSessionCount`

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function isAbsent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

async function readJsonRecord(file: string): Promise<{ state: 'ok'; value: Record<string, unknown> } | { state: 'absent' } | { state: 'invalid' }> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    if (isAbsent(err)) return { state: 'absent' }
    throw err
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) ? { state: 'ok', value: parsed } : { state: 'invalid' }
  } catch {
    return { state: 'invalid' }
  }
}

export async function migrateLegacyMemoryConfig(stateDir: string): Promise<void> {
  const configFile = getConfigPath(stateDir)
  let parsed: Record<string, unknown> | null = null
  try {
    const configRead = await readJsonRecord(configFile)
    parsed = configRead.state === 'ok' ? configRead.value : null
  } catch {
    parsed = null
  }
  if (!parsed) return
  const hasAfter =
    typeof parsed.nativeDreamAfterMs === 'number' &&
    Number.isFinite(parsed.nativeDreamAfterMs) &&
    parsed.nativeDreamAfterMs >= 0
  const hasCount =
    typeof parsed.nativeDreamSessionCount === 'number' &&
    Number.isSafeInteger(parsed.nativeDreamSessionCount) &&
    parsed.nativeDreamSessionCount > 0
  if (!hasAfter && !hasCount) return

  const target = join(stateDir, 'app-plugins', 'data', MEMORY_PLUGIN_ID, 'config.json')
  try {
    await withJsonFileLock(target, async () => {
      const existingRead = await readJsonRecord(target)
      if (existingRead.state === 'invalid') {
        log.warn(`memory plugin config is unreadable; skipping dream-config migration (${target})`)
        return
      }
      const existing = existingRead.state === 'ok' ? existingRead.value : {}
      const next: Record<string, unknown> = { ...existing }
      if (hasAfter && next[AFTER_KEY] === undefined) next[AFTER_KEY] = Math.round(parsed!.nativeDreamAfterMs as number)
      if (hasCount && next[COUNT_KEY] === undefined) next[COUNT_KEY] = parsed!.nativeDreamSessionCount as number
      if (Object.keys(next).length > 0 && JSON.stringify(next) !== JSON.stringify(existing)) {
        await writeAtomic(dirname(target), target, next)
      }
      // Strip the legacy keys from config.json under its lock, re-reading to
      // avoid clobbering a concurrent host edit.
      await withJsonFileLock(configFile, async () => {
        const current = await readJsonRecord(configFile)
        if (current.state !== 'ok') return
        if (!('nativeDreamAfterMs' in current.value) && !('nativeDreamSessionCount' in current.value)) return
        const cleaned: Record<string, unknown> = { ...current.value }
        delete cleaned.nativeDreamAfterMs
        delete cleaned.nativeDreamSessionCount
        await writeAtomic(dirname(configFile), configFile, cleaned)
        log.info('migrated legacy native dream thresholds into the memory plugin configuration')
      })
    })
  } catch (err) {
    log.warn(`could not migrate legacy memory config: ${err instanceof Error ? err.message : String(err)}`)
  }
}
