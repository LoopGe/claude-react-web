import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  PLUGIN_RPC_EVENT_MAX_BYTES,
  assertRpcContract,
  defineRpc,
  jsonByteLength,
  rpcSchema,
  validateRpcEventData,
  validateRpcSchema,
  validateRpcSchemaSync,
} from './rpc.js'

describe('defineRpc', () => {
  it('accepts Zod and wrapped-function schemas', () => {
    const contract = defineRpc({
      id: 'quota',
      methods: {
        snapshot: {
          input: z.object({ force: z.boolean().optional() }),
          output: z.object({ percent: z.number() }),
        },
        echo: {
          scope: 'session',
          input: rpcSchema((value) => {
            if (typeof value !== 'string') throw new Error('expected string')
            return value
          }),
          output: rpcSchema((value) => {
            if (typeof value !== 'string') throw new Error('expected string')
            return value
          }),
        },
      },
      events: { changed: { data: z.object({ at: z.number() }) } },
    })
    expect(contract.id).toBe('quota')
  })

  it('rejects malformed contracts', () => {
    expect(() => defineRpc({ id: 'bad id', methods: {} } as never)).toThrow(/contract id/)
    expect(() => defineRpc({ id: 'x', methods: {} } as never)).toThrow(/at least one method/)
    expect(() =>
      defineRpc({ id: 'x', methods: { a: { input: z.string() } } } as never),
    ).toThrow(/needs an output schema/)
    expect(() =>
      defineRpc({ id: 'x', methods: { a: { input: z.string(), output: z.string(), scope: 'nope' } } } as never),
    ).toThrow(/scope/)
    expect(() =>
      defineRpc({
        id: 'x',
        methods: { a: { input: z.string(), output: z.string(), errors: { bad: 1 } } },
      } as never),
    ).toThrow(/error 'bad'/)
    expect(() =>
      defineRpc({ id: 'x', methods: { a: { input: z.string(), output: z.string() } }, events: [] } as never),
    ).toThrow(/events/)
  })

  it('assertRpcContract rejects non-objects', () => {
    expect(() => assertRpcContract(null)).toThrow(/must be an object/)
    expect(() => assertRpcContract('x')).toThrow(/must be an object/)
  })
})

describe('schema validation', () => {
  it('parses Standard Schema and parser forms and surfaces issues with paths', async () => {
    const ok = await validateRpcSchema(z.object({ n: z.number() }), { n: 3 })
    expect(ok).toEqual({ ok: true, value: { n: 3 } })
    const bad = await validateRpcSchema(z.object({ n: z.number() }), { n: '3' })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.issues.join(' ')).toContain('n')

    const parser = {
      parse(value: unknown) {
        return Number(value)
      },
    }
    expect(await validateRpcSchema(parser, '7')).toEqual({ ok: true, value: 7 })
  })

  it('validates synchronously for events and rejects async-only schemas', () => {
    expect(validateRpcSchemaSync(z.string(), 'x')).toEqual({ ok: true, value: 'x' })
    const asyncSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        async validate(value: unknown) {
          return { value }
        },
      },
    }
    const result = validateRpcSchemaSync(asyncSchema, 'x')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues.join(' ')).toContain('async')
  })
})

describe('event payload helpers', () => {
  it('requires a JSON object within the byte cap', () => {
    expect(validateRpcEventData({ a: 1 })).toMatchObject({ ok: true })
    expect(validateRpcEventData(null).ok).toBe(false)
    expect(validateRpcEventData([1]).ok).toBe(false)
    expect(validateRpcEventData({ blob: 'x'.repeat(PLUGIN_RPC_EVENT_MAX_BYTES) }).ok).toBe(false)
    expect(jsonByteLength(undefined)).toBeNull()
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(jsonByteLength(circular)).toBeNull()
  })
})
