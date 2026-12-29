// Typed RPC contract shared by the memory service half (ctx.rpc.register) and
// the audit panel client half (host.rpc). Browser-safe: type-only imports only.

import { defineRpc, rpcSchema } from '../../../packages/plugin-api/src/rpc.js'
import type { MemoryFileResponse, MemoryStoreSnapshot } from '../../../shared/memory-store.js'

type Params = Record<string, unknown>

const params = <T>(read: (value: Params) => T) =>
  rpcSchema<T>((value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('params must be an object')
    }
    return read(value as Params)
  })

const noParams = rpcSchema<void>((value) => {
  if (value === undefined) return undefined
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) {
    return undefined
  }
  throw new Error('params must be empty')
})

function requiredString(o: Params, key: string): string {
  const v = o[key]
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`${key} is required`)
  return v
}

const output = <T>() => rpcSchema<T>((value) => value as T)

export const MemoryRpc = defineRpc({
  id: 'memory',
  methods: {
    audit: {
      scope: 'session',
      input: noParams,
      output: output<MemoryStoreSnapshot>(),
    },
    file: {
      scope: 'session',
      input: params<{ source: string; name: string }>((o) => ({
        source: requiredString(o, 'source'),
        name: requiredString(o, 'name'),
      })),
      output: output<MemoryFileResponse | null>(),
    },
  },
})
