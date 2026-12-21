import { describe, expect, it, vi } from 'vitest'
import { SUPPORTED_DIALOG_KINDS } from '../shared/user-dialog.js'
import type { Options } from '../shared/sdk-shapes/index.js'
import { makeTestHandle, makeTestSession } from './__test-utils__/session.js'
import {
  applyStoredSessionInteractions,
  bindSessionHandle,
  createPendingSessionServices,
  wireSpawnSessionInteractions,
  type SessionServiceWiringDeps,
} from './session-services.js'
import type { Session } from './session-types.js'
import type { PermissionBroker } from './permission-broker.js'
import type { ElicitationBroker } from './elicitation-broker.js'
import type { DialogBroker } from './user-dialog-broker.js'

function makeDeps() {
  const builtCanUseTool = vi.fn(async () => ({ behavior: 'allow' as const, updatedInput: {} }))
  const builtOnElicitation = vi.fn(async () => ({ action: 'accept' as const, content: {} }))
  const builtOnUserDialog = vi.fn(async () => ({ behavior: 'cancelled' as const }))
  const buildCanUseTool = vi.fn(() => builtCanUseTool)
  const buildOnElicitation = vi.fn(() => builtOnElicitation)
  const buildOnUserDialog = vi.fn(() => builtOnUserDialog)
  const wrapCanUseTool = vi.fn((_session: unknown, canUseTool: unknown) => canUseTool)
  const deps = {
    permBroker: { buildCanUseTool: buildCanUseTool as unknown as PermissionBroker['buildCanUseTool'] },
    elicitBroker: { buildOnElicitation: buildOnElicitation as unknown as ElicitationBroker['buildOnElicitation'] },
    dialogBroker: { buildOnUserDialog: buildOnUserDialog as unknown as DialogBroker['buildOnUserDialog'] },
    wrapCanUseTool: wrapCanUseTool as unknown as SessionServiceWiringDeps['wrapCanUseTool'],
    onPermissionRequest: vi.fn(),
    onPermissionPendingChanged: vi.fn(),
    onElicitationPendingChanged: vi.fn(),
    onDialogPendingChanged: vi.fn(),
  } satisfies SessionServiceWiringDeps
  return {
    deps,
    builtCanUseTool,
    builtOnElicitation,
    builtOnUserDialog,
    buildCanUseTool,
    buildOnElicitation,
    buildOnUserDialog,
    wrapCanUseTool,
  }
}

describe('wireSpawnSessionInteractions', () => {
  it('builds and wires all three callbacks when spawn opts omit them', () => {
    const session = makeTestSession({ services: createPendingSessionServices() })
    const opts: Options = {}
    const {
      deps,
      builtCanUseTool,
      builtOnElicitation,
      builtOnUserDialog,
      buildCanUseTool,
      buildOnElicitation,
      buildOnUserDialog,
      wrapCanUseTool,
    } = makeDeps()

    wireSpawnSessionInteractions(session, opts, deps)

    expect(buildCanUseTool).toHaveBeenCalledWith(
      session,
      deps.onPermissionRequest,
      deps.onPermissionPendingChanged,
    )
    expect(wrapCanUseTool).toHaveBeenCalledWith(session, builtCanUseTool)
    expect(buildOnElicitation).toHaveBeenCalledWith(
      session,
      undefined,
      deps.onElicitationPendingChanged,
    )
    expect(buildOnUserDialog).toHaveBeenCalledWith(
      session,
      undefined,
      deps.onDialogPendingChanged,
    )
    expect(session.services.canUseTool).toBe(builtCanUseTool)
    expect(session.services.onElicitation).toBe(builtOnElicitation)
    expect(session.services.onUserDialog).toBe(builtOnUserDialog)
    expect(opts.canUseTool).toBe(builtCanUseTool)
    expect(opts.onElicitation).toBe(builtOnElicitation)
    expect(opts.onUserDialog).toBe(builtOnUserDialog)
    expect(opts.supportedDialogKinds).toEqual([...SUPPORTED_DIALOG_KINDS])
  })

  it('keeps caller-supplied callbacks and does not build broker callbacks', () => {
    const session = makeTestSession({ services: createPendingSessionServices() })
    const canUseTool = vi.fn(async () => ({ behavior: 'allow' as const, updatedInput: {} }))
    const onElicitation = vi.fn(async () => ({ action: 'cancel' as const }))
    const onUserDialog = vi.fn(async () => ({ behavior: 'cancelled' as const }))
    const opts: Options = {
      canUseTool: canUseTool as unknown as Options['canUseTool'],
      onElicitation: onElicitation as unknown as Options['onElicitation'],
      onUserDialog: onUserDialog as unknown as Options['onUserDialog'],
    }
    const { deps, buildCanUseTool, buildOnElicitation, buildOnUserDialog, wrapCanUseTool } = makeDeps()

    wireSpawnSessionInteractions(session, opts, deps)

    expect(buildCanUseTool).not.toHaveBeenCalled()
    expect(buildOnElicitation).not.toHaveBeenCalled()
    expect(buildOnUserDialog).not.toHaveBeenCalled()
    expect(wrapCanUseTool).not.toHaveBeenCalled()
    expect(session.services.canUseTool).toBe(canUseTool)
    expect(session.services.onElicitation).toBe(onElicitation)
    expect(session.services.onUserDialog).toBe(onUserDialog)
    expect(opts.canUseTool).toBe(canUseTool)
    expect(opts.onElicitation).toBe(onElicitation)
    expect(opts.onUserDialog).toBe(onUserDialog)
    expect(opts.supportedDialogKinds).toBeUndefined()
  })
})

describe('applyStoredSessionInteractions', () => {
  it('mirrors stored callbacks and adds dialog kinds when onUserDialog is present', () => {
    const canUseTool = vi.fn(async () => ({ behavior: 'allow' as const, updatedInput: {} }))
    const onElicitation = vi.fn(async () => ({ action: 'cancel' as const }))
    const onUserDialog = vi.fn(async () => ({ behavior: 'cancelled' as const }))
    const session = makeTestSession({
      services: {
        canUseTool: canUseTool as unknown as Session['services']['canUseTool'],
        onElicitation: onElicitation as unknown as Session['services']['onElicitation'],
        onUserDialog: onUserDialog as unknown as Session['services']['onUserDialog'],
      },
    })
    const target: Record<string, unknown> = {}

    applyStoredSessionInteractions(session, target)

    expect(target).toEqual({
      canUseTool,
      onElicitation,
      onUserDialog,
      supportedDialogKinds: [...SUPPORTED_DIALOG_KINDS],
    })
  })

  it('leaves the target untouched when no callbacks are stored', () => {
    const session = makeTestSession()
    const target: Record<string, unknown> = {}

    applyStoredSessionInteractions(session, target)

    expect(target).toEqual({})
  })
})

describe('bindSessionHandle', () => {
  it('replaces the spawn placeholder with the real provider handle', () => {
    const session = makeTestSession({ services: createPendingSessionServices() })
    const replacement = makeTestHandle({ provider: 'replacement' })

    bindSessionHandle(session, replacement)

    expect(session.services.handle).toBe(replacement)
  })
})
