import { describe, expect, it, vi } from 'vitest'
import type { PluginApprovalRequest, PluginApprovalResult } from '@claude-react-web/plugin-api'
import {
  AppPermissionService,
  buildApprovalRequest,
  PERMISSIONS_STORAGE_KEY,
  SCREEN_CAPTURE_IDENTITY,
  type CuaCall,
  type PermissionDoc,
  type PermissionStorage,
  type RevokeEvent,
} from '../src/app-permissions.js'
import { CuaHelperError } from '../src/helper-client.js'
import { appIdentityFromProcess, aumidAppIdentity, executableAppIdentity } from '../src/app-identity.js'

const APP = { id: 'a'.repeat(64), name: 'Editor', executablePath: 'C:\\Apps\\Editor.exe' }

function memoryStorage(): PermissionStorage & { doc: () => PermissionDoc | undefined } {
  let raw: unknown
  return {
    get: async () => (raw === undefined ? { found: false as const } : { value: raw }),
    set: async (_scope, _key, value) => {
      raw = value
      return { ok: true as const }
    },
    doc: () => raw as PermissionDoc | undefined,
  }
}

function callFor(
  sessionId: string,
  approve: (request: PluginApprovalRequest) => Promise<PluginApprovalResult> | PluginApprovalResult,
  signal = new AbortController().signal,
): CuaCall {
  return { sessionId, signal, approve: async (request) => approve(request) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('AppPermissionService', () => {
  it('prompts once per session, records the session allow, and audits it', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage, now: () => 1000 })
    const requests: PluginApprovalRequest[] = []
    const call = callFor('s1', (request) => {
      requests.push(request)
      return { outcome: 'approved', remember: false }
    })

    const lease1 = await service.ensureAccess(call, APP, 'operate')
    const lease2 = await service.ensureAccess(call, APP, 'operate')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      title: { en: 'Allow computer use to read, capture, and control "Editor"?' },
      warning: {
        en: 'The assistant can read and capture this app, bring it to the foreground, and move the pointer or type on your behalf.',
        zh: '助手可读取并截取此应用，将其切到前台，并可能移动鼠标或代你输入。',
      },
      subject: { name: 'Editor', detail: 'C:\\Apps\\Editor.exe' },
      remember: true,
    })
    expect(lease1).toMatchObject({ appId: APP.id, sessionRevision: 1, revoked: 0 })
    expect(lease2.sessionRevision).toBe(1)

    const doc = storage.doc()!
    expect(doc.apps[APP.id]).toMatchObject({
      always: false,
      alwaysDeny: false,
      sessions: { s1: { revision: 1, decidedAt: 1000 } },
    })
    expect(doc.audit.at(-1)).toMatchObject({
      action: 'allow-session',
      appId: APP.id,
      appName: 'Editor',
      sessionId: 's1',
    })
    expect(await service.sessionState('s1')).toEqual([
      { id: APP.id, name: 'Editor', executablePath: 'C:\\Apps\\Editor.exe', always: false, alwaysDeny: false },
    ])

    const other = await service.ensureAccess(callFor('s2', () => ({ outcome: 'approved', remember: false })), APP, 'operate')
    expect(other.sessionRevision).toBe(1)
  })

  it('records always allow and auto-grants other sessions without prompting', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    await service.ensureAccess(callFor('s1', () => ({ outcome: 'approved', remember: true })), APP, 'operate')

    const approve = vi.fn()
    const lease = await service.ensureAccess(callFor('s2', approve), APP, 'operate')
    expect(approve).not.toHaveBeenCalled()
    expect(lease.sessionRevision).toBe(1)

    const doc = storage.doc()!
    expect(doc.apps[APP.id]).toMatchObject({ always: true, alwaysDeny: false })
    expect(doc.apps[APP.id].sessions.s2).toBeDefined()
    expect(doc.audit.map((entry) => entry.action)).toEqual(['allow-always'])
    const state = await service.state()
    expect(state.allowedApps).toEqual([{ id: APP.id, name: 'Editor', executablePath: 'C:\\Apps\\Editor.exe' }])
    expect(state.blockedApps).toEqual([])
  })

  it('denies one request without persisting and asks again next time', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    const approve = vi.fn<() => Promise<PluginApprovalResult>>()
      .mockResolvedValueOnce({ outcome: 'denied', remember: false })
      .mockResolvedValueOnce({ outcome: 'approved', remember: false })
    const call = callFor('s1', approve)

    const failure = await service.ensureAccess(call, APP, 'operate').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(CuaHelperError)
    expect((failure as CuaHelperError).code).toBe('APP_ACCESS_DENIED')
    expect(storage.doc()!.apps[APP.id]).toBeUndefined()
    expect(storage.doc()!.audit.at(-1)).toMatchObject({ action: 'deny', appId: APP.id })

    await expect(service.ensureAccess(call, APP, 'operate')).resolves.toMatchObject({ appId: APP.id })
    expect(approve).toHaveBeenCalledTimes(2)
  })

  it('records always deny, clears allows, aborts active work, and rejects later requests', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    const lease = await service.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: false })),
      APP,
      'operate',
    )
    const events: RevokeEvent[] = []
    service.onRevoked((event) => events.push(event))
    const started = deferred<void>()
    const active = service.runLease(lease, new AbortController().signal, (signal) => {
      started.resolve()
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    await started.promise

    const denied = await service.ensureAccess(
      callFor('s2', () => ({ outcome: 'denied', remember: true })),
      APP,
      'operate',
    ).catch((error: unknown) => error)
    expect((denied as CuaHelperError).code).toBe('APP_ACCESS_DENIED')
    await expect(active).rejects.toMatchObject({ code: 'APP_ACCESS_DENIED' })
    expect(events).toEqual([{ appId: APP.id }])

    const doc = storage.doc()!
    expect(doc.apps[APP.id]).toMatchObject({ always: false, alwaysDeny: true, revoked: 1, sessions: {} })
    expect(doc.audit.map((entry) => entry.action)).toEqual(['allow-session', 'deny-always'])

    const laterApprove = vi.fn()
    await expect(service.ensureAccess(callFor('s3', laterApprove), APP, 'operate'))
      .rejects.toMatchObject({ code: 'APP_ACCESS_DENIED' })
    expect(laterApprove).not.toHaveBeenCalled()
  })

  it('does not offer remember for weak identities and falls back to session-only without storage', async () => {
    const service = new AppPermissionService({ storage: memoryStorage() })
    const requests: PluginApprovalRequest[] = []
    const weak = { id: 'c'.repeat(64), name: 'unknown', weak: true }
    await service.ensureAccess(
      callFor('s1', (request) => {
        requests.push(request)
        return { outcome: 'approved', remember: false }
      }),
      weak,
      'operate',
    )
    expect(requests[0].remember).toBe(false)
    expect(requests[0].subject).toEqual({ name: 'unknown' })

    const noStorage = new AppPermissionService()
    const noStorageRequests: PluginApprovalRequest[] = []
    const call = callFor('s1', (request) => {
      noStorageRequests.push(request)
      return { outcome: 'approved', remember: false }
    })
    await noStorage.ensureAccess(call, APP, 'operate')
    await noStorage.ensureAccess(call, APP, 'operate')
    expect(noStorageRequests).toHaveLength(1)
    expect(noStorageRequests[0].remember).toBe(false)
    expect((await noStorage.state()).persistent).toBe(false)
  })

  it('uses launch wording and carries the optional subject icon', () => {
    const request = buildApprovalRequest(
      { ...APP, icon: 'data:image/png;base64,AA==' },
      'launch',
      true,
    )
    expect(request.title).toMatchObject({ en: 'Allow computer use to launch and control "Editor"?' })
    expect(request.subject).toEqual({
      name: 'Editor',
      detail: 'C:\\Apps\\Editor.exe',
      icon: 'data:image/png;base64,AA==',
    })
    expect(request.remember).toBe(true)
  })

  it.each([
    [{ outcome: 'cancelled' as const }, 'APP_ACCESS_CANCELLED'],
    [{ outcome: 'unavailable' as const, reason: 'no session' }, 'APP_APPROVAL_UNAVAILABLE'],
  ])('maps %j to %s', async (result, code) => {
    const service = new AppPermissionService({ storage: memoryStorage() })
    const failure = await service.ensureAccess(callFor('s1', () => result), APP, 'operate')
      .catch((error: unknown) => error)
    expect((failure as CuaHelperError).code).toBe(code)
  })

  it('maps a throwing approver to APP_APPROVAL_UNAVAILABLE', async () => {
    const service = new AppPermissionService({ storage: memoryStorage() })
    const failure = await service.ensureAccess(
      callFor('s1', () => {
        throw new Error('dialogs missing')
      }),
      APP,
      'operate',
    ).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'APP_APPROVAL_UNAVAILABLE' })
  })

  it('revokes always allow without interrupting active sessions and clears denials on request', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    const lease = await service.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: true })),
      APP,
      'operate',
    )
    expect(await service.revokeAlways(APP.id)).toBe(true)
    expect(storage.doc()!.apps[APP.id]).toMatchObject({ always: false, sessions: { s1: { revision: 1 } } })
    await expect(service.runLease(lease, new AbortController().signal, async () => 'ok')).resolves.toBe('ok')

    const approve = vi.fn(async (): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    await service.ensureAccess(callFor('s2', approve), APP, 'operate')
    expect(approve).toHaveBeenCalledTimes(1)

    await service.ensureAccess(
      callFor('s3', () => ({ outcome: 'denied', remember: true })),
      APP,
      'operate',
    ).catch(() => undefined)
    expect((await service.state()).blockedApps).toEqual([
      { id: APP.id, name: 'Editor', executablePath: 'C:\\Apps\\Editor.exe' },
    ])
    expect(await service.clearDenial(APP.id)).toBe(true)
    expect((await service.state()).blockedApps).toEqual([])
    await service.ensureAccess(callFor('s4', approve), APP, 'operate')
    expect(approve).toHaveBeenCalledTimes(2)
    expect(storage.doc()!.audit.map((entry) => entry.action)).toEqual([
      'allow-always',
      'revoke-always',
      'allow-session',
      'deny-always',
      'clear-denied',
      'allow-session',
    ])
  })

  it('revokes a session grant, invalidating the lease and aborting active work', async () => {
    const service = new AppPermissionService({ storage: memoryStorage() })
    const lease = await service.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: false })),
      APP,
      'operate',
    )
    const events: RevokeEvent[] = []
    service.onRevoked((event) => events.push(event))
    const started = deferred<void>()
    const active = service.runLease(lease, new AbortController().signal, (signal) => {
      started.resolve()
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    await started.promise

    expect(await service.revokeSession('s1', APP.id)).toBe(true)
    await expect(active).rejects.toMatchObject({ code: 'APP_ACCESS_REVOKED' })
    expect(events).toEqual([{ appId: APP.id, sessionId: 's1' }])
    await expect(service.runLease(lease, new AbortController().signal, async () => 'ok'))
      .rejects.toMatchObject({ code: 'APP_ACCESS_REVOKED' })
    expect(await service.sessionState('s1')).toEqual([])

    const approve = vi.fn(async (): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    await service.ensureAccess(callFor('s1', approve), APP, 'operate')
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('reads fresh shared state so another instance sees grants and revocations', async () => {
    const storage = memoryStorage()
    const first = new AppPermissionService({ storage })
    const second = new AppPermissionService({ storage })
    await first.ensureAccess(callFor('s1', () => ({ outcome: 'approved', remember: true })), APP, 'operate')

    const approveSecond = vi.fn()
    await second.ensureAccess(callFor('s2', approveSecond), APP, 'operate')
    expect(approveSecond).not.toHaveBeenCalled()

    const doc = storage.doc()!
    await storage.set('global', PERMISSIONS_STORAGE_KEY, {
      ...doc,
      apps: {
        ...doc.apps,
        [APP.id]: { ...doc.apps[APP.id], always: false, alwaysDeny: true, revoked: 2, sessions: {} },
      },
    })
    await expect(second.ensureAccess(callFor('s3', vi.fn()), APP, 'operate'))
      .rejects.toMatchObject({ code: 'APP_ACCESS_DENIED' })
  })

  it('cancels an always answer when remember was not offered', async () => {
    const service = new AppPermissionService({ storage: memoryStorage() })
    const weak = { id: 'c'.repeat(64), name: 'unknown', weak: true }
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: true,
    }))
    const failure = await service.ensureAccess(callFor('s1', approve), weak, 'operate').catch(
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ code: 'APP_ACCESS_CANCELLED' })
    expect(approve.mock.calls[0][0].remember).toBe(false)
    expect(await service.sessionState('s1')).toEqual([])
  })

  it('degrades a failed always-allow write to session-only without auto-granting other sessions', async () => {
    const storage: PermissionStorage = {
      get: async () => ({ found: false }),
      set: async () => ({ ok: false, error: 'quota' }),
    }
    const service = new AppPermissionService({ storage })
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: true,
    }))
    await service.ensureAccess(callFor('s1', approve), APP, 'operate')
    expect(approve.mock.calls[0][0].remember).toBe(true)
    expect(await service.state()).toMatchObject({ allowedApps: [], persistent: false })
    expect(await service.sessionState('s1')).toHaveLength(1)

    const approveSecond = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    await service.ensureAccess(callFor('s2', approveSecond), APP, 'operate')
    expect(approveSecond).toHaveBeenCalledTimes(1)
    expect(approveSecond.mock.calls[0][0].remember).toBe(false)
  })

  it('drops persistent flags when storage fails while an approval is pending', async () => {
    let stored: unknown
    let failReads = false
    const storage: PermissionStorage = {
      get: async () => {
        if (failReads) throw new Error('io')
        return stored === undefined ? { found: false } : { value: stored }
      },
      set: async (_scope, _key, value) => {
        stored = value
        return { ok: true as const }
      },
    }
    const service = new AppPermissionService({ storage })
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => {
      failReads = true
      return { outcome: 'approved', remember: true }
    })
    await service.ensureAccess(callFor('s1', approve), APP, 'operate')
    expect(approve.mock.calls[0][0].remember).toBe(true)
    expect(await service.state()).toMatchObject({ allowedApps: [], persistent: false })
    expect(await service.sessionState('s1')).toHaveLength(1)
  })

  it('notifies and re-prompts when ensureAccess observes a revoked session grant', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    await service.ensureAccess(callFor('s1', () => ({ outcome: 'approved', remember: false })), APP, 'operate')
    const events: RevokeEvent[] = []
    service.onRevoked((event) => events.push(event))
    const doc = storage.doc()!
    const record = doc.apps[APP.id]
    await storage.set('global', PERMISSIONS_STORAGE_KEY, {
      ...doc,
      apps: { ...doc.apps, [APP.id]: { ...record, sessions: {} } },
    })

    const approve = vi.fn(async (): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    await service.ensureAccess(callFor('s1', approve), APP, 'operate')
    expect(events).toEqual([{ appId: APP.id, sessionId: 's1' }])
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('falls back to in-memory session decisions when the permission store fails', async () => {
    const failingRead: PermissionStorage = {
      get: async () => {
        throw new Error('io')
      },
      set: async () => ({ ok: true }),
    }
    const service = new AppPermissionService({ storage: failingRead })
    const requests: PluginApprovalRequest[] = []
    await service.ensureAccess(
      callFor('s1', (request) => {
        requests.push(request)
        return { outcome: 'approved', remember: false }
      }),
      APP,
      'operate',
    )
    expect(requests[0].remember).toBe(false)

    const failingWrite: PermissionStorage = {
      get: async () => ({ found: false }),
      set: async () => ({ ok: false, error: 'quota' }),
    }
    const second = new AppPermissionService({ storage: failingWrite })
    const secondRequests: PluginApprovalRequest[] = []
    const call = callFor('s1', (request) => {
      secondRequests.push(request)
      return { outcome: 'approved', remember: false }
    })
    await second.ensureAccess(call, APP, 'operate')
    await second.ensureAccess(call, APP, 'operate')
    expect(secondRequests).toHaveLength(1)
    expect((await second.state()).persistent).toBe(false)
  })

  it('rejects an expired session lease on the fast path, clears active work, and prompts again', async () => {
    let now = 1_000
    const service = new AppPermissionService({ storage: memoryStorage(), now: () => now })
    const approve = vi.fn(async (): Promise<PluginApprovalResult> => ({ outcome: 'approved', remember: false }))
    const call = callFor('s1', approve)
    const lease = await service.ensureAccess(call, APP, 'operate')
    expect(approve).toHaveBeenCalledTimes(1)

    now += 31 * 24 * 60 * 60 * 1000
    const events: RevokeEvent[] = []
    service.onRevoked((event) => events.push(event))
    const dispatch = vi.fn(async () => 'ok')
    await expect(service.runLease(lease, new AbortController().signal, dispatch)).rejects.toMatchObject({
      code: 'APP_ACCESS_REVOKED',
    })
    expect(dispatch).not.toHaveBeenCalled()
    expect(events).toEqual([{ appId: APP.id, sessionId: 's1' }])
    expect(await service.sessionState('s1')).toEqual([])

    await service.ensureAccess(call, APP, 'operate')
    expect(approve).toHaveBeenCalledTimes(2)
    expect(await service.sessionState('s1')).toHaveLength(1)
  })

  it('cleans up active work when another instance persistent-denies the application', async () => {
    const storage = memoryStorage()
    const first = new AppPermissionService({ storage })
    const second = new AppPermissionService({ storage })
    const lease = await first.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: false })),
      APP,
      'operate',
    )
    const events: RevokeEvent[] = []
    first.onRevoked((event) => events.push(event))
    const started = deferred<void>()
    const active = first.runLease(lease, new AbortController().signal, (signal) => {
      started.resolve()
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    await started.promise

    await second.ensureAccess(
      callFor('s2', () => ({ outcome: 'denied', remember: true })),
      APP,
      'operate',
    ).catch(() => undefined)

    await expect(first.ensureAccess(callFor('s3', vi.fn()), APP, 'operate')).rejects.toMatchObject({
      code: 'APP_ACCESS_DENIED',
    })
    await expect(active).rejects.toMatchObject({ code: 'APP_ACCESS_DENIED' })
    expect(events).toEqual([{ appId: APP.id }])
  })

  it('cleans up peer work when the check path observes a cross-host revocation', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    await service.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: false })),
      APP,
      'operate',
    )
    const leases = await Promise.all([
      service.ensureAccess(callFor('s1', vi.fn()), APP, 'operate'),
      service.ensureAccess(callFor('s1', vi.fn()), APP, 'operate'),
    ])
    const events: RevokeEvent[] = []
    service.onRevoked((event) => events.push(event))
    const started = deferred<void>()
    const active = service.runLease(leases[0], new AbortController().signal, (signal) => {
      started.resolve()
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    await started.promise

    const doc = storage.doc()!
    const record = doc.apps[APP.id]
    await storage.set('global', PERMISSIONS_STORAGE_KEY, {
      ...doc,
      apps: {
        ...doc.apps,
        [APP.id]: { ...record, revoked: record.revoked + 1, sessions: {} },
      },
    })

    await expect(
      service.runLease(leases[1], new AbortController().signal, async () => 'never'),
    ).rejects.toMatchObject({ code: 'APP_ACCESS_REVOKED' })
    await expect(active).rejects.toMatchObject({ code: 'APP_ACCESS_REVOKED' })
    expect(events).toEqual([{ appId: APP.id, sessionId: 's1' }])
  })

  it('does not let a stale in-flight read overwrite memory after a successful write', async () => {
    let stored: unknown
    let deferSet = false
    let deferGet = false
    let failGets = false
    let markSetStarted!: () => void
    const setStarted = new Promise<void>((resolve) => {
      markSetStarted = resolve
    })
    let markGetStarted!: () => void
    const getStarted = new Promise<void>((resolve) => {
      markGetStarted = resolve
    })
    let finishSet!: () => void
    let finishGet!: () => void
    const storage: PermissionStorage = {
      get: async () => {
        if (failGets) throw new Error('io')
        if (deferGet) {
          deferGet = false
          const snapshot = stored
          markGetStarted()
          await new Promise<void>((resolve) => {
            finishGet = resolve
          })
          return snapshot === undefined ? { found: false as const } : { value: snapshot }
        }
        return stored === undefined ? { found: false as const } : { value: stored }
      },
      set: async (_scope, _key, value) => {
        if (deferSet) {
          deferSet = false
          markSetStarted()
          await new Promise<void>((resolve) => {
            finishSet = () => {
              stored = value
              resolve()
            }
          })
          return { ok: true as const }
        }
        stored = value
        return { ok: true as const }
      },
    }
    const service = new AppPermissionService({ storage })
    const lease = await service.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: true })),
      APP,
      'operate',
    )

    deferSet = true
    const pending = service.ensureAccess(callFor('s2', vi.fn()), APP, 'operate')
    await setStarted
    deferGet = true
    const check = service.runLease(lease, new AbortController().signal, async () => 'ok')
    await getStarted
    finishSet()
    await pending
    failGets = true
    finishGet()
    await expect(check).resolves.toBe('ok')

    expect(await service.sessionState('s2')).toMatchObject([{ id: APP.id, name: 'Editor' }])
  })

  it('does not let a stale in-flight read overwrite a newer document when a write fails', async () => {
    let stored: unknown
    let deferNextSet = false
    let markSetStarted!: () => void
    const setStarted = new Promise<void>((resolve) => {
      markSetStarted = resolve
    })
    let failSet!: (result: { ok: false; error: string }) => void
    const storage: PermissionStorage = {
      get: async () => (stored === undefined ? { found: false as const } : { value: stored }),
      set: async (_scope, _key, value) => {
        if (deferNextSet) {
          deferNextSet = false
          markSetStarted()
          return await new Promise((resolve) => {
            failSet = resolve
          })
        }
        stored = value
        return { ok: true as const }
      },
    }
    const service = new AppPermissionService({ storage })
    const lease = await service.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: true })),
      APP,
      'operate',
    )

    deferNextSet = true
    const pending = service.ensureAccess(callFor('s2', vi.fn()), APP, 'operate')
    await setStarted

    await expect(service.runLease(lease, new AbortController().signal, async () => 'ok')).resolves.toBe('ok')
    failSet({ ok: false, error: 'quota' })
    await pending

    expect(await service.sessionState('s2')).toMatchObject([{ id: APP.id, name: 'Editor' }])
    expect((await service.state()).persistent).toBe(false)
  })

  it('serializes concurrent requests for the same session and application into one prompt', async () => {
    const service = new AppPermissionService({ storage: memoryStorage() })
    let resolveGate!: (value: PluginApprovalResult) => void
    const gate = new Promise<PluginApprovalResult>((resolve) => {
      resolveGate = resolve
    })
    const approve = vi.fn(() => gate)
    const call = callFor('s1', approve)

    const firstPromise = service.ensureAccess(call, APP, 'operate')
    const secondPromise = service.ensureAccess(call, APP, 'operate')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(approve).toHaveBeenCalledTimes(1)

    resolveGate({ outcome: 'approved', remember: false })
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first.appId).toBe(APP.id)
    expect(second.appId).toBe(APP.id)
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent path and AUMID aliases of the same component into one prompt', async () => {
    const storage = memoryStorage()
    const pathApp = executableAppIdentity('C:\\Apps\\Editor.exe', 'Editor.exe')
    const aumidApp = aumidAppIdentity('Contoso.Editor_abc!App', {
      nameHint: 'Editor.exe',
      executablePath: 'C:\\Apps\\Editor.exe',
    })
    await storage.set('global', PERMISSIONS_STORAGE_KEY, {
      version: 1,
      apps: {
        [pathApp.id]: {
          id: pathApp.id,
          name: 'Editor',
          executablePath: 'C:\\Apps\\Editor.exe',
          revoked: 0,
          always: false,
          alwaysDeny: false,
          sessions: {},
        },
      },
      audit: [],
    })
    const service = new AppPermissionService({ storage, now: () => 1000 })
    let resolveGate!: (value: PluginApprovalResult) => void
    const gate = new Promise<PluginApprovalResult>((resolve) => {
      resolveGate = resolve
    })
    const approve = vi.fn(() => gate)

    const firstPromise = service.ensureAccess(callFor('s1', approve), pathApp, 'operate')
    const secondPromise = service.ensureAccess(callFor('s1', approve), aumidApp, 'operate')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(approve).toHaveBeenCalledTimes(1)

    resolveGate({ outcome: 'approved', remember: false })
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first.appId).toBe(pathApp.id)
    expect(second.appId).toBe(pathApp.id)
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('reuses an existing path grant for an AUMID observation and merges attributes', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    const pathApp = executableAppIdentity('C:\\Apps\\Editor.exe', 'Editor.exe')
    const aumidApp = aumidAppIdentity('Contoso.Editor_abc!App', {
      nameHint: 'Editor.exe',
      executablePath: 'C:\\Apps\\Editor.exe',
    })
    const approve = vi.fn(async (_request: PluginApprovalRequest): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const first = await service.ensureAccess(callFor('s1', approve), pathApp, 'operate')
    expect(approve).toHaveBeenCalledTimes(1)
    const second = await service.ensureAccess(callFor('s1', approve), aumidApp, 'operate')
    expect(approve).toHaveBeenCalledTimes(1)
    expect(first.appId).toBe(pathApp.id)
    expect(second.appId).toBe(pathApp.id)
    expect(second.app.id).toBe(pathApp.id)
    expect(storage.doc()!.apps[pathApp.id].attributes).toMatchObject({
      'windows.executablePath': ['c:\\apps\\editor.exe'],
      'windows.aumid': ['contoso.editor_abc!app'],
    })
    expect(await service.sessionState('s1')).toMatchObject([{ id: pathApp.id, name: 'Editor' }])
  })

  it('does not let packaged apps sharing a frame host inherit consent', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    const path = 'C:\\Windows\\System32\\ApplicationFrameHost.exe'
    const calc = appIdentityFromProcess({
      processName: 'ApplicationFrameHost.exe',
      executablePath: path,
      aumid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',
    })!
    const notepad = appIdentityFromProcess({
      processName: 'ApplicationFrameHost.exe',
      executablePath: path,
      aumid: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App',
    })!
    await service.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: true })),
      calc,
      'operate',
    )
    const approveSecond = vi.fn(async (): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const lease = await service.ensureAccess(callFor('s2', approveSecond), notepad, 'operate')
    expect(approveSecond).toHaveBeenCalledTimes(1)
    expect(lease.appId).toBe(notepad.id)
    expect(lease.appId).not.toBe(calc.id)
    expect(Object.keys(storage.doc()!.apps)).toEqual(expect.arrayContaining([calc.id, notepad.id]))
  })

  it('denies a whole identity component and clears its allows on always-deny', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage })
    const pathApp = executableAppIdentity('C:\\Apps\\Editor.exe', 'Editor.exe')
    const aumidApp = aumidAppIdentity('Contoso.Editor_abc!App', {
      nameHint: 'Editor.exe',
      executablePath: 'C:\\Apps\\Editor.exe',
    })
    await service.ensureAccess(
      callFor('s1', () => ({ outcome: 'approved', remember: false })),
      pathApp,
      'operate',
    )
    await expect(
      service.ensureAccess(
        callFor('s2', () => ({ outcome: 'denied', remember: true })),
        aumidApp,
        'operate',
      ),
    ).rejects.toMatchObject({ code: 'APP_ACCESS_DENIED' })
    const record = storage.doc()!.apps[pathApp.id]
    expect(record).toMatchObject({ always: false, alwaysDeny: true, sessions: {} })

    const approve = vi.fn(async (): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    await expect(service.ensureAccess(callFor('s3', approve), pathApp, 'operate'))
      .rejects.toMatchObject({ code: 'APP_ACCESS_DENIED' })
    await expect(service.ensureAccess(callFor('s3', approve), aumidApp, 'operate'))
      .rejects.toMatchObject({ code: 'APP_ACCESS_DENIED' })
    expect(approve).not.toHaveBeenCalled()
    expect((await service.state()).blockedApps).toHaveLength(1)

    expect(await service.clearDenial(pathApp.id)).toBe(true)
    await service.ensureAccess(callFor('s4', approve), pathApp, 'operate')
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent path and AUMID aliases before any record exists', async () => {
    const storage = memoryStorage()
    const pathApp = executableAppIdentity('C:\\Apps\\Editor.exe', 'Editor.exe')
    const aumidApp = aumidAppIdentity('Contoso.Editor_abc!App', {
      nameHint: 'Editor.exe',
      executablePath: 'C:\\Apps\\Editor.exe',
    })
    const service = new AppPermissionService({ storage, now: () => 1000 })
    let resolveGate!: (value: PluginApprovalResult) => void
    const gate = new Promise<PluginApprovalResult>((resolve) => {
      resolveGate = resolve
    })
    const approve = vi.fn(() => gate)

    const firstPromise = service.ensureAccess(callFor('s1', approve), pathApp, 'operate')
    const secondPromise = service.ensureAccess(callFor('s1', approve), aumidApp, 'operate')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(approve).toHaveBeenCalledTimes(1)

    resolveGate({ outcome: 'approved', remember: false })
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first.appId).toBe(pathApp.id)
    expect(second.appId).toBe(pathApp.id)
    expect(approve).toHaveBeenCalledTimes(1)
    expect(storage.doc()!.apps[pathApp.id].attributes).toMatchObject({
      'windows.executablePath': ['c:\\apps\\editor.exe'],
      'windows.aumid': ['contoso.editor_abc!app'],
    })
  })

  it('collapses component records in state views and keeps legacy v1 records working', async () => {
    const storage = memoryStorage()
    const otherId = 'b'.repeat(64)
    await storage.set('global', PERMISSIONS_STORAGE_KEY, {
      version: 1,
      apps: {
        [APP.id]: {
          id: APP.id,
          name: 'Editor',
          executablePath: 'C:\\Apps\\Editor.exe',
          revoked: 0,
          always: true,
          alwaysDeny: false,
          sessions: { s1: { revision: 1, decidedAt: 1000 } },
        },
        [otherId]: {
          id: otherId,
          name: 'Editor packaged',
          executablePath: 'C:\\Apps\\Editor.exe',
          attributes: {
            'windows.aumid': ['Contoso.Editor_abc!App'],
            'windows.executablePath': ['c:\\apps\\editor.exe'],
          },
          revoked: 0,
          always: true,
          alwaysDeny: false,
          sessions: { s1: { revision: 1, decidedAt: 1000 } },
        },
      },
      audit: [],
    })
    const service = new AppPermissionService({ storage, now: () => 1000 })
    expect((await service.state()).allowedApps).toHaveLength(1)
    expect(await service.sessionState('s1')).toHaveLength(1)
    expect(await service.revokeAlways(APP.id)).toBe(true)
    expect(storage.doc()!.apps[APP.id].always).toBe(false)
    expect(storage.doc()!.apps[otherId].always).toBe(false)
    expect((await service.state()).allowedApps).toEqual([])

    const pathApp = executableAppIdentity('C:\\Apps\\Editor.exe', 'Editor.exe')
    const approve = vi.fn(async (): Promise<PluginApprovalResult> => ({
      outcome: 'approved',
      remember: false,
    }))
    const lease = await service.ensureAccess(callFor('s1', approve), pathApp, 'operate')
    expect(approve).not.toHaveBeenCalled()
    expect(lease.appId).toBe(APP.id)
  })

  it('stores the screen-capture grant under its synthetic identity and revokes it like an app', async () => {
    const storage = memoryStorage()
    const service = new AppPermissionService({ storage, now: () => 1000 })
    const requests: PluginApprovalRequest[] = []
    const call = callFor('s1', (request) => {
      requests.push(request)
      return { outcome: 'approved', remember: true }
    })

    const lease = await service.ensureAccess(call, SCREEN_CAPTURE_IDENTITY, 'screen')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      title: { en: 'Allow computer use to view the screen?', zh: '允许电脑操作查看屏幕内容吗？' },
      detail: {
        en: 'Access covers everything visible on all monitors, not just one application.',
        zh: '本次授权覆盖所有显示器上的全部可见内容，不只是单个应用。',
      },
      subject: { name: 'Screen capture (all monitors)' },
      remember: true,
    })
    expect(requests[0].subject?.detail).toBeUndefined()
    expect(lease).toMatchObject({ appId: 'screen-capture', appName: 'Screen capture (all monitors)' })

    const doc = storage.doc()!
    expect(Object.keys(doc.apps)).toEqual(['screen-capture'])
    expect(doc.apps['screen-capture']).toMatchObject({
      id: 'screen-capture',
      name: 'Screen capture (all monitors)',
      always: true,
      alwaysDeny: false,
      sessions: { s1: { revision: 1, decidedAt: 1000 } },
    })
    expect(doc.apps['screen-capture'].executablePath).toBeUndefined()
    expect(doc.audit.at(-1)).toMatchObject({
      action: 'allow-always',
      appId: 'screen-capture',
      appName: 'Screen capture (all monitors)',
      sessionId: 's1',
    })
    expect((await service.state()).allowedApps).toEqual([
      { id: 'screen-capture', name: 'Screen capture (all monitors)' },
    ])
    expect(await service.sessionState('s1')).toEqual([
      { id: 'screen-capture', name: 'Screen capture (all monitors)', always: true, alwaysDeny: false },
    ])

    // Revoking the always grant leaves the active session grant alone.
    expect(await service.revokeAlways('screen-capture')).toBe(true)
    expect((await service.state()).allowedApps).toEqual([])
    expect(await service.sessionState('s1')).toHaveLength(1)

    // Revoking the session grant makes the next screen request prompt again.
    expect(await service.revokeSession('s1', 'screen-capture')).toBe(true)
    const again = callFor('s1', () => ({ outcome: 'denied', remember: false }))
    await expect(service.ensureAccess(again, SCREEN_CAPTURE_IDENTITY, 'screen')).rejects.toMatchObject({
      code: 'APP_ACCESS_DENIED',
    })

    // The synthetic identity never matches a real application record.
    const other = await service.ensureAccess(callFor('s2', () => ({ outcome: 'approved', remember: false })), APP, 'operate')
    expect(other.appId).toBe(APP.id)
    expect(Object.keys(storage.doc()!.apps).sort()).toEqual([APP.id, 'screen-capture'].sort())
  })
})