// POSIX real-runner boundary checks (S6). Skipped automatically when the
// platform's backend is unavailable (non-POSIX hosts, missing bwrap/Landlock/
// sandbox-exec). Uses directories under the user's home because every POSIX
// backend grants /tmp or the user temp dir under workspace-write.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { probeBwrap } from './bwrap.js'
import { probeLandlock, resolveLandlockLauncher } from './landlock.js'
import { probeSeatbelt } from './seatbelt.js'
import { selectLocalSandboxProvider } from './local.js'
import type { SandboxProvider } from './provider.js'
import { SandboxService } from './service.js'

const linux = process.platform === 'linux'
const darwin = process.platform === 'darwin'
const bwrapUsable = linux && probeBwrap()
const landlockLauncher = linux ? resolveLandlockLauncher() : undefined
const landlockEnforcement = landlockLauncher !== undefined ? probeLandlock(landlockLauncher) : 'unusable'
const landlockUsable = linux && landlockEnforcement !== 'unusable'
const seatbeltUsable = darwin && probeSeatbelt()

const dirs: string[] = []

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function makeWorkspace(): Promise<{ ws: string; extra: string; outside: string }> {
  const root = await mkdtemp(join(homedir(), 'crw-posix-e2e-'))
  dirs.push(root)
  const ws = join(root, 'ws')
  const extra = join(root, 'extra')
  const outside = join(root, 'outside')
  await mkdir(ws)
  await mkdir(extra)
  await mkdir(outside)
  return { ws, extra, outside }
}

function quote(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`
}

async function runConfined(provider: SandboxProvider, ws: string, extra: string, command: string) {
  const service = new SandboxService({ mode: 'workspace-write', provider })
  const execution = service.executionFor({ sessionId: 'posix-e2e', cwd: ws, writableRoots: [extra] })!
  const confined = await execution.confine(['/bin/sh', '-c', command])
  return spawnSync(confined.argv[0], confined.argv.slice(1), {
    cwd: ws,
    env: confined.env,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

async function expectBoundary(provider: SandboxProvider, options: { ephemeralTmp?: boolean } = {}) {
  const { ws, extra, outside } = await makeWorkspace()
  const inside = await runConfined(provider, ws, extra, `printf ok > ${quote(join(ws, 'inside.txt'))}`)
  expect(inside.error).toBeUndefined()
  expect(inside.status, inside.stderr).toBe(0)
  expect(await readFile(join(ws, 'inside.txt'), 'utf8')).toBe('ok')

  const granted = await runConfined(provider, ws, extra, `printf extra > ${quote(join(extra, 'extra.txt'))}`)
  expect(granted.error).toBeUndefined()
  expect(granted.status, granted.stderr).toBe(0)
  expect(await readFile(join(extra, 'extra.txt'), 'utf8')).toBe('extra')

  const denied = await runConfined(provider, ws, extra, `printf bad > ${quote(join(outside, 'escape.txt'))}`)
  expect(denied.status).not.toBe(0)
  expect(existsSync(join(outside, 'escape.txt'))).toBe(false)

  const read = await runConfined(provider, ws, extra, `cat ${quote(join(ws, 'inside.txt'))}`)
  expect(read.status, read.stderr).toBe(0)
  expect(read.stdout).toBe('ok')

  if (options.ephemeralTmp) {
    const tmpFile = `/tmp/crw-posix-e2e-${process.pid}-${Math.random().toString(36).slice(2)}.txt`
    const tmp = await runConfined(
      provider, ws, extra,
      `printf tmp > ${quote(tmpFile)} && cat ${quote(tmpFile)}`,
    )
    expect(tmp.status, tmp.stderr).toBe(0)
    expect(tmp.stdout).toBe('tmp')
    expect(existsSync(tmpFile)).toBe(false)
  }
  return { ws, extra, outside }
}

describe.skipIf(!bwrapUsable)('POSIX sandbox: real bwrap confinement', () => {
  it('allows workspace/additional writes, denies outside writes and keeps /tmp ephemeral', async () => {
    const provider = selectLocalSandboxProvider({
      platform: 'linux',
      probeBwrap: () => true,
      probeLandlock: () => 'unusable',
      landlockLauncher: 'unused',
    })!
    expect(provider.backend).toBe('bwrap')
    expect(provider.enforcement).toBe('full')
    await expectBoundary(provider, { ephemeralTmp: true })
  }, 30_000)
})

describe.skipIf(!landlockUsable)('POSIX sandbox: real Landlock confinement', () => {
  it('falls back to the launcher and enforces the writable boundary', async () => {
    const provider = selectLocalSandboxProvider({
      platform: 'linux',
      probeBwrap: () => false,
      landlockLauncher,
    })!
    expect(provider.backend).toBe('landlock')
    expect(provider.enforcement).toBe(landlockEnforcement)
    await expectBoundary(provider)
  }, 30_000)
})

describe.skipIf(!seatbeltUsable)('POSIX sandbox: real Seatbelt confinement', () => {
  it('runs sandbox-exec and enforces the writable boundary', async () => {
    const provider = selectLocalSandboxProvider({ platform: 'darwin' })!
    expect(provider.backend).toBe('seatbelt')
    expect(provider.enforcement).toBe('full')
    await expectBoundary(provider)
  }, 30_000)
})