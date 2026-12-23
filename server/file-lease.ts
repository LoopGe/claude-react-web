// server/file-lease.ts
//
// Cross-process write lease for a host-owned file. The first consumer was the
// native session log (its seq chain is validated on every open, so two
// processes must not append to the same log), but the same gate also serializes
// the shared JSON stores and config read-modify-write cycles.
//
// The lease is a single gate file at the caller's lock path:
//
//   <stateDir>/.../<name>.lock
//
// Every process, whether or not the optional native FFI (koffi) is available,
// first owns that file through O_EXCL. A process that can load koffi then adds
// an OS lock on top (POSIX flock, Windows named semaphore). The gate is the
// arbitration point; the OS lock only answers the questions the gate cannot:
// whether a kernel lock is still held, and whether a live PID is a recycled
// one. Processes without koffi stay correct as a gate-only lock, with PID
// liveness as the stale test.
//
// The lease is reference-counted inside the process because a same-process
// writer may hand off to a newer one (the native writer takeover) or because
// several short critical sections overlap. The OS lock is acquired on the
// 0→1 transition and released on 1→0, so a same-process handoff never
// self-blocks and the lock stays held across it.

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createLogger } from './log.js'
import { nativeWin32 } from './win32-native.js'

const log = createLogger('file-lease')

const GATE_VERSION = 1
/** A gate whose file is still being written (empty/partial) is treated as
 *  held until this long, then it is reclaimed as a crashed creator. */
const GATE_GRACE_MS = 5_000
const LOCK_EX = 2
const LOCK_NB = 4
const WAIT_OBJECT_0 = 0
const WAIT_TIMEOUT = 0x102

const SELF_HOSTNAME = hostname()

export type FileLockBackend = 'kernel-posix' | 'kernel-win32' | 'pidfile'

/** Test seam: the lease is synchronous production code, so deterministic
 *  state-machine tests inject the clock, PID probe, and kernel backend rather
 *  than racing real processes for every branch. The cross-process suite covers
 *  the real backends. */
export interface FileLeaseTestHooks {
  now?: () => number
  forcePidfile?: boolean
  pidAlive?: (pid: number) => boolean
  kernelAcquire?: (lockPath: string) => FileKernelAcquireResult
}

export type FileKernelAcquireResult =
  | { readonly status: 'acquired'; readonly release: () => void }
  | { readonly status: 'contended' }
  | { readonly status: 'unavailable' }

export interface FileWriteLease {
  readonly lockPath: string
  /** Idempotent, synchronous, and best-effort: release failures are logged,
   *  never thrown through a caller teardown. */
  release(): void
}

interface GateRecord {
  v: typeof GATE_VERSION
  pid: number
  hostname: string
  token: string
  mechanism: 'pidfile' | 'kernel'
  createdAt: number
  released?: boolean
}

type ParsedGate =
  | { readonly kind: 'valid'; readonly record: GateRecord }
  | { readonly kind: 'unsupported'; readonly version: number }
  | { readonly kind: 'invalid' }

type GateRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid'; readonly mtimeMs: number }
  | { readonly kind: 'unsupported'; readonly version: number; readonly mtimeMs: number }
  | { readonly kind: 'valid'; readonly record: GateRecord; readonly mtimeMs: number }

interface CreatedGate {
  record: GateRecord
  /** Held on POSIX for safe released-tombstone writes and inode checks;
   *  null on Windows because an open handle blocks removal. */
  fd: number | null
}

interface LeaseEntry {
  refs: number
  exclusive: boolean
  lease: GateLease
}

type KoffiFunction = (...args: unknown[]) => number

interface KoffiLibrary {
  func(...args: unknown[]): KoffiFunction
}

interface KoffiApi {
  load(name: string): KoffiLibrary
  errno?: () => number
  os?: { errno?: Record<string, number> }
}

interface KoffiState {
  status: 'unknown' | 'ok' | 'failed'
  api?: KoffiApi
  reason?: string
}

