// Transcript cold-open benchmark: full JSONL parse vs a tail-window parse
// (the optimization shape for first open of a very large legacy transcript).
//
// Run: npm run bench:transcript-cold-open
// Env: BENCH_LINES=15000 BENCH_ROUNDS=3

import { parseRenderable, paginateJsonl, normalize } from '../server/history-reader.js'
import { formatBytes, formatMs, measureSync, row } from './bench-lib.js'

const LINES = Number(process.env.BENCH_LINES) || 15_000
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 3
const TAIL_MESSAGES = 200

function buildTranscript(lines: number): string {
  const out: string[] = []
  for (let i = 0; i < lines; i++) {
    const isUser = i % 2 === 0
    const text = i % 10 === 0
      ? `中文内容测试 ${i} ` + '上下文输出 '.repeat(30)
      : `line ${i} ` + 'transcript payload '.repeat(35)
    const row = isUser
      ? { type: 'user', uuid: `u-${i}`, timestamp: '2026-12-27T00:00:00.000Z', message: { role: 'user', content: text } }
      : { type: 'assistant', uuid: `a-${i}`, timestamp: '2026-12-27T00:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text }] } }
    out.push(JSON.stringify(row))
  }
  return out.join('\n') + '\n'
}

function tailSlice(raw: string, count: number): string {
  let end = raw.length
  let seen = 0
  while (end > 0 && seen < count) {
    const nl = raw.lastIndexOf('\n', end - 2)
    const start = nl + 1
    if (end - start > 1) seen++
    end = start
  }
  return raw.slice(Math.max(0, end))
}

function main(): void {
  const raw = buildTranscript(LINES)
  const rawBytes = Buffer.byteLength(raw, 'utf8')
  console.log(`bench-transcript-cold-open — lines=${LINES}, ${formatBytes(rawBytes)}, rounds=${ROUNDS}\n`)

  const fullParse = measureSync(() => { parseRenderable(raw) }, ROUNDS, 1)
  const paginate = measureSync(() => {
    paginateJsonl(raw, 'bench-session', { limit: TAIL_MESSAGES })
  }, ROUNDS, 1)
  let tailCount = 0
  const tail = measureSync(() => {
    const slice = tailSlice(raw, TAIL_MESSAGES)
    const lines = parseRenderable(slice)
    tailCount = lines.length
    for (const line of lines) normalize(line, 'bench-session', true)
  }, ROUNDS, 1)
  const tailBytes = Buffer.byteLength(tailSlice(raw, TAIL_MESSAGES), 'utf8')

  row('full parseRenderable', 30, `${formatMs(fullParse.median)} median`)
  row('paginateJsonl (full + normalize)', 30, `${formatMs(paginate.median)} median`)
  row('tail-window parse (last 200)', 30, `${formatMs(tail.median)} median`, `read ${formatBytes(tailBytes)}`, `lines=${tailCount}`)
  row('speedup (paginate / tail)', 30, `${(paginate.median / Math.max(tail.median, 0.001)).toFixed(1)}x`)
}

main()
