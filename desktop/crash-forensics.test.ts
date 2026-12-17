import { mkdirSync, readFileSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rmRf, tempDir } from '../server/__test-utils__/index.js'
import { DesktopRunBreadcrumb, pruneCrashDumps, type DesktopRuntimeRecord } from './crash-forensics.js'

const dirs: string[] = []

function temp(suffix: string): string {
  const dir = tempDir(suffix)
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmRf(dir)
})

function runtimePath(stateDir: string): string {
  return join(stateDir, 'desktop-runtime.json')
}

function readRuntime(stateDir: string): DesktopRuntimeRecord {
  return JSON.parse(readFileSync(runtimePath(stateDir), 'utf8')) as DesktopRuntimeRecord
}

function breadcrumb(stateDir: string, lines: string[], now: () => number, heartbeatMs = 0): DesktopRunBreadcrumb {
  return new DesktopRunBreadcrumb({
    stateDir,
    version: '0.8.0',
    electron: '45.7.0',
    pid: 4242,
    now,
    heartbeatMs,
    record: (msg) => { lines.push(msg) },
  })
}

describe('DesktopRunBreadcrumb', () => {
  it('starts a fresh run with no previous-run line', () => {
    const stateDir = temp('crash-breadcrumb')
    const lines: string[] = []
    breadcrumb(stateDir, lines, () => 1000).begin()

    expect(lines).toEqual([])
    expect(readRuntime(stateDir)).toMatchObject({
      v: 1,
      pid: 4242,
      startedAt: 1000,
      lastSeenAt: 1000,
      version: '0.8.0',
      electron: '45.7.0',
      lastEvent: 'boot',
    })
  })

  it('reports an unclean previous run with its last known state', () => {
    const stateDir = temp('crash-breadcrumb')
    const lines: string[] = []
    let clock = 1000
    const first = breadcrumb(stateDir, lines, () => clock)
    first.begin()
    clock = 2000
    first.event('window-hidden')
    // The process disappears here — no finish() call.

    const second = breadcrumb(stateDir, lines, () => clock)
    second.begin()

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('previous run did not exit cleanly: pid=4242')
    expect(lines[0]).toContain('lastSeenAt=1970-01-01T00:00:02.000Z')
    expect(lines[0]).toContain('lastEvent=window-hidden')
    expect(readRuntime(stateDir).lastEvent).toBe('boot')
  })

  it('reports a clean previous run after finish() with its reason', () => {
    const stateDir = temp('crash-breadcrumb')
    const lines: string[] = []
    let clock = 1000
    const first = breadcrumb(stateDir, lines, () => clock)
    first.begin()
    clock = 2000
    first.finish('tray')

    const second = breadcrumb(stateDir, lines, () => clock)
    second.begin()

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('previous run exited cleanly: pid=4242')
    expect(lines[0]).toContain('reason=tray')
    expect(readRuntime(stateDir).lastEvent).toBe('boot')
  })

  it('updates lastEvent and lastSeenAt synchronously on event()', () => {
    const stateDir = temp('crash-breadcrumb')
    const lines: string[] = []
    let clock = 100
    const run = breadcrumb(stateDir, lines, () => clock)
    run.begin()
    clock = 250
    run.event('render-process-gone:crashed')

    expect(readRuntime(stateDir)).toMatchObject({
      lastSeenAt: 250,
      lastEvent: 'render-process-gone:crashed',
    })
  })

  it('refreshes lastSeenAt on the heartbeat and stops after finish()', () => {
    vi.useFakeTimers()
    const stateDir = temp('crash-breadcrumb')
    const lines: string[] = []
    let clock = 1000
    const run = breadcrumb(stateDir, lines, () => clock, 60_000)
    run.begin()

    clock = 2000
    vi.advanceTimersByTime(60_000)
    expect(readRuntime(stateDir).lastSeenAt).toBe(2000)
    expect(readRuntime(stateDir).lastEvent).toBe('boot')

    clock = 3000
    run.finish('window-action')
    clock = 4000
    vi.advanceTimersByTime(120_000)
    expect(readRuntime(stateDir).lastSeenAt).toBe(3000)
    expect(readRuntime(stateDir)).toMatchObject({ clean: true, cleanReason: 'window-action' })
  })

  it('records a corrupt previous breadcrumb instead of throwing', () => {
    const stateDir = temp('crash-breadcrumb')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(runtimePath(stateDir), 'not json{')
    const lines: string[] = []

    breadcrumb(stateDir, lines, () => 1000).begin()

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('previous run breadcrumb corrupt')
    expect(readRuntime(stateDir).lastEvent).toBe('boot')
  })
})

describe('pruneCrashDumps', () => {
  it('keeps the newest dumps and removes the rest, ignoring non-dumps', () => {
    const dir = temp('crash-dumps')
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 5; i++) {
      const file = join(dir, `crash-${i}.dmp`)
      writeFileSync(file, 'dmp')
      const seconds = 1_700_000_000 + i * 60
      utimesSync(file, seconds, seconds)
    }
    writeFileSync(join(dir, 'notes.txt'), 'keep')

    const removed = pruneCrashDumps(dir, 2)

    expect(removed).toBe(3)
    expect(existsSync(join(dir, 'crash-0.dmp'))).toBe(false)
    expect(existsSync(join(dir, 'crash-1.dmp'))).toBe(false)
    expect(existsSync(join(dir, 'crash-2.dmp'))).toBe(false)
    expect(existsSync(join(dir, 'crash-3.dmp'))).toBe(true)
    expect(existsSync(join(dir, 'crash-4.dmp'))).toBe(true)
    expect(existsSync(join(dir, 'notes.txt'))).toBe(true)
  })

  it('walks crashpad subdirectories and removes each pruned dump with its metadata', () => {
    const dir = temp('crash-dumps')
    const reports = join(dir, 'reports')
    const pending = join(dir, 'pending')
    mkdirSync(reports, { recursive: true })
    mkdirSync(pending, { recursive: true })
    const writeDump = (sub: string, name: string, seconds: number): void => {
      const dmp = join(sub, `${name}.dmp`)
      writeFileSync(dmp, 'dmp')
      writeFileSync(join(sub, `${name}.meta`), 'meta')
      utimesSync(dmp, seconds, seconds)
    }
    writeDump(reports, 'old', 1_700_000_000)
    writeDump(pending, 'new', 1_700_000_600)

    const removed = pruneCrashDumps(dir, 1)

    expect(removed).toBe(1)
    expect(existsSync(join(reports, 'old.dmp'))).toBe(false)
    expect(existsSync(join(reports, 'old.meta'))).toBe(false)
    expect(existsSync(join(pending, 'new.dmp'))).toBe(true)
    expect(existsSync(join(pending, 'new.meta'))).toBe(true)
  })

  it('is a no-op for a missing directory', () => {
    const stateDir = temp('crash-dumps')
    expect(pruneCrashDumps(join(stateDir, 'missing'), 20)).toBe(0)
  })
})