type KernelBinding =
  | { readonly kind: 'native' }
  | { readonly kind: 'posix'; readonly flock: KoffiFunction }
  | {
      readonly kind: 'win32'
      readonly createSemaphore: KoffiFunction
      readonly wait: KoffiFunction
      readonly releaseSemaphore: KoffiFunction
      readonly closeHandle: KoffiFunction
    }
  | { readonly kind: 'unavailable'; readonly reason: string }

const entries = new Map<string, LeaseEntry>()
let testHooks: FileLeaseTestHooks | undefined
let koffiState: KoffiState = { status: 'unknown' }
let kernelBinding: KernelBinding | undefined

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

function currentTime(): number {
  return testHooks?.now ? testHooks.now() : Date.now()
}

function isFresh(mtimeMs: number, now: number): boolean {
  // A future mtime (clock skew) is fresh, which only makes reclamation more
  // conservative.
  return now - mtimeMs < GATE_GRACE_MS
}

function canonicalPath(requested: string): string {
  const directory = dirname(requested)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  let canonicalDir: string
  try {
    canonicalDir = realpathSync.native(directory)
  } catch {
    canonicalDir = resolve(directory)
  }
  return join(canonicalDir, basename(requested))
}

/** Windows paths are case-insensitive; the in-process map and the named
 *  semaphore both key on this spelling. POSIX keeps the exact path. */
function leaseKey(lockPath: string): string {
  return process.platform === 'win32' ? lockPath.toLowerCase() : lockPath
}

function parseGate(raw: string): ParsedGate {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { kind: 'invalid' }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'invalid' }
  const obj = value as Record<string, unknown>
  if (typeof obj.v !== 'number' || !Number.isInteger(obj.v)) return { kind: 'invalid' }
  if (obj.v !== GATE_VERSION) return { kind: 'unsupported', version: obj.v }
  const { pid, hostname: host, token, mechanism, createdAt, released } = obj
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return { kind: 'invalid' }
  if (typeof host !== 'string' || host === '') return { kind: 'invalid' }
  if (typeof token !== 'string' || token === '') return { kind: 'invalid' }
  if (mechanism !== 'pidfile' && mechanism !== 'kernel') return { kind: 'invalid' }
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return { kind: 'invalid' }
  if (released !== undefined && typeof released !== 'boolean') return { kind: 'invalid' }
  return {
    kind: 'valid',
    record: {
      v: GATE_VERSION,
      pid,
      hostname: host,
      token,
      mechanism,
      createdAt,
      ...(released === true ? { released: true } : {}),
    },
  }
}

function readGate(lockPath: string): GateRead {
  let raw: string
  let mtimeMs: number
  try {
    raw = readFileSync(lockPath, 'utf8')
    mtimeMs = statSync(lockPath).mtimeMs
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { kind: 'missing' }
    throw error
  }
  const parsed = parseGate(raw)
  if (parsed.kind === 'unsupported') return { ...parsed, mtimeMs }
  if (parsed.kind === 'invalid') return { kind: 'invalid', mtimeMs }
  return { kind: 'valid', record: parsed.record, mtimeMs }
}

function tryCreateGate(lockPath: string, now: number): CreatedGate | undefined {
  let fd: number
  try {
    fd = openSync(lockPath, 'wx', 0o600)
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return undefined
    throw error
  }
  const record: GateRecord = {
    v: GATE_VERSION,
    pid: process.pid,
    hostname: SELF_HOSTNAME,
    token: randomUUID(),
    mechanism: 'pidfile',
    createdAt: now,
  }
  try {
    writeSync(fd, JSON.stringify(record))
  } catch (error) {
    try { closeSync(fd) } catch { /* best-effort */ }
    try { rmSync(lockPath, { force: true }) } catch { /* best-effort */ }
    throw error
  }
  if (process.platform === 'win32') {
    // Windows refuses to remove a file with an open handle, and the semaphore
    // does not need the gate fd. Close it before returning.
    try { closeSync(fd) } catch { /* best-effort */ }
    return { record, fd: null }
  }
  return { record, fd }
}

