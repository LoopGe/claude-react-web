import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeSessionStorageError } from './errors.js'
import {
  __resetNativeSessionLeasesForTest,
  __setNativeSessionLeaseTestHooks,
  acquireNativeSessionExclusiveLease,
  acquireNativeSessionWriteLease,
  nativeSessionLockBackend,
  type NativeSessionKernelAcquireResult,
} from './lease.js'
import { nativeSessionLockPath } from './paths.js'
import { isFileLeaseHeld, isFileLeaseHeldByOtherProcess } from '../../../file-lease.js'

const LIVE_OTHER_PID = 424242

let dir: string | undefined

async function fresh(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'native-lease-'))
  return dir
}

afterEach(async () => {
  __resetNativeSessionLeasesForTest()
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    dir = undefined
  }
})

function gatePath(stateDir: string, id = 's1'): string {
  return nativeSessionLockPath(stateDir, id)
}

function plantGate(stateDir: string, overrides: Record<string, unknown> = {}, id = 's1'): string {
  const path = gatePath(stateDir, id)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({
    v: 1,
    pid: LIVE_OTHER_PID,
    hostname: hostname(),
    token: 'other-token',
    mechanism: 'pidfile',
    createdAt: Date.now(),
    ...overrides,
  }))
  return path
}

function expectLocked(fn: () => unknown): void {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(NativeSessionStorageError)
    expect((err as NativeSessionStorageError).kind).toBe('locked')
    return
  }
  throw new Error('expected the lease to be refused')
}

function livePidfileHooks(now?: () => number): void {
  __setNativeSessionLeaseTestHooks({
    forcePidfile: true,
    pidAlive: (pid) => pid === LIVE_OTHER_PID,
    ...(now === undefined ? {} : { now }),
  })
}

