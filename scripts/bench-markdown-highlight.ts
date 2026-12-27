// Markdown compile + syntax-highlight benchmark (Node-runnable pipeline).
//
// Run: npm run bench:markdown-highlight
// Env: BENCH_LINES=2000 BENCH_BLOCKS=100 BENCH_ROUNDS=3

import { compileMarkdown } from '../src/utils/markdown-cache.js'
import { highlightBlock, highlightLines } from '../src/utils/highlight-lines.js'
import { formatBytes, formatMs, measureSync, row } from './bench-lib.js'

const LINES = Number(process.env.BENCH_LINES) || 2000
const BLOCKS = Number(process.env.BENCH_BLOCKS) || 100
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 3

function code(lines: number): string {
  const out: string[] = []
  for (let i = 0; i < lines; i++) {
    out.push(`export function fn${i}(value: number): number {`)
    out.push(`  const text = "value-${i} " + value`)
    out.push(`  // line ${i} with a comment and unicode 中文`)
    out.push(`  return value * 2 + text.length`)
    out.push(`}`)
  }
  return out.join('\n')
}

function markdown(blocks: number): string {
  const out: string[] = []
  for (let i = 0; i < blocks; i++) {
    out.push(`## Heading ${i}`)
    out.push(`Paragraph ${i} with **bold**, *italic*, [link](https://example.test/${i}) and \`inline code\`.`)
    out.push('```ts')
    out.push(`const x${i} = ${i} // code block`)
    out.push('```')
    out.push(`- item ${i}a\n- item ${i}b\n  - nested ${i}`)
  }
  return out.join('\n\n')
}

function main(): void {
  const codeText = code(LINES)
  const md = markdown(BLOCKS)
  console.log(
    `bench-markdown-highlight — code=${LINES} lines/${formatBytes(codeText.length)}, ` +
    `markdown=${BLOCKS} blocks/${formatBytes(md.length)}, rounds=${ROUNDS}\n`,
  )

  const lines = measureSync(() => { highlightLines('typescript', codeText) }, ROUNDS, 1)
  const block = measureSync(() => { highlightBlock('typescript', codeText) }, ROUNDS, 1)
  const markdownStats = measureSync(() => {
    compileMarkdown(md, { breaks: true, transient: true })
  }, ROUNDS, 1)

  row('highlightLines (typescript)', 30, `${formatMs(lines.median)} median`, `${(LINES / lines.median * 1000).toFixed(0)} lines/s`)
  row('highlightBlock (typescript)', 30, `${formatMs(block.median)} median`)
  row('compileMarkdown (remark/rehype)', 30, `${formatMs(markdownStats.median)} median`)
}

main()