/** Rewrite this process's gate in place. On POSIX the write goes through the
 *  held fd, so a successor that replaced the path cannot be overwritten; on
 *  Windows the token is re-read immediately before the path write. */
function writeGateRecord(lockPath: string, fd: number | null, record: GateRecord): void {
  const json = JSON.stringify(record)
  if (fd !== null) {
    try {
      ftruncateSync(fd, 0)
      writeSync(fd, json, 0)
    } catch (error) {
      log.warn(`could not rewrite session lock gate ${lockPath}:`, error)
    }
    return
  }
  try {
    const current = readGate(lockPath)
    if (current.kind !== 'valid' || current.record.token !== record.token) return
    writeFileSync(lockPath, json)
  } catch (error) {
    log.warn(`could not rewrite session lock gate ${lockPath}:`, error)
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  if (testHooks?.pidAlive) return testHooks.pidAlive(pid)
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function koffi(): KoffiApi | undefined {
  if (koffiState.status === 'ok') return koffiState.api
  if (koffiState.status === 'failed') return undefined
  try {
    const require = createRequire(import.meta.url)
    const api = require('koffi') as KoffiApi
    if (!api || typeof api.load !== 'function') throw new Error('koffi has no load()')
    koffiState = { status: 'ok', api }
    return api
  } catch (error) {
    koffiState = {
      status: 'failed',
      reason: error instanceof Error ? error.message : String(error),
    }
    log.warn(
      `cross-process session locking: koffi unavailable, using the pidfile gate (${koffiState.reason})`,
    )
    return undefined
  }
}

function win32Function(
  library: KoffiLibrary,
  name: string,
  result: string,
  args: readonly string[],
): KoffiFunction {
  return library.func('__stdcall', name, result, [...args])
}

function win32SemaphoreName(lockPath: string): string {
  return `Local\\claude-react-web-session-lock-v1-${
    createHash('sha256').update(lockPath.toLowerCase()).digest('hex')
  }`
}

function kernelBindingOf(): KernelBinding {
  if (testHooks?.forcePidfile) return { kind: 'unavailable', reason: 'forced pidfile' }
  if (kernelBinding) return kernelBinding
  if (nativeWin32) {
    kernelBinding = { kind: 'native' }
    return kernelBinding
  }
  const api = koffi()
  if (!api) {
    kernelBinding = { kind: 'unavailable', reason: 'koffi unavailable' }
    return kernelBinding
  }
  if (process.platform === 'win32') {
    try {
      const kernel32 = api.load('kernel32.dll')
      kernelBinding = {
        kind: 'win32',
        createSemaphore: win32Function(kernel32, 'CreateSemaphoreW', 'intptr', ['void*', 'int', 'int', 'str16']),
        wait: win32Function(kernel32, 'WaitForSingleObject', 'uint', ['intptr', 'uint']),
        releaseSemaphore: win32Function(kernel32, 'ReleaseSemaphore', 'int', ['intptr', 'int', 'void*']),
        closeHandle: win32Function(kernel32, 'CloseHandle', 'int', ['intptr']),
      }
      return kernelBinding
    } catch (error) {
      kernelBinding = {
        kind: 'unavailable',
        reason: error instanceof Error ? error.message : String(error),
      }
      log.warn(`cross-process session locking: win32 kernel lock unavailable (${kernelBinding.reason})`)
      return kernelBinding
    }
  }
  const candidates = process.platform === 'darwin'
    ? ['libc.dylib', '/usr/lib/libSystem.B.dylib']
    : ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.so']
  for (const candidate of candidates) {
    try {
      const libc = api.load(candidate)
      kernelBinding = {
        kind: 'posix',
        flock: libc.func('int', 'flock', ['int', 'int']),
      }
      return kernelBinding
    } catch {
      // Try the next libc spelling.
    }
  }
  kernelBinding = { kind: 'unavailable', reason: 'no libc flock binding' }
  log.warn(`cross-process session locking: POSIX kernel lock unavailable (${kernelBinding.reason})`)
  return kernelBinding
}

function acquireKernel(lockPath: string): FileKernelAcquireResult {
  if (testHooks?.forcePidfile) return { status: 'unavailable' }
  if (testHooks?.kernelAcquire) return testHooks.kernelAcquire(lockPath)
  const binding = kernelBindingOf()
  if (binding.kind === 'unavailable') return { status: 'unavailable' }
  try {
    if (binding.kind === 'native') {
      const native = nativeWin32
      if (!native) return { status: 'unavailable' }
      const lock = process.platform === 'win32'
        ? native.tryAcquireWin32Semaphore(win32SemaphoreName(lockPath))
        : native.tryAcquirePosixFlock(lockPath)
      if (lock.status === 'acquired') {
        let released = false
        return {
          status: 'acquired',
          release: () => {
            if (released) return
            released = true
            lock.release()
          },
        }
      }
      return { status: lock.status === 'contended' ? 'contended' : 'unavailable' }
    }
    if (binding.kind === 'posix') {
      let fd: number
      try {
        fd = openSync(lockPath, 'r')
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return { status: 'unavailable' }
        throw error
      }
      if (binding.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
        try { closeSync(fd) } catch { /* best-effort */ }
        return { status: 'contended' }
      }
      let released = false
      return {
        status: 'acquired',
        release: () => {
          if (released) return
          released = true
          try { closeSync(fd) } catch (error) { log.warn('session lock fd close failed:', error) }
        },
      }
    }
    const name = win32SemaphoreName(lockPath)
    const handle = Number(binding.createSemaphore(null, 1, 1, name))
    if (handle === 0) return { status: 'unavailable' }
    const wait = Number(binding.wait(handle, 0))
    if (wait === WAIT_OBJECT_0) {
      let released = false
      return {
        status: 'acquired',
        release: () => {
          if (released) return
          released = true
          try { binding.releaseSemaphore(handle, 1, null) } catch (error) {
            log.warn('session lock semaphore release failed:', error)
          }
          try { binding.closeHandle(handle) } catch (error) {
            log.warn('session lock semaphore close failed:', error)
          }
        },
      }
    }
    try { binding.closeHandle(handle) } catch { /* best-effort */ }
    if (wait === WAIT_TIMEOUT) return { status: 'contended' }
    return { status: 'unavailable' }
  } catch (error) {
    log.warn(
      `cross-process session lock backend failed, keeping the gate only: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return { status: 'unavailable' }
  }
}

function classifyGate(read: GateRead, lockPath: string, now: number): 'stale' | 'held' {
  if (read.kind === 'missing') return 'stale'
  if (read.kind === 'invalid') return isFresh(read.mtimeMs, now) ? 'held' : 'stale'
  if (read.kind === 'unsupported') {
    // A newer protocol may mean something this build cannot safely reap.
    return 'held'
  }
  const record = read.record
  if (record.released === true) return 'stale'
  if (record.hostname !== SELF_HOSTNAME) return 'held'
  // A gate owned by this PID without an in-process entry is a recycled PID
  // (or a release whose map entry was already dropped).
  if (record.pid === process.pid) return 'stale'
  if (!isPidAlive(record.pid)) return 'stale'
  if (record.mechanism === 'pidfile') return 'held'
  const kernelAvailable = testHooks?.kernelAcquire !== undefined
    || kernelBindingOf().kind !== 'unavailable'
  if (!kernelAvailable) return 'held'
  const probe = acquireKernel(lockPath)
  if (probe.status === 'acquired') {
    probe.release()
    // A live kernel owner that released the OS lock is already past its write
    // path. Keep the fresh-gate guard for the create→lock window.
    return isFresh(read.mtimeMs, now) ? 'held' : 'stale'
  }
  return 'held'
}

type ReapResult = 'reaped' | 'missing' | 'blocked'

function reapGate(lockPath: string): ReapResult {
  const stale = `${lockPath}.stale-${randomUUID()}`
  try {
    renameSync(lockPath, stale)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return 'missing'
    if (isErrno(error, 'EPERM') || isErrno(error, 'EBUSY') || isErrno(error, 'EACCES')) {
      return 'blocked'
    }
    throw error
  }
  try { rmSync(stale, { force: true }) } catch (error) {
    log.warn(`could not remove stale session lock ${stale}:`, error)
  }
  return 'reaped'
}

class GateLease {
  private released = false

  constructor(
    readonly lockPath: string,
    private readonly fd: number | null,
    private readonly record: GateRecord,
    private readonly releaseKernel: (() => void) | null,
  ) {}

  release(): void {
    if (this.released) return
    this.released = true
    this.markReleased()
    this.unlinkIfOurs()
    if (this.releaseKernel) {
      try { this.releaseKernel() } catch (error) { log.warn('session lock release failed:', error) }
    }
    if (this.fd !== null) {
      try { closeSync(this.fd) } catch (error) { log.warn('session lock gate close failed:', error) }
    }
  }

  /** Leave a durable released tombstone so a failed unlink (or a slow
   *  successor reader) cannot mistake a live PID for an active writer. POSIX
   *  writes through the held fd, which cannot hit a successor's replacement. */
  private markReleased(): void {
    const record: GateRecord = { ...this.record, released: true }
    if (this.fd !== null) {
      try {
        ftruncateSync(this.fd, 0)
        writeSync(this.fd, JSON.stringify(record), 0)
      } catch (error) {
        log.warn(`could not mark session lock ${this.lockPath} released:`, error)
      }
      return
    }
    try {
      const current = readGate(this.lockPath)
      if (current.kind !== 'valid' || current.record.token !== this.record.token) return
      writeFileSync(this.lockPath, JSON.stringify(record))
    } catch (error) {
      log.warn(`could not mark session lock ${this.lockPath} released:`, error)
    }
  }

  private unlinkIfOurs(): void {
    if (this.fd !== null) {
      try {
        const held = fstatSync(this.fd, { bigint: true })
        const current = statSync(this.lockPath, { bigint: true })
        if (held.ino !== current.ino || held.dev !== current.dev) return
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return
        log.warn(`could not verify session lock inode ${this.lockPath}:`, error)
        return
      }
      try { rmSync(this.lockPath, { force: true }) } catch (error) {
        log.warn(`could not remove session lock ${this.lockPath}:`, error)
      }
      return
    }
    try {
      const current = readGate(this.lockPath)
      if (current.kind !== 'valid' || current.record.token !== this.record.token) return
      rmSync(this.lockPath, { force: true })
    } catch (error) {
      log.warn(`could not remove session lock ${this.lockPath}:`, error)
    }
  }
}

type HeldErrorFactory = (detail: string) => Error

function acquireFresh(lockPath: string, onHeld: HeldErrorFactory): GateLease {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = currentTime()
    const created = tryCreateGate(lockPath, now)
    if (created) {
      const kernel = acquireKernel(lockPath)
      if (kernel.status === 'contended') {
        new GateLease(lockPath, created.fd, created.record, null).release()
        throw onHeld('kernel lock is held')
      }
      if (kernel.status === 'acquired') {
        const current = readGate(lockPath)
        if (current.kind !== 'valid' || current.record.token !== created.record.token) {
          kernel.release()
          new GateLease(lockPath, created.fd, created.record, null).release()
          continue
        }
        const record: GateRecord = { ...created.record, mechanism: 'kernel' }
        writeGateRecord(lockPath, created.fd, record)
        return new GateLease(lockPath, created.fd, record, kernel.release)
      }
      // Gate-only: the gate itself excludes every other process.
      return new GateLease(lockPath, created.fd, created.record, null)
    }

    const current = readGate(lockPath)
    const decision = classifyGate(current, lockPath, now)
    if (decision === 'held') {
      throw onHeld('another process holds the gate')
    }
    const reaped = reapGate(lockPath)
    if (reaped === 'blocked') {
      throw onHeld('stale gate could not be reclaimed')
    }
    // 'missing' and 'reaped' both retry the O_EXCL create.
  }
  throw onHeld('gate contention after retries')
}

function handleFor(key: string): FileWriteLease {
  let released = false
  return {
    get lockPath() {
      return entries.get(key)?.lease.lockPath ?? ''
    },
    release: () => {
      if (released) return
      released = true
      const entry = entries.get(key)
      if (!entry) return
      entry.refs -= 1
      if (entry.refs > 0) return
      entries.delete(key)
      entry.lease.release()
    },
  }
}

function acquireLeaseAt(
  lockPath: string,
  onHeld: HeldErrorFactory,
  exclusive: boolean,
): FileWriteLease {
  const key = leaseKey(lockPath)
  const existing = entries.get(key)
  if (existing) {
    if (exclusive) throw onHeld('a writer is active in this process')
    if (existing.exclusive) throw onHeld('an exclusive operation is in progress')
    existing.refs += 1
    return handleFor(key)
  }
  const lease = acquireFresh(lockPath, onHeld)
  entries.set(key, { refs: 1, exclusive, lease })
  return handleFor(key)
}

/** Cross-process lease with exclusive in-process ownership: no other writer
 *  here or in another process. Used by delete/publication paths. */
export function acquireFileExclusiveLease(
  lockPath: string,
  onHeld: (detail: string) => Error,
): FileWriteLease {
  return acquireLeaseAt(canonicalPath(lockPath), onHeld, true)
}

/** Cross-process lease for a host-owned file. The caller supplies the
 *  contention error so a store keeps its own error type; parent directories
 *  are created. */
export function acquireFileWriteLease(
  lockPath: string,
  onHeld: (detail: string) => Error,
): FileWriteLease {
  return acquireLeaseAt(canonicalPath(lockPath), onHeld, false)
}

function canonicalProbePath(requested: string): string {
  const directory = dirname(requested)
  let canonicalDir: string
  try {
    canonicalDir = realpathSync.native(directory)
  } catch {
    canonicalDir = resolve(directory)
  }
  return join(canonicalDir, basename(requested))
}

/** Read-only probe: is a lease currently held for this lock path (by this
 *  process OR another live process/host)? Never acquires or reaps a gate and
 *  never creates directories. Used by cross-host ownership guardrails before
 *  attempting to resume/deliver to a session. Errors classify as not held. */
export function isFileLeaseHeld(lockPath: string): boolean {
  let canonical: string
  try {
    canonical = canonicalProbePath(lockPath)
  } catch {
    return false
  }
  if (entries.has(leaseKey(canonical))) return true
  let read: GateRead
  try {
    read = readGate(canonical)
  } catch {
    return false
  }
  if (read.kind === 'missing') return false
  try {
    return classifyGate(read, canonical, currentTime()) === 'held'
  } catch {
    return true
  }
}

export function fileLockBackend(): FileLockBackend {
  if (testHooks?.forcePidfile) return 'pidfile'
  const binding = kernelBindingOf()
  return binding.kind === 'posix'
    ? 'kernel-posix'
    : binding.kind === 'win32'
      ? 'kernel-win32'
      : binding.kind === 'native'
        ? process.platform === 'win32'
          ? 'kernel-win32'
          : 'kernel-posix'
        : 'pidfile'
}

export function __setFileLeaseTestHooks(
  hooks: FileLeaseTestHooks | undefined,
): void {
  testHooks = hooks
}

export function __resetFileLeasesForTest(): void {
  for (const entry of entries.values()) entry.lease.release()
  entries.clear()
  testHooks = undefined
}