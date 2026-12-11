import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nativeSessionsDir } from '../server/providers/native/session-log/paths.js'
import { SessionStore, type SessionMeta } from '../server/persistence.js'
import { rmRf, tempDir } from '../server/__test-utils__/index.js'
import { prepareDesktopStateDir } from './state.js'

const dirs: string[] = []

function temp(suffix: string): string {
  const dir = tempDir(suffix)
  dirs.push(dir)
  return dir
}

function makeMeta(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    createdAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    messageCount: 1,
    terminated: false,
    ...overrides,
  }
}

function writeSessions(dir: string, metas: SessionMeta[]): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify(metas))
}

function writeSessionLog(dir: string, id: string, body = '{"type":"session/header"}\n'): void {
  const sessionDir = join(nativeSessionsDir(dir), id)
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'session.v1.jsonl'), body)
}

function writeFile(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmRf(dir)
})

describe('prepareDesktopStateDir', () => {
  it('moves a legacy-only state dir into the shared root', async () => {
    const legacy = temp('desktop-state-legacy')
    const shared = join(temp('desktop-state-parent'), 'shared')
    writeFile(join(legacy, 'config.json'), '{"legacy":true}')
    writeSessionLog(legacy, 'legacy-session')

    const result = await prepareDesktopStateDir({ legacyDir: legacy, sharedDir: shared })

    expect(result).toEqual({ stateDir: shared, migration: 'moved' })
    expect(existsSync(join(shared, 'config.json'))).toBe(true)
    expect(existsSync(join(nativeSessionsDir(shared), 'legacy-session'))).toBe(true)
    expect(existsSync(legacy)).toBe(false)
  })

  it('leaves a shared-only root untouched', async () => {
    const legacy = temp('desktop-state-empty-legacy')
    const shared = temp('desktop-state-shared')
    writeFile(join(shared, 'config.json'), '{"shared":true}')

    const result = await prepareDesktopStateDir({ legacyDir: legacy, sharedDir: shared })

    expect(result).toEqual({ stateDir: shared, migration: 'none' })
    expect(existsSync(join(shared, 'config.json'))).toBe(true)
  })

  it('unions sessions, logs and attachments while keeping existing shared artifacts', async () => {
    const legacy = temp('desktop-state-legacy')
    const shared = temp('desktop-state-shared')

    writeSessions(legacy, [makeMeta('legacy-session', { lastActivityAt: 100 })])
    writeSessions(shared, [makeMeta('shared-session', { lastActivityAt: 200 })])
    writeSessionLog(legacy, 'legacy-session', 'legacy-log\n')
    writeSessionLog(shared, 'shared-session', 'shared-log\n')

    writeFile(join(legacy, 'config.json'), '{"who":"legacy"}')
    writeFile(join(shared, 'config.json'), '{"who":"shared"}')
    writeFile(join(legacy, 'claude-web-attachments', 'v1', 'objects', 'aa', 'legacy'), 'legacy-bytes')
    writeFile(join(shared, 'claude-web-attachments', 'v1', 'objects', 'bb', 'shared'), 'shared-bytes')
    writeFile(join(legacy, 'native-memory', 'repo', 'legacy.md'), 'legacy memory')
    writeFile(join(shared, 'native-memory', 'repo', 'shared.md'), 'shared memory')
    writeFile(join(legacy, 'result-frames', 'legacy-session', 'frame.json'), 'legacy frame')
    writeFile(join(shared, 'result-frames', 'shared-session', 'frame.json'), 'shared frame')

    const result = await prepareDesktopStateDir({
      legacyDir: legacy,
      sharedDir: shared,
      now: () => Date.UTC(2026, 11, 11, 12, 0, 0),
    })

    expect(result).toEqual({ stateDir: shared, migration: 'merged' })
    const merged = await new SessionStore({ stateDir: shared }).load()
    expect(merged.map((meta) => meta.id).sort()).toEqual(['legacy-session', 'shared-session'])
    expect(existsSync(join(nativeSessionsDir(shared), 'legacy-session'))).toBe(true)
    expect(existsSync(join(nativeSessionsDir(shared), 'shared-session'))).toBe(true)
    expect(existsSync(join(shared, 'claude-web-attachments', 'v1', 'objects', 'aa', 'legacy'))).toBe(true)
    expect(existsSync(join(shared, 'claude-web-attachments', 'v1', 'objects', 'bb', 'shared'))).toBe(true)
    expect(existsSync(join(shared, 'native-memory', 'repo', 'legacy.md'))).toBe(true)
    expect(existsSync(join(shared, 'native-memory', 'repo', 'shared.md'))).toBe(true)
    expect(existsSync(join(shared, 'result-frames', 'legacy-session', 'frame.json'))).toBe(true)
    expect(existsSync(join(shared, 'result-frames', 'shared-session', 'frame.json'))).toBe(true)
    expect(JSON.parse(await readFile(join(shared, 'config.json'), 'utf8'))).toEqual({ who: 'shared' })
    expect(existsSync(legacy)).toBe(false)
    const backup = `${legacy}.migrated-2026-12-11T12-00-00-000Z`
    dirs.push(backup)
    expect(existsSync(backup)).toBe(true)
  })

  it('does not repeat a migration once the legacy root is marked', async () => {
    const legacy = temp('desktop-state-legacy')
    const shared = temp('desktop-state-shared')
    writeFile(join(shared, 'config.json'), '{"shared":true}')
    writeFile(join(legacy, '.migrated-to-shared'), `${shared}\n`)

    const result = await prepareDesktopStateDir({ legacyDir: legacy, sharedDir: shared })

    expect(result).toEqual({ stateDir: shared, migration: 'none' })
  })

  it('returns the shared root when neither side has data', async () => {
    const legacy = temp('desktop-state-empty-legacy')
    const shared = join(temp('desktop-state-parent'), 'shared')

    const result = await prepareDesktopStateDir({ legacyDir: legacy, sharedDir: shared })

    expect(result).toEqual({ stateDir: shared, migration: 'none' })
    expect(existsSync(shared)).toBe(false)
  })
})