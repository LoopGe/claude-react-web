// Derive per-turn delivery cards from successful Present tool calls. The
// transcript is the source: each Present tool_use carries paths + optional
// descriptions; its merged tool_result carries the Host-resolved absolute
// paths. Only successful (non-error) calls with a recorded result count.
import type { ToolResultEntry, TranscriptItem } from '../../session-store/types'
import { extractToolUseId, getBlocks } from '../../session-store/normalize'
import { PRESENT_TOOL_NAME, presentFilesFromInput, type PresentedFile } from '../../../shared/present'
import { toolResultTextRuns } from '../../../shared/tool-result-text'

/** Absolute paths reported by one successful Present result. */
function presentedPaths(content: unknown): string[] {
  const text = toolResultTextRuns(content).join('\n')
  const out: string[] = []
  for (const line of text.split('\n')) {
    const match = /^Presented ([^\r\n]+)$/.exec(line.trim())
    if (match?.[1]) out.push(match[1].trim())
  }
  return out
}

/** Pair one call's input files with the absolute paths its result reports by
 *  position. A malformed/short result falls back to the model's input paths. */
function presentedFilesForCall(input: unknown, result: ToolResultEntry): PresentedFile[] {
  const files = presentFilesFromInput(input)
  if (files.length === 0) return []
  const resolved = presentedPaths(result.content)
  if (resolved.length !== files.length) return files
  return files.map((file, index) => ({ ...file, path: resolved[index]! }))
}

/** Successful Present calls grouped by the result frame that closed their turn.
 *  Main-thread only (subagent-internal calls stay in their own transcripts).
 *  A later declaration of the same path keeps its first position and the
 *  latest description, matching the delivery card contract. */
export function presentedFilesByResult(
  items: readonly TranscriptItem[],
  toolResults: ReadonlyMap<string, ToolResultEntry>,
): ReadonlyMap<string, readonly PresentedFile[]> {
  const out = new Map<string, readonly PresentedFile[]>()
  let current = new Map<string, PresentedFile>()
  for (const item of items) {
    const msg = item.msg
    if (msg.type === 'assistant' && msg.parent_tool_use_id == null) {
      for (const block of getBlocks(msg)) {
        if (block.type !== 'tool_use' || block.name !== PRESENT_TOOL_NAME) continue
        const id = extractToolUseId(block)
        if (!id) continue
        const result = toolResults.get(id)
        if (!result || result.isError) continue
        for (const file of presentedFilesForCall(block.input, result)) current.set(file.path, file)
      }
    }
    if (msg.type === 'result') {
      const uuid = typeof msg.uuid === 'string' ? msg.uuid : ''
      if (uuid && current.size > 0) out.set(uuid, [...current.values()])
      current = new Map()
    }
  }
  return out
}

/** Content equality for the provider value. `items` gets a fresh identity on
 *  every streaming flush; without this, every settled result row would re-read
 *  a new map and re-render while a LATER turn streams. */
export function sameTurnDeliveries(
  a: ReadonlyMap<string, readonly PresentedFile[]>,
  b: ReadonlyMap<string, readonly PresentedFile[]>,
): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [uuid, filesA] of a) {
    const filesB = b.get(uuid)
    if (filesB === undefined || filesA.length !== filesB.length) return false
    for (let i = 0; i < filesA.length; i++) {
      const fa = filesA[i]!
      const fb = filesB[i]!
      if (fa.path !== fb.path || fa.description !== fb.description) return false
    }
  }
  return true
}
