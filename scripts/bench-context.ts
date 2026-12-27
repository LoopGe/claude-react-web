// Context-usage build benchmark: full breakdown over synthetic native events.
//
// Run: npm run bench:context
// Env: BENCH_SIZES=500,2000,5000 BENCH_ROUNDS=5

import { buildContextUsage, type ContextFixedPart, type ContextToolDefInput } from '../server/providers/native/context-usage.js'
import { brandString } from '../server/providers/native/vocabulary/brand.js'
import type { ContentBlock, TokenUsage } from '../server/providers/native/vocabulary/types.js'
import type { NativeSessionEvent } from '../server/providers/native/vocabulary/session-event.js'
import { formatMs, measureSync, row } from './bench-lib.js'

const SIZES = (process.env.BENCH_SIZES ?? '500,2000,5000').split(',').map(Number)
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5

const msgId = (id: string) => brandString<'MessageId'>(id)
const callId = (id: string) => brandString<'ToolCallId'>(id)

function events(count: number): NativeSessionEvent[] {
  const out: NativeSessionEvent[] = []
  const usage: TokenUsage = { inputTokens: 100, outputTokens: 20 }
  for (let i = 0; i < count; i++) {
    if (i % 3 === 0) {
      out.push({
        type: 'user/message', seq: i, time: i, parentToolUseId: null,
        data: { role: 'user', id: msgId(`u${i}`), content: [{ type: 'text', text: `question ${i} ${'context '.repeat(6)}` }], source: { kind: 'user' } },
      })
    } else if (i % 3 === 1) {
      const blocks: ContentBlock[] = [{ type: 'text', text: `answer ${i} ${'details '.repeat(10)}` }]
      if (i % 6 === 1) blocks.push({ type: 'tool-call', id: callId(`c${i}`), name: 'Read', arguments: JSON.stringify({ file_path: `src/file-${i}.ts` }) })
      out.push({
        type: 'assistant/message', seq: i, time: i, parentToolUseId: null,
        data: {
          message: { role: 'assistant', id: msgId(`a${i}`), content: blocks, source: { kind: 'model', provider: 'anthropic', model: 'test-model' } },
          stream: [], usage,
        },
      })
    } else {
      out.push({
        type: 'tool/result', seq: i, time: i, parentToolUseId: null,
        data: {
          message: {
            role: 'tool', id: msgId(`r${i}`), content: [{ type: 'text', text: `result ${i} ${'output '.repeat(8)}` }],
            source: { kind: 'tool', callId: callId(`c${i - 1}`) }, toolCallId: callId(`c${i - 1}`),
          },
        },
      })
    }
  }
  return out
}

const systemParts: ContextFixedPart[] = Array.from({ length: 8 }, (_, i) => ({
  id: `sys-${i}`, label: `system ${i}`, source: 'system', bucket: 'system_prompt', text: `section ${i}\n` + 'policy text '.repeat(100),
}))
const tools: ContextToolDefInput[] = Array.from({ length: 20 }, (_, i) => ({
  name: `Tool${i}`, description: `Tool ${i} description `.repeat(10), schema: { type: 'object', properties: { path: { type: 'string' } } }, mcp: false,
}))

function main(): void {
  console.log(`bench-context — rounds=${ROUNDS}\n`)
  for (const size of SIZES) {
    const ev = events(size)
    const stats = measureSync(() => {
      buildContextUsage({
        events: ev,
        systemParts,
        tools,
        mcpToolNames: new Set<string>(),
        window: { limit: 200_000, model: 'test-model' },
      })
    }, ROUNDS, 1)
    row(`events=${size}`, 16, `${formatMs(stats.median)} median`, `${formatMs(stats.best)} best`)
  }
}

main()
