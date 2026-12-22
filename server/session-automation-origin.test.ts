import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from './session-manager.js'
import { SessionStore } from './persistence.js'
import { ProviderRegistry } from './providers/registry.js'
import { FakeTestProvider, mockHandles } from './__test-utils__/fake-test-provider.js'
import { liveSessionOf } from './__test-utils__/session.js'

const tick = () => new Promise((r) => setImmediate(r))
const origin = { kind: 'automation' as const, automationId: 'aut_1', name: 'Daily', run: 1 }

async function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('automation turn origin on SessionManager', () => {
  let dir: string
  let sm: SessionManager

  beforeEach(async () => {
    mockHandles.length = 0
    dir = await mkdtemp(join(tmpdir(), 'crw-auto-origin-'))
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const registry = new ProviderRegistry()
    registry.register(new FakeTestProvider())
    sm = new SessionManager({ defaultProvider: 'test', store, providers: registry })
  })

  afterEach(async () => {
    await sm.shutdown()
    // Windows can briefly hold transcript/sidecar handles after shutdown.
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  it('marks the turn when an automation prompt is consumed and clears it on result', async () => {
    const info = await sm.create({ cwd: dir, permissionMode: 'default' })
    await tick()
    await sm.send(info.id, 'Run the checks', undefined, undefined, origin)
    await tick()
    const live = liveSessionOf(sm, info.id)
    expect(live.runtime.turn.automationOrigin).toEqual(origin)

    mockHandles[0].emit({ type: 'result', subtype: 'success', result: 'done' })
    await tick()
    expect(live.runtime.turn.automationOrigin).toBeUndefined()

    // The next human turn does not inherit the automation marker.
    await sm.send(info.id, 'human follow-up')
    await tick()
    expect(live.runtime.turn.automationOrigin).toBeUndefined()
  })

  it('reports a queued prompt as pending until it is consumed', async () => {
    const info = await sm.create({ cwd: dir })
    await tick()
    const first = await sm.send(info.id, 'first')
    await tick()
    expect(sm.isPromptPending(info.id, first.uuid!)).toBe(false)

    // The first turn is still active (no result yet), so the second prompt
    // takes the queued-not-published route and stays pending.
    const queued = await sm.send(info.id, 'queued', undefined, undefined, origin)
    expect(sm.isPromptPending(info.id, queued.uuid!)).toBe(true)
    mockHandles[0].emit({ type: 'result', subtype: 'success', result: 'ok' })
    await waitUntil(() => !sm.isPromptPending(info.id, queued.uuid!))
    expect(sm.isPromptPending(info.id, queued.uuid!)).toBe(false)
  })
})
