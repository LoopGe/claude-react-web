// Compact-transcript / recent-context tail benchmark.
//
// Run: npm run bench:compact
// Env: BENCH_EXCHANGES=50,200,500 BENCH_ROUNDS=5

import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import { buildCompactTranscript, selectCompactTail, fingerprintCompactMessages } from '../server/compact-text.js'
import { formatBytes, formatMs, measureSync, row } from './bench-lib.js'

const SIZES = (process.env.BENCH_EXCHANGES ?? '50,200,500').split(',').map(Number)
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5

let next = 0
function user(content: unknown): SDKMessage {
  return { type: 'user', uuid: `u${++next}`, message: { role: 'user', content } } as unknown as SDKMessage
}
function assistant(content: unknown[]): SDKMessage {
  return { type: 'assistant', uuid: `a${++next}`, message: { role: 'assistant', content } } as unknown as SDKMessage
}

function conversation(exchanges: number): SDKMessage[] {
  const messages: SDKMessage[] = []
  for (let i = 0; i < exchanges; i++) {
    messages.push(user(`Question ${i}: 修复这个模块并把测试补齐 ${'上下文 '.repeat(20)}`))
    messages.push(assistant([
      { type: 'thinking', thinking: `secret reasoning ${i} `.repeat(50) },
      { type: 'text', text: `Answer ${i}: ${'implementation detail '.repeat(40)}` },
      { type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `npm test -- --grep case-${i}` } },
    ]))
    messages.push(user([{
      type: 'tool_result',
      tool_use_id: `t${i}`,
      content: `test output ${i}\n${'ok '.repeat(120)}`,
    }]))
    messages.push(assistant([{ type: 'text', text: `done ${i} ${'summary '.repeat(30)}` }]))
  }
  return messages
}

function main(): void {
  console.log(`bench-compact — rounds=${ROUNDS}\n`)
  for (const exchanges of SIZES) {
    const messages = conversation(exchanges)
    let transcript = ''
    const compact = measureSync(() => {
      transcript = buildCompactTranscript(messages, { budgetTokens: 24_000 }).transcript
    }, ROUNDS, 1)
    const tail = measureSync(() => {
      selectCompactTail(messages, 8_000)
    }, ROUNDS, 1)
    const fp = measureSync(() => {
      fingerprintCompactMessages(messages)
    }, ROUNDS, 1)
    console.log(`exchanges=${exchanges} messages=${messages.length} transcript=${formatBytes(transcript.length)}`)
    row('  buildCompactTranscript', 28, `${formatMs(compact.median)} median`)
    row('  selectCompactTail', 28, `${formatMs(tail.median)} median`)
    row('  fingerprintCompactMessages', 28, `${formatMs(fp.median)} median`)
    console.log('')
  }
}

main()
