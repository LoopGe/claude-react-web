// Typed RPC contract shared by the memory service half (ctx.rpc.register) and
// the audit panel client half (host.rpc). Browser-safe: type-only imports only.

import { defineRpc, rpcEmptyInput, rpcParams, rpcPassthroughOutput, rpcRequiredString } from '@claude-react-web/plugin-api/rpc'
import type { MemoryFileResponse, MemoryStoreSnapshot } from '../../../shared/memory-store.js'

export const MemoryRpc = defineRpc({
  id: 'memory',
  methods: {
    audit: {
      scope: 'session',
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput<MemoryStoreSnapshot>(),
    },
    file: {
      scope: 'session',
      input: rpcParams<{ source: string; name: string }>((o) => ({
        source: rpcRequiredString(o, 'source'),
        name: rpcRequiredString(o, 'name'),
      })),
      output: rpcPassthroughOutput<MemoryFileResponse | null>(),
    },
  },
})
