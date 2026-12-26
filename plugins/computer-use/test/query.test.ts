import { describe, expect, it } from 'vitest'
import {
  ELEMENT_FIELDS,
  WINDOW_FIELDS,
  QueryError,
  applySelector,
  normalizeProjection,
  normalizeSelector,
  projectElement,
} from '../src/query.js'

describe('selector query engine', () => {
  const windows = [
    { windowId: 'w1', title: 'Editor', processName: 'Editor.exe', foreground: true, bounds: { x: 0, y: 0, width: 800, height: 600 } },
    { windowId: 'w2', title: 'Terminal', processName: 'WindowsTerminal.exe', foreground: false, bounds: { x: 10, y: 20, width: 1200, height: 800 } },
    { windowId: 'w3', title: 'Editor - logs', processName: 'Editor.exe', foreground: false, bounds: { x: 5, y: 5, width: 400, height: 300 } },
  ]

  it('validates and applies where/orderBy/limit/offset selectors', () => {
    const selector = normalizeSelector(
      {
        where: [
          { field: 'processName', op: 'eq', value: 'Editor.exe' },
          { field: 'title', op: 'contains', value: 'logs' },
        ],
        orderBy: { field: 'bounds.width', desc: true },
        limit: 1,
      },
      WINDOW_FIELDS,
    )
    expect(applySelector(windows, selector).map((window) => window.windowId)).toEqual(['w3'])
    const all = applySelector(windows, normalizeSelector({ where: [{ field: 'processName', op: 'in', value: ['Editor.exe'] }], orderBy: { field: 'bounds.width' }, offset: 1 }, WINDOW_FIELDS))
    expect(all.map((window) => window.windowId)).toEqual(['w1'])
    const regex = applySelector(windows, normalizeSelector({ where: [{ field: 'title', op: 'matches', value: '^edit' }] }, WINDOW_FIELDS))
    expect(regex.map((window) => window.windowId)).toEqual(['w1', 'w3'])
    const neq = applySelector(windows, normalizeSelector({ where: [{ field: 'foreground', op: 'ne', value: true }] }, WINDOW_FIELDS))
    expect(neq.map((window) => window.windowId)).toEqual(['w2', 'w3'])
  })

  it('rejects unknown fields, operators, and invalid values', () => {
    expect(() => normalizeSelector({ where: [{ field: 'bogus', op: 'eq', value: 1 }] }, WINDOW_FIELDS)).toThrow(QueryError)
    expect(() => normalizeSelector({ where: [{ field: 'title', op: 'eval', value: '1' }] }, WINDOW_FIELDS)).toThrow(QueryError)
    expect(() => normalizeSelector({ where: [{ field: 'title', op: 'matches', value: '(' }] }, WINDOW_FIELDS)).toThrow(/regular expression/)
    expect(() => normalizeSelector({ where: [{ field: 'title', op: 'in', value: 'x' }] }, WINDOW_FIELDS)).toThrow(QueryError)
    expect(() => normalizeSelector({ where: [{ field: 'title', op: 'eq', value: 'x' }], limit: -1 }, WINDOW_FIELDS)).toThrow(QueryError)
    expect(() => normalizeSelector({ where: [{ field: 'title', op: 'eq', value: 'x' }], extra: true }, WINDOW_FIELDS)).toThrow(/unknown selector key/)
  })

  it('normalizes element projections and projects serialized maps', () => {
    expect(() => normalizeProjection({ fields: ['bogus'] })).toThrow(/unknown element field/)
    expect(() => normalizeProjection({ detail: 'tiny' })).toThrow(QueryError)
    const element = { elementId: 'e1', parentId: 'e0', role: 'Button', name: 'OK', enabled: true, patterns: ['Invoke'] }
    expect(projectElement(element, normalizeProjection({ fields: ['role', 'name'] }))).toEqual({ elementId: 'e1', role: 'Button', name: 'OK' })
    expect(projectElement(element, normalizeProjection({ detail: 'minimal' }))).toEqual({
      elementId: 'e1',
      parentId: 'e0',
      role: 'Button',
      name: 'OK',
    })
    expect(normalizeSelector({ where: [{ field: 'name', op: 'contains', value: 'O' }] }, ELEMENT_FIELDS).where).toHaveLength(1)
  })

  it('accepts additive modal, root owner and monitor window fields', () => {
    const windows = [
      {
        windowId: 'w1',
        title: 'Main',
        ownerWindowId: null,
        rootOwnerWindowId: null,
        modal: false,
        dpi: 96,
        monitor: { id: 'm1', deviceName: '\\\\.\\DISPLAY1', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, dpi: 96, scale: 1, primary: true },
      },
      {
        windowId: 'w2',
        title: 'Dialog',
        ownerWindowId: 'w1',
        rootOwnerWindowId: 'w1',
        modal: true,
        dpi: 144,
        monitor: { id: 'm2', deviceName: '\\\\.\\DISPLAY2', bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, dpi: 144, scale: 1.5, primary: false },
      },
    ]
    const modals = applySelector(
      windows,
      normalizeSelector({ where: [{ field: 'modal', op: 'eq', value: true }] }, WINDOW_FIELDS),
    )
    expect(modals.map((window) => window.windowId)).toEqual(['w2'])
    const nonModal = applySelector(
      windows,
      normalizeSelector({ where: [{ field: 'modal', op: 'ne', value: true }] }, WINDOW_FIELDS),
    )
    expect(nonModal.map((window) => window.windowId)).toEqual(['w1'])
    const scaled = applySelector(
      windows,
      normalizeSelector({ where: [{ field: 'monitor.scale', op: 'eq', value: 1.5 }] }, WINDOW_FIELDS),
    )
    expect(scaled.map((window) => window.windowId)).toEqual(['w2'])
    const primary = applySelector(
      windows,
      normalizeSelector({ where: [{ field: 'monitor.primary', op: 'eq', value: true }] }, WINDOW_FIELDS),
    )
    expect(primary.map((window) => window.windowId)).toEqual(['w1'])
    const byRoot = applySelector(
      windows,
      normalizeSelector({ where: [{ field: 'rootOwnerWindowId', op: 'eq', value: 'w1' }] }, WINDOW_FIELDS),
    )
    expect(byRoot.map((window) => window.windowId)).toEqual(['w2'])
    const ordered = applySelector(
      windows,
      normalizeSelector({ orderBy: { field: 'monitor.dpi', desc: true } }, WINDOW_FIELDS),
    )
    expect(ordered.map((window) => window.windowId)).toEqual(['w2', 'w1'])
    for (const field of [
      'rootOwnerWindowId',
      'modal',
      'dpi',
      'monitor.id',
      'monitor.deviceName',
      'monitor.bounds.x',
      'monitor.bounds.y',
      'monitor.bounds.width',
      'monitor.bounds.height',
      'monitor.dpi',
      'monitor.scale',
      'monitor.primary',
    ]) {
      expect(WINDOW_FIELDS.has(field), field).toBe(true)
      expect(() => normalizeSelector({ where: [{ field, op: 'eq', value: 'x' }] }, WINDOW_FIELDS)).not.toThrow()
    }
    expect(() => normalizeSelector({ where: [{ field: 'monitor.bogus', op: 'eq', value: 1 }] }, WINDOW_FIELDS)).toThrow(QueryError)
  })

  it('filters elements with array values and projections round-trip', () => {
    const element = { elementId: 'e2', role: 'Button', name: 'Save', patterns: ['Invoke', 'Toggle'], enabled: true }
    expect(applySelector([element], normalizeSelector({ where: [{ field: 'patterns', op: 'contains', value: 'Invoke' }, { field: 'enabled', op: 'eq', value: true }] }, ELEMENT_FIELDS))).toEqual([element])
    expect(applySelector([element], normalizeSelector({ where: [{ field: 'patterns', op: 'in', value: ['Toggle'] }] }, ELEMENT_FIELDS))).toEqual([element])
  })
})
