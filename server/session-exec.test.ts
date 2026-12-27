import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTestSession } from './__test-utils__/session.js'
import { SessionExecController } from './session-exec.js'

const execCommand = vi.fn()
vi.mock('./exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./exec.js')>()
  return { ...actual, execCommand: (...args: unknown[]) => execCommand(...args) }
})

function makeController(opts: { live?: boolean; noCwd?: boolean } = {}) {
  const session = makeTestSession({
    meta: {
      id: 'exec-1',
      ...(opts.noCwd ? {} : { cwd: '/tmp' }),
    },
  })
  session.runtime.turn.running = opts.live ?? true
  const turn = {
    dispatchUserMessage: vi.fn(),
    pushToSession: vi.fn(),
  }
  const host = {
    getSession: vi.fn((id: string) => (id === session.meta.id ? session : undefined)),
    requireRunnable: vi.fn((id: string) => {
      if (id !== session.meta.id) throw new Error('unknown session')
      return session
    }),
    assertTranscriptMutable: vi.fn(),
    assertRebuildAdmission: vi.fn(),
    broadcastSessionUpdate: vi.fn(),
  }
  const controller = new SessionExecController({ turn, host })
  return { controller, session, turn, host }
}

describe('SessionExecController', () => {
  beforeEach(() => {
    execCommand.mockReset()
  })

  it('runs local `!` through the ring only and resets idle turn state', async () => {
    execCommand.mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0, interrupted: false, truncated: false })
    const { controller, session, turn, host } = makeController()
    const result = await controller.execInSession('exec-1', 'echo hi')
    expect(execCommand).toHaveBeenCalledWith('/tmp', 'echo hi', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(turn.pushToSession).toHaveBeenCalledWith(session, result.message)
    expect(turn.dispatchUserMessage).not.toHaveBeenCalled()
    expect(result.message.message).toMatchObject({
      content: expect.stringContaining('<bash-input>echo hi</bash-input>'),
    })
    expect(host.broadcastSessionUpdate).toHaveBeenCalledWith(session)
    expect(controller.isRunning(session)).toBe(false)
  })

  it('runs shared `!!` through dispatch and preserves an existing in-flight turn', async () => {
    execCommand.mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0, interrupted: false, truncated: false })
    const { controller, session, turn, host } = makeController()
    session.runtime.turn.pendingTurns = 1
    await controller.execInSession('exec-1', 'echo hi', { share: true })
    expect(turn.dispatchUserMessage).toHaveBeenCalledWith(session, expect.any(Object))
    expect(turn.pushToSession).not.toHaveBeenCalled()
    expect(host.broadcastSessionUpdate).not.toHaveBeenCalled()
    expect(session.runtime.turn.pendingTurns).toBe(1)
  })

  it('aborts the parked controller on abortExec/unload and rejects no-cwd runs', async () => {
    execCommand.mockImplementation((_cwd: string, _cmd: string, options: { signal: AbortSignal }) => new Promise((resolve) => {
      options.signal.addEventListener('abort', () => resolve({
        stdout: '', stderr: '', exitCode: null, interrupted: true, truncated: false,
      }))
    }))
    const { controller, session } = makeController()
    const pending = controller.execInSession('exec-1', 'long')
    await Promise.resolve()
    expect(controller.isRunning(session)).toBe(true)
    controller.abortExec('exec-1')
    const result = await pending
    expect(result.interrupted).toBe(true)
    expect(controller.isRunning(session)).toBe(false)
    expect(() => controller.abortExec('missing')).not.toThrow()

    const noCwd = makeController({ noCwd: true })
    await expect(noCwd.controller.execInSession('exec-1', 'x')).rejects.toMatchObject({ status: 400 })
  })
})
