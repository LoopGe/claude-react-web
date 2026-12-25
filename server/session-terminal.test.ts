import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpError } from './errors.js'

const { mockCapability } = vi.hoisted(() => ({
  mockCapability: vi.fn<() => { supported: boolean; reason?: string }>(() => ({ supported: true })),
}))
vi.mock('./terminal-capability.js', () => ({ terminalCapability: mockCapability }))

import { SessionTerminalService } from './session-terminal.js'

function makeService(resolved: { exists: true; cwd?: string } | { exists: false }) {
  const stateDir = mkdtempSync(join(tmpdir(), 'crw-terminal-service-'))
  const lifecycle = vi.fn()
  const service = new SessionTerminalService({
    stateDir,
    host: {
      resolveSession: () => resolved,
      notifyLifecycleChanged: lifecycle,
    },
  })
  return {
    service,
    lifecycle,
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  }
}

function expectHttpError(fn: () => unknown, status: number, message?: RegExp): void {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(HttpError)
  expect((caught as HttpError).status).toBe(status)
  if (message) expect((caught as HttpError).message).toMatch(message)
}

describe('SessionTerminalService host boundaries', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    mockCapability.mockReset()
    mockCapability.mockReturnValue({ supported: true })
  })

  it('maps unknown and cwd-less sessions to the existing HTTP errors and null subscribe', () => {
    const unknown = makeService({ exists: false })
    cleanups.push(unknown.cleanup)
    expect(unknown.service.isRunning('missing')).toBe(false)
    expect(unknown.service.subscribeTerminal('missing')).toBeNull()
    expectHttpError(() => unknown.service.terminalSnapshot('missing'), 404, /not found/)

    const noCwd = makeService({ exists: true })
    cleanups.push(noCwd.cleanup)
    expectHttpError(() => noCwd.service.terminalSnapshot('s1'), 400, /no cwd/)
    expectHttpError(() => noCwd.service.terminalCreate('s1', 80, 24), 400, /no cwd/)
  })

  it('applies the capability gate before the unknown-session check on every op', () => {
    mockCapability.mockReturnValue({ supported: false, reason: 'node-pty unavailable' })
    const unknown = makeService({ exists: false })
    cleanups.push(unknown.cleanup)
    expect(unknown.service.isSupported()).toBe(false)
    expectHttpError(() => unknown.service.terminalCreate('missing', 80, 24), 400, /terminal not supported/)
    expectHttpError(() => unknown.service.terminalInput('missing', 't1', 'x'), 400, /terminal not supported/)
    expectHttpError(() => unknown.service.terminalResize('missing', 't1', 80, 24), 400, /terminal not supported/)
    expectHttpError(() => unknown.service.terminalClose('missing'), 400, /terminal not supported/)
    expectHttpError(() => unknown.service.terminalSnapshot('missing'), 400, /terminal not supported/)
    expectHttpError(() => unknown.service.subscribeTerminal('missing'), 400, /terminal not supported/)
  })

  it('supports idempotent dispose/delete for absent slots', () => {
    const unknown = makeService({ exists: false })
    cleanups.push(unknown.cleanup)
    unknown.service.dispose('missing')
    unknown.service.disposeAll()
    unknown.service.delete('missing')
    unknown.service.recordActiveGauge()
    expect(unknown.lifecycle).not.toHaveBeenCalled()
  })
})
