// Canonical usage partials → neutral TokenUsage.
//
// The streaming protocol splits one round's usage across two events:
// message_start carries input/cache counters, message_end carries the output
// count (a gateway may repeat others). Merge is overwrite-style per field: a
// later present field wins, an absent field keeps the earlier reading — never
// a sum, which would double-count the input side.

import type { CanonicalUsagePartial } from './canonical.js'
import type { TokenUsage } from './vocabulary/types.js'

export function mergeCanonicalUsage(base: TokenUsage, partial: CanonicalUsagePartial | undefined): TokenUsage {
  if (!partial) return base
  return {
    ...base,
    ...(typeof partial.input_tokens === 'number' ? { inputTokens: partial.input_tokens } : {}),
    ...(typeof partial.output_tokens === 'number' ? { outputTokens: partial.output_tokens } : {}),
    ...(typeof partial.cache_read_input_tokens === 'number'
      ? { cacheReadTokens: partial.cache_read_input_tokens }
      : {}),
    ...(typeof partial.cache_creation_input_tokens === 'number'
      ? { cacheWriteTokens: partial.cache_creation_input_tokens }
      : {}),
  }
}