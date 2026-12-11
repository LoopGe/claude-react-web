import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { publishTranscriptLog } from '../../../transcript-importers/publish.js'
import { makeNativePorts } from '../../native-host-adapters.js'
import { NativeProvider } from '../native-provider.js'
import { NativeSessionStorageError } from './errors.js'
import {
  __resetNativeSessionLeasesForTest,
  __setNativeSessionLeaseTestHooks,
  acquireNativeSessionWriteLease,
} from './lease.js'
import { appendSessionTitle, NativeSessionLog, deleteNativeSessionLog } from './log.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..', '..')
const holder = join(here, 'lease-holder.ts')

let dir: string | undefined
let child: ChildProcess | undefined

async function fresh(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'native-lease-process-'))
  return dir
}

afterEach(async () => {
  __resetNativeSessionLeasesForTest()
  if (child && child.exitCode === null && !child.killed) {
    child.kill('SIGKILL')
    await onceExit(child, 5_000).catch(() => undefined)
  }
  child = undefined
  if (dir) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    dir = undefined
  }
})

function onceExit(proc: ChildProcess, timeoutMs: number): Promise<void> {
  if (proc.exitCode !== null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child process did not exit')), timeoutMs)
    timer.unref()
    proc.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function waitReady(proc: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => reject(new Error(`holder did not become ready: ${stderr}`)), 15_000)
    timer.unref()
    proc.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.includes('ready\n')) {
        clearTimeout(timer)
        resolve()
      }
    })
    proc.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    proc.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    proc.once('exit', (code) => {
      clearTimeout(timer)
      if (!stdout.includes('ready\n')) {
        reject(new Error(`holder exited with ${code}: ${stderr}`))
      }
    })
  })
}

async function startHolder(stateDir: string, mode: 'kernel' | 'pidfile'): Promise<ChildProcess> {
  const proc = spawn(
    process.execPath,
    ['--import', 'tsx', holder, stateDir, 's1', mode],
    { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  child = proc
  await waitReady(proc)
  return proc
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

describe('native session lease across processes', () => {
  it('blocks a second kernel-backend writer and recovers after the holder exits', async () => {
    const stateDir = await fresh()
    const proc = await startHolder(stateDir, 'kernel')

    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))

    proc.kill('SIGTERM')
    await onceExit(proc, 10_000)

    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    lease.release()
  })

  it('recovers a gate left by a killed holder', async () => {
    const stateDir = await fresh()
    const proc = await startHolder(stateDir, 'kernel')

    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))

    proc.kill('SIGKILL')
    await onceExit(proc, 10_000)

    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    lease.release()
  })

  it('blocks and recovers the same way through the pidfile fallback', async () => {
    const stateDir = await fresh()
    __setNativeSessionLeaseTestHooks({ forcePidfile: true })
    const proc = await startHolder(stateDir, 'pidfile')

    expectLocked(() => acquireNativeSessionWriteLease(stateDir, 's1'))

    proc.kill('SIGKILL')
    await onceExit(proc, 10_000)

    const lease = acquireNativeSessionWriteLease(stateDir, 's1')
    lease.release()
  })

  it('makes the log writer, permanent delete and publisher refuse another process holder', async () => {
    const stateDir = await fresh()
    const seed = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: false })
    await seed.close()

    const proc = await startHolder(stateDir, 'kernel')

    expectLocked(() => NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: true }))
    await expect(appendSessionTitle(stateDir, 's1', 'renamed')).rejects.toMatchObject({ kind: 'locked' })
    await expect(deleteNativeSessionLog(stateDir, 's1')).rejects.toMatchObject({ kind: 'locked' })
    const provider = new NativeProvider({ stateDir, ports: makeNativePorts({ stateDir }) })
    await expect(provider.deleteTranscript('s1')).rejects.toMatchObject({
      status: 409,
      body: { error: { code: 'session/writer-held' } },
    })
    await expect(publishTranscriptLog({
      stateDir,
      id: 's1',
      cwd: '/repo',
      events: [],
    })).resolves.toEqual({ status: 'refused', reason: 'a session writer is active' })

    proc.kill('SIGTERM')
    await onceExit(proc, 10_000)

    const resumed = NativeSessionLog.open({ stateDir, id: 's1', cwd: '/repo', resume: true })
    await resumed.close()
    expect(await deleteNativeSessionLog(stateDir, 's1')).toBe(true)
  })
})