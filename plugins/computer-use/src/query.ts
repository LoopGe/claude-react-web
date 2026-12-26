// Client-safe selector/query primitives shared by the plugin service, the
// model-facing tools, and the browser panel. Selectors are plain data: a
// whitelisted field set with a small fixed operator set (no expressions).

export type QueryOp = 'eq' | 'ne' | 'in' | 'contains' | 'startsWith' | 'matches'

export interface QueryCondition {
  field: string
  op: QueryOp
  value: string | number | boolean | string[]
}

export interface Selector {
  where?: QueryCondition[]
  orderBy?: { field: string; desc?: boolean }
  limit?: number
  offset?: number
}

export type ElementDetail = 'minimal' | 'default' | 'full'

export interface ElementProjection {
  selector?: Selector
  fields?: string[]
  detail?: ElementDetail
}

export const WINDOW_FIELDS: ReadonlySet<string> = new Set([
  'windowId',
  'title',
  'className',
  'pid',
  'processName',
  'executablePath',
  'aumid',
  'packageFamilyName',
  'ownerWindowId',
  'rootOwnerWindowId',
  'modal',
  'minimized',
  'maximized',
  'foreground',
  'elevated',
  'integrity',
  'dpi',
  'bounds.x',
  'bounds.y',
  'bounds.width',
  'bounds.height',
  'monitor.id',
  'monitor.deviceName',
  'monitor.bounds.x',
  'monitor.bounds.y',
  'monitor.bounds.width',
  'monitor.bounds.height',
  'monitor.dpi',
  'monitor.scale',
  'monitor.primary',
])

export const ELEMENT_FIELDS: ReadonlySet<string> = new Set([
  'elementId',
  'parentId',
  'role',
  'name',
  'value',
  'automationId',
  'className',
  'enabled',
  'focused',
  'password',
  'offscreen',
  'patterns',
  'bounds.x',
  'bounds.y',
  'bounds.width',
  'bounds.height',
])

const OPS: ReadonlySet<string> = new Set(['eq', 'ne', 'in', 'contains', 'startsWith', 'matches'])
const DETAILS: ReadonlySet<string> = new Set(['minimal', 'default', 'full'])
export const MAX_SELECTOR_LIMIT = 2000

export class QueryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QueryError'
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function normalizeCondition(raw: unknown, fields: ReadonlySet<string>, index: number): QueryCondition {
  if (!isPlainObject(raw)) throw new QueryError(`where[${index}] must be an object`)
  const field = raw.field
  if (typeof field !== 'string' || !fields.has(field)) {
    throw new QueryError(`where[${index}].field must be one of: ${[...fields].join(', ')}`)
  }
  const op = raw.op
  if (typeof op !== 'string' || !OPS.has(op)) {
    throw new QueryError(`where[${index}].op must be one of: ${[...OPS].join(', ')}`)
  }
  const value = raw.value
  if (op === 'in') {
    if (!Array.isArray(value) || value.some((item) => !isScalar(item))) {
      throw new QueryError(`where[${index}].value must be an array of strings, numbers, or booleans for 'in'`)
    }
    return { field, op, value: value.slice(0, 200) as string[] }
  }
  if (op === 'matches') {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
      throw new QueryError(`where[${index}].value must be a non-empty pattern (max 256 chars) for 'matches'`)
    }
    try {
      new RegExp(value, 'i')
    } catch {
      throw new QueryError(`where[${index}].value is not a valid regular expression`)
    }
    return { field, op, value }
  }
  if (!isScalar(value)) throw new QueryError(`where[${index}].value must be a string, number, or boolean`)
  return { field, op: op as QueryOp, value }
}

/** Validate and normalize a selector against a collection's field whitelist. */
export function normalizeSelector(
  raw: unknown,
  fields: ReadonlySet<string>,
  maxLimit: number = MAX_SELECTOR_LIMIT,
): Selector {
  if (!isPlainObject(raw)) throw new QueryError('selector must be an object')
  const allowedKeys = new Set(['where', 'orderBy', 'limit', 'offset'])
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) throw new QueryError(`unknown selector key '${key}'`)
  }
  const selector: Selector = {}
  if (raw.where !== undefined) {
    if (!Array.isArray(raw.where) || raw.where.length > 32) {
      throw new QueryError('where must be an array of at most 32 conditions')
    }
    if (raw.where.length > 0) {
      selector.where = raw.where.map((condition, index) => normalizeCondition(condition, fields, index))
    }
  }
  if (raw.orderBy !== undefined) {
    if (!isPlainObject(raw.orderBy)) throw new QueryError('orderBy must be an object')
    const field = raw.orderBy.field
    if (typeof field !== 'string' || !fields.has(field)) {
      throw new QueryError(`orderBy.field must be one of: ${[...fields].join(', ')}`)
    }
    if (raw.orderBy.desc !== undefined && typeof raw.orderBy.desc !== 'boolean') {
      throw new QueryError('orderBy.desc must be a boolean')
    }
    selector.orderBy = { field, ...(raw.orderBy.desc === true ? { desc: true } : {}) }
  }
  for (const key of ['limit', 'offset'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new QueryError(`${key} must be a non-negative integer`)
    }
    selector[key] = key === 'limit' ? Math.min(value, maxLimit) : Math.min(value, 1_000_000)
  }
  return selector
}

/** Validate optional element projection fields (subset of ELEMENT_FIELDS). */
export function normalizeProjection(raw: {
  fields?: unknown
  detail?: unknown
}): ElementProjection {
  const projection: ElementProjection = {}
  if (raw.fields !== undefined) {
    if (!Array.isArray(raw.fields) || raw.fields.some((field) => typeof field !== 'string')) {
      throw new QueryError('fields must be an array of field names')
    }
    const unique: string[] = []
    for (const field of raw.fields as string[]) {
      if (!ELEMENT_FIELDS.has(field)) {
        throw new QueryError(`fields contains unknown element field '${field}'; allowed: ${[...ELEMENT_FIELDS].join(', ')}`)
      }
      if (!unique.includes(field)) unique.push(field)
    }
    if (unique.length > 0) projection.fields = unique
  }
  if (raw.detail !== undefined) {
    if (typeof raw.detail !== 'string' || !DETAILS.has(raw.detail)) {
      throw new QueryError("detail must be 'minimal', 'default', or 'full'")
    }
    projection.detail = raw.detail as ElementDetail
  }
  return projection
}

export function readField(record: unknown, field: string): unknown {
  let current: unknown = record
  for (const part of field.split('.')) {
    if (!isPlainObject(current) || !(part in current)) return undefined
    current = current[part]
  }
  return current
}

function matchesOne(actual: unknown, condition: QueryCondition): boolean {
  const { op, value } = condition
  const actualList = Array.isArray(actual) ? actual : [actual]
  switch (op) {
    case 'eq':
      return actualList.some((item) => item === value)
    case 'ne':
      return !actualList.some((item) => item === value)
    case 'in': {
      const wanted = value as Array<string | number | boolean>
      return actualList.some((item) => wanted.includes(item as string | number | boolean))
    }
    case 'contains':
      if (Array.isArray(actual)) return actual.includes(value)
      if (typeof actual === 'string' && typeof value === 'string') return actual.includes(value)
      return false
    case 'startsWith':
      return typeof actual === 'string' && typeof value === 'string' && actual.startsWith(value)
    case 'matches':
      return typeof actual === 'string' && typeof value === 'string' && new RegExp(value, 'i').test(actual)
  }
}

export function matchesSelector<T extends Record<string, unknown>>(record: T, selector: Selector | undefined): boolean {
  if (!selector?.where || selector.where.length === 0) return true
  return selector.where.every((condition) => matchesOne(readField(record, condition.field), condition))
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a === undefined || a === null) return 1
  if (b === undefined || b === null) return -1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  const left = String(a)
  const right = String(b)
  return left < right ? -1 : left > right ? 1 : 0
}

/** Apply where/orderBy/offset/limit to a collection without mutating it. */
export function applySelector<T extends Record<string, unknown>>(items: readonly T[], selector: Selector | undefined): T[] {
  let result = selector?.where?.length
    ? items.filter((item) => matchesSelector(item, selector))
    : [...items]
  if (selector?.orderBy) {
    const { field, desc } = selector.orderBy
    result = result
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        const value = compareValues(readField(a.item, field), readField(b.item, field))
        return value !== 0 ? (desc ? -value : value) : a.index - b.index
      })
      .map(({ item }) => item)
  }
  const offset = selector?.offset ?? 0
  const end = selector?.limit !== undefined ? offset + selector.limit : undefined
  if (offset > 0 || end !== undefined) result = result.slice(offset, end)
  return result
}

const MINIMAL_FIELDS = ['elementId', 'parentId', 'role', 'name', 'password'] as const

/** Fields a projection returns for an element detail preset or explicit list. */
export function projectedFields(projection: ElementProjection | undefined): string[] | null {
  if (!projection) return null
  if (projection.fields && projection.fields.length > 0) {
    const expanded = projection.fields.map((field) => (field.startsWith('bounds.') ? 'bounds' : field))
    const unique = [...new Set(expanded)]
    return unique.includes('elementId') ? unique : ['elementId', ...unique]
  }
  if (projection.detail === 'minimal') return [...MINIMAL_FIELDS]
  return null
}

/** Project one element map (already serialized by the helper). */
export function projectElement(
  element: Record<string, unknown>,
  projection: ElementProjection | undefined,
): Record<string, unknown> {
  const fields = projectedFields(projection)
  if (!fields) return element
  const projected: Record<string, unknown> = {}
  for (const field of fields) {
    if (field in element) projected[field] = element[field]
  }
  return projected
}
