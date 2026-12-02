import { describe, expect, it } from 'vitest'
import { filterContributions } from './when'
import type { WhenContext } from '../../shared/app-plugins/when.js'

const ctx: WhenContext = {}

describe('filterContributions ordering', () => {
  it('sorts by order, then plugin id, then contribution id', () => {
    const items = [
      { id: 'z', pluginId: 'b', order: 2 },
      { id: 'b', pluginId: 'a', order: 2 },
      { id: 'a', pluginId: 'a', order: 2 },
      { id: 'first', pluginId: 'z', order: 1 },
    ]
    expect(filterContributions(items, ctx).map((i) => i.id)).toEqual(['first', 'a', 'b', 'z'])
  })

  it('keeps declared order when it differs', () => {
    const items = [
      { id: 'second', pluginId: 'a', order: 2 },
      { id: 'third', pluginId: 'a', order: 3 },
      { id: 'first', pluginId: 'a', order: 1 },
    ]
    expect(filterContributions(items, ctx).map((i) => i.id)).toEqual(['first', 'second', 'third'])
  })

  it('drops malformed when clauses instead of showing them', () => {
    const items = [
      { id: 'bad', pluginId: 'a', when: 'session.active ==' },
      { id: 'ok', pluginId: 'a' },
    ]
    expect(filterContributions(items, ctx).map((i) => i.id)).toEqual(['ok'])
  })
})
