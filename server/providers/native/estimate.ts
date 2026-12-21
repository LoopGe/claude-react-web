// Fixed-density heuristic token pricing for the native context composition.
// The text estimator itself lives in `shared/token-estimate.ts` so the
// provider-agnostic compact transcript budget shares the exact same CJK-aware
// density. Image blocks carry a reference-only structural price: the real
// request cost of an image is route-owned, not a fixed density.
//
// Neutral core module: imports only a neutral shared module and sibling
// vocabulary types.

import type { ContentBlock } from './vocabulary/types.js'
import { CHARS_PER_TOKEN, estimateText } from '../../../shared/token-estimate.js'

export { CHARS_PER_TOKEN, estimateText }

/** Per-block structural overhead for JSON framing and type tags. */
export const BLOCK_OVERHEAD = 4
/** Role-field framing overhead added to every priced message. */
export const ROLE_OVERHEAD = 4

/** Price content blocks with per-block structural overhead. Text/reasoning
 *  ride the CJK-aware density; tool-call names are ASCII API identifiers
 *  (chars/4) while their raw-JSON arguments ride the full density; every
 *  other block (image/file refs, tool additions/removals, merge extensions)
 *  keeps a conservative structural JSON price. */
export function estimateBlocks(blocks: readonly ContentBlock[]): number {
  let tokens = 0
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
        tokens += estimateText(block.text) + BLOCK_OVERHEAD
        break
      case 'tool-call':
        tokens += Math.ceil(block.name.length / CHARS_PER_TOKEN)
          + estimateText(block.arguments)
          + BLOCK_OVERHEAD
        break
      case 'image': {
        // Store-backed occurrences have known dimensions: price them at the
        // API's own vision density (one token per 750 px) instead of the
        // reference JSON framing. A legacy inline base64 block has no
        // declared dimensions and keeps the structural price.
        const attachment = 'attachment' in block ? block.attachment : undefined
        tokens += (attachment
          && Number.isFinite(attachment.width) && Number.isFinite(attachment.height)
          ? Math.max(1, Math.ceil((attachment.width * attachment.height) / 750))
          : Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN))
          + BLOCK_OVERHEAD
        break
      }
      default:
        tokens += Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
    }
  }
  return tokens
}

/** Price one model-visible message: content blocks plus role framing. */
export function estimateMessage(message: { role: string; content: readonly ContentBlock[] }): number {
  return estimateBlocks(message.content) + ROLE_OVERHEAD
}

/** Price the tool-schema part of the wire request — the exact shape the
 *  wire adapter sends (`{ name, description, input_schema }`). Descriptions may
 *  be Chinese, so the serialized JSON rides the CJK-aware density. */
export function estimateToolSchema(def: { name: string; description: string; schema: unknown }): number {
  return estimateText(JSON.stringify({
    name: def.name,
    description: def.description,
    input_schema: def.schema,
  })) + BLOCK_OVERHEAD
}