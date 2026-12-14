import { describe, expect, it, vi } from 'vitest'
import { AppPluginEventBus } from './app-plugins/event-bus.js'
import { forwardAppPluginSettings } from './app-plugin-settings-bridge.js'
import type { AppPluginClientInfo } from '../shared/app-plugins/runtime-state.js'
import type { ResolvedPluginContributions } from '../shared/app-plugins/contributions.js'

const plugin = { id: 'p' } as unknown as AppPluginClientInfo
const contributions = {} as ResolvedPluginContributions

describe('forwardAppPluginSettings', () => {
  it('publishes on snapshot/state/contributions changes but not widget events', async () => {
    const bus = new AppPluginEventBus()
    const publish = vi.fn()
    const unsubscribe = forwardAppPluginSettings(bus, publish)

    // The initial snapshot hydrates the subscription.
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1))

    bus.emitStateChanged(plugin)
    bus.emitContributionsChanged('p', contributions)
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(3))

    bus.emitPluginEvent('p', 'w', { values: [] } as never)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(publish).toHaveBeenCalledTimes(3)

    unsubscribe()
  })

  it('stops after unsubscribe and tolerates a closed bus', async () => {
    const bus = new AppPluginEventBus()
    const publish = vi.fn()
    const unsubscribe = forwardAppPluginSettings(bus, publish)
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1))

    unsubscribe()
    bus.emitStateChanged(plugin)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(publish).toHaveBeenCalledTimes(1)
    expect(() => bus.closeAll()).not.toThrow()
  })
})