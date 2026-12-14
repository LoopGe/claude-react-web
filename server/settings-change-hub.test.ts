import { describe, expect, it, vi } from 'vitest'
import { SettingsChangeHub } from './settings-change-hub.js'

describe('SettingsChangeHub', () => {
  it('notifies live subscribers and stops after unsubscribe', () => {
    const hub = new SettingsChangeHub()
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = hub.subscribe(first)
    const offSecond = hub.subscribe(second)

    hub.publish('mcp')
    expect(first).toHaveBeenCalledWith('mcp')
    expect(second).toHaveBeenCalledWith('mcp')

    offFirst()
    hub.publish('config')
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenLastCalledWith('config')

    offSecond()
    hub.publish('snippets')
    expect(second).toHaveBeenCalledTimes(2)
  })

  it('isolates a throwing listener from the rest', () => {
    const hub = new SettingsChangeHub()
    const healthy = vi.fn()
    hub.subscribe(() => { throw new Error('teardown race') })
    hub.subscribe(healthy)
    expect(() => hub.publish('uploads')).not.toThrow()
    expect(healthy).toHaveBeenCalledWith('uploads')
  })
})