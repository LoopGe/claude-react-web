// Model-request wire projection benchmark: neutral history → Anthropic
// request → JSON body, plus OpenAI body assembly when configured.
//
// Run: npm run bench:wire-projection
// Env: BENCH_SIZES=500,1000,2000 BENCH_ROUNDS=5

import { brandString } from '../server/providers/native/vocabulary/brand.js'
import type { ContentBlock } from '../server/providers/native/vocabulary/types.js'
import type { RequestMessage } from '../server/providers/native/vocabulary/message.js'
import type { ModelCapabilities } from '../shared/model-capability.js'
import { prepareAnthropicRequest, assembleAnthropicRequest } from '../server/providers/native/wire/anthropic-protocol.js'
import { prepareOpenAIRequest, buildOpenAIBody } from '../server/providers/native/wire/openai-chat-protocol.js'
import type { NativeStreamRequest, WireRuntime } from '../server/providers/native/wire/protocol.js'
import { formatBytes, formatMs, measureAsync, row } from './bench-lib.js'

const SIZES = (process.env.BENCH_SIZES ?? '500,1000,2000').split(',').map(Number)
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5

const CAPS: ModelCapabilities = Object.freeze({
  thinking: true,
  reasoning: { efforts: [{ id: 'low', name: 'Low', wire: 'low' }, { id: 'high', name: 'High', wire: 'high' }], defaultEffort: 'high' },
  fastMode: true,
  source: 'declared',
})
const CTX = { capabilities: CAPS, projection: {} }
const RUNTIME: WireRuntime = {
  baseUrl: 'https://api.example.test',
  authToken: 'tok',
  maxTokens: 8192,
  thinking: { type: 'adaptive' },
  onRetry: async () => {},
}

function text(value: string): ContentBlock {
  return { type: 'text', text: value }
}

function history(size: number): RequestMessage[] {
  const messages: RequestMessage[] = []
  for (let i = 0; i < size; i++) {
    if (i % 2 === 0) {
      messages.push({ role: 'user', content: [text(`user turn ${i}: ${'implement the feature carefully '.repeat(8)}`)] })
    } else {
      messages.push({
        role: 'assistant',
        id: brandString<'MessageId'>(`msg-${i}`),
        content: [text(`assistant reply ${i}: ${'details and code '.repeat(10)}`)],
        source: { kind: 'model', provider: 'anthropic', model: 'test-model' },
      } as RequestMessage)
    }
  }
  return messages
}

function request(messages: RequestMessage[]): NativeStreamRequest {
  return {
    model: 'claude-sonnet-4-5',
    system: 'SYSTEM PROMPT\n'.repeat(200),
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        guidance: 'Use for reading',
        promptOrder: 1,
        schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
        run: async () => ({ text: '' }),
      },
      {
        name: 'Bash',
        description: 'Run a command',
        guidance: 'Use for shell',
        promptOrder: 2,
        schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
        run: async () => ({ text: '' }),
      },
    ],
    messages,
    signal: new AbortController().signal,
  }
}

async function main(): Promise<void> {
  console.log(`bench-wire-projection — rounds=${ROUNDS}\n`)
  for (const size of SIZES) {
    const req = request(history(size))
    console.log(`messages=${size}`)
    const anthropic = await measureAsync(async () => {
      const prepared = await prepareAnthropicRequest(req, CTX)
      const wire = assembleAnthropicRequest(prepared, RUNTIME)
      JSON.stringify(wire)
    }, ROUNDS, 1)
    const openai = await measureAsync(async () => {
      const prepared = await prepareOpenAIRequest(req, CTX)
      JSON.stringify(buildOpenAIBody(prepared, RUNTIME))
    }, ROUNDS, 1)
    // Report the actual payload size once.
    const prepared = await prepareAnthropicRequest(req, CTX)
    const wire = assembleAnthropicRequest(prepared, RUNTIME)
    const bytes = JSON.stringify(wire).length
    row('  anthropic prepare+assemble+stringify', 40, `${formatMs(anthropic.median)} median`, formatBytes(bytes))
    row('  openai prepare+body+stringify', 40, `${formatMs(openai.median)} median`)
    console.log('')
  }
}

await main()