describe('native session write lease', () => {
  it('creates the gate on acquire and removes it on release', async () => {
    const stateDir = await fresh()
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    const path = gatePath(stateDir)
    expect(existsSync(path)).toBe(true)
    lease.release()
    lease.release()
    expect(existsSync(path)).toBe(false)
  })

  it('reference-counts same-process acquisitions and releases the gate on the last one', async () => {
    const stateDir = await fresh()
    const first = acquireNativeSessionWriteLease(stateDir, 's1')
    const second = acquireNativeSessionWriteLease(stateDir, 's1')
    const path = gatePath(stateDir)
    first.release()
    expect(existsSync(path)).toBe(true)
    const third = acquireNativeSessionWriteLease(stateDir, 's1')
    second.release()
    expect(existsSync(path)).toBe(true)
    third.release()
    expect(existsSync(path)).toBe(false)
  })

  it('refuses a normal acquire while an exclusive lease is held, and vice versa', async () => {
    const stateDir = await fresh()
    const writer = acquireNativeSessionWriteLease(stateDir, 's1')
    expectLocked(() => acquireNativeSessionExclusiveLease(stateDir, 's1'))
    writer.release()

    const exclusive = acquireNativeSessionExclusiveLease(stateDir, 's1')
    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))
    exclusive.release()
    const after = acquireNativeSessionWriteLease(stateDir, 's1')
    after.release()
  })

  it('refuses a live pidfile gate from another process', async () => {
    const stateDir = await fresh()
    livePidfileHooks()
    plantGate(stateDir)
    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))
  })

  it('reclaims a released gate even when its PID is still alive', async () => {
    const stateDir = await fresh()
    livePidfileHooks()
    plantGate(stateDir, { released: true })
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    lease.release()
    expect(existsSync(gatePath(stateDir))).toBe(false)
  })

  it('reclaims a dead-PID gate', async () => {
    const stateDir = await fresh()
    __setNativeSessionLeaseTestHooks({ forcePidfile: true, pidAlive: () => false })
    plantGate(stateDir)
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    lease.release()
    expect(existsSync(gatePath(stateDir))).toBe(false)
  })

  it('reclaims a gate owned by this PID when the process has no lease entry', async () => {
    const stateDir = await fresh()
    __setNativeSessionLeaseTestHooks({ forcePidfile: true, pidAlive: () => true })
    plantGate(stateDir, { pid: process.pid })
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    lease.release()
    expect(existsSync(gatePath(stateDir))).toBe(false)
  })

  it('refuses an unsupported gate version instead of guessing', async () => {
    const stateDir = await fresh()
    livePidfileHooks()
    plantGate(stateDir, { v: 2 })
    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))
  })

  it('holds a fresh half-written gate but reclaims it after the grace period', async () => {
    const stateDir = await fresh()
    let now = Date.now()
    livePidfileHooks(() => now)
    const path = gatePath(stateDir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '')
    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))
    now += 6_000
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    lease.release()
  })

  it('reclaims an old kernel gate when the OS lock probe succeeds and the PID is alive', async () => {
    const stateDir = await fresh()
    const release = vi.fn()
    __setNativeSessionLeaseTestHooks({
      pidAlive: (pid) => pid === LIVE_OTHER_PID,
      kernelAcquire: (): NativeSessionKernelAcquireResult => ({ status: 'acquired', release }),
    })
    const path = plantGate(stateDir, { mechanism: 'kernel' })
    // Old enough to bypass the create→lock grace window.
    const old = new Date(Date.now() - 60_000)
    utimesSync(path, old, old)
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    expect(release).toHaveBeenCalled()
    lease.release()
    expect(existsSync(gatePath(stateDir))).toBe(false)
  })

  it('holds a fresh kernel gate while the owner may still be acquiring its OS lock', async () => {
    const stateDir = await fresh()
    __setNativeSessionLeaseTestHooks({
      pidAlive: (pid) => pid === LIVE_OTHER_PID,
      kernelAcquire: (): NativeSessionKernelAcquireResult => ({ status: 'acquired', release: () => undefined }),
    })
    plantGate(stateDir, { mechanism: 'kernel' })
    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))
  })

  it('holds a kernel gate when the OS lock is contended', async () => {
    const stateDir = await fresh()
    __setNativeSessionLeaseTestHooks({
      pidAlive: (pid) => pid === LIVE_OTHER_PID,
      kernelAcquire: (): NativeSessionKernelAcquireResult => ({ status: 'contended' }),
    })
    const path = plantGate(stateDir, { mechanism: 'kernel' })
    const old = new Date(Date.now() - 60_000)
    utimesSync(path, old, old)
    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))
  })

  it('does not remove a successor gate when releasing a replaced lease', async () => {
    const stateDir = await fresh()
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    const path = gatePath(stateDir)
    const successor = JSON.stringify({
      v: 1,
      pid: LIVE_OTHER_PID,
      hostname: hostname(),
      token: 'successor-token',
      mechanism: 'pidfile',
      createdAt: Date.now(),
    })
    // Replace the path out from under the lease. Release must not touch the
    // successor's gate.
    rmSync(path)
    writeFileSync(path, successor)
    lease.release()
    expect(existsSync(path)).toBe(true)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
      token: 'successor-token',
    })
  })

  it('reports the backend it will use', () => {
    __setNativeSessionLeaseTestHooks({ forcePidfile: true })
    expect(nativeSessionLockBackend()).toBe('pidfile')
  })

  it('probes lease ownership read-only without creating or reaping gates', async () => {
    const stateDir = await fresh()
    const path = gatePath(stateDir)
    expect(isFileLeaseHeld(path)).toBe(false)
    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    expect(isFileLeaseHeld(path)).toBe(true)
    // The cross-host probe ignores this process's own lease: a same-process
    // handoff (e.g. resume right after unload) is not "held elsewhere".
    expect(isFileLeaseHeldByOtherProcess(path)).toBe(false)
    lease.release()
    expect(isFileLeaseHeld(path)).toBe(false)

    // A gate owned by another host name classifies as held by both probes.
    plantGate(stateDir, { hostname: `${hostname()}-other` })
    expect(isFileLeaseHeld(path)).toBe(true)
    expect(isFileLeaseHeldByOtherProcess(path)).toBe(true)
    rmSync(path)
    expect(isFileLeaseHeld(path)).toBe(false)
    expect(isFileLeaseHeldByOtherProcess(path)).toBe(false)
  })
})