import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  locateNativeSessionLogPath,
  locateNativeSessionLogPathSync,
  nativeSessionDir,
  nativeSessionLogPath,
  nativeSessionLogPathFor,
  nativeSessionLogZstdPath,
  nativeSessionMigrationTempPath,
  resolveNativeStateDir,
} from './paths.js'

describe('native session paths', () => {
  it('places the legacy log under <stateDir>/native-sessions/<id>/session.v1.jsonl', () => {
    expect(nativeSessionLogPath('/state', 'abc')).toBe(join('/state', 'native-sessions', 'abc', 'session.v1.jsonl'))
    expect(nativeSessionDir('/state', 'abc')).toBe(join('/state', 'native-sessions', 'abc'))
  })
  it('places the compressed log beside the legacy one', () => {
    expect(nativeSessionLogZstdPath('/state', 'abc')).toBe(join('/state', 'native-sessions', 'abc', 'session.v1.jsonl.zstd'))
    expect(nativeSessionLogPathFor('/state', 'abc', 'zstd')).toBe(nativeSessionLogZstdPath('/state', 'abc'))
    expect(nativeSessionLogPathFor('/state', 'abc', 'jsonl')).toBe(nativeSessionLogPath('/state', 'abc'))
  })
  it('keeps the migration temp beside the stable log path', () => {
    expect(nativeSessionMigrationTempPath('/state', 'abc')).toBe(join('/state', 'native-sessions', 'abc', 'session.v1.jsonl.migrating'))
  })
  it('rejects traversal ids', () => {
    expect(() => nativeSessionDir('/state', '../x')).toThrow(/Invalid session id/)
  })
  it('defaults to the app state dir', () => {
    expect(resolveNativeStateDir()).toMatch(/\.claude-react-web$/)
  })

  it('locates the single on-disk encoding and rejects an ambiguous pair', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'native-paths-'))
    try {
      expect(await locateNativeSessionLogPath(stateDir, 'abc')).toBeNull()
      expect(locateNativeSessionLogPathSync(stateDir, 'abc')).toBeNull()
      await mkdir(nativeSessionDir(stateDir, 'abc'), { recursive: true })
      await writeFile(nativeSessionLogPath(stateDir, 'abc'), '{}\n')
      expect(await locateNativeSessionLogPath(stateDir, 'abc')).toEqual({
        path: nativeSessionLogPath(stateDir, 'abc'),
        encoding: 'jsonl',
      })
      await writeFile(nativeSessionLogZstdPath(stateDir, 'abc'), Buffer.from([1, 2, 3]))
      await expect(locateNativeSessionLogPath(stateDir, 'abc')).rejects.toThrow(/both plaintext and compressed/)
      expect(() => locateNativeSessionLogPathSync(stateDir, 'abc')).toThrow(/both plaintext and compressed/)
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})
