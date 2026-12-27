// Browser benchmark: image normalization pipeline (decode/scale/encode).
//
// Run: npm run bench:image-normalize
// Env: BENCH_IMG_W=3000 BENCH_IMG_H=2000 BENCH_IMG_ROUNDS=3

import { join } from 'node:path'
import { benchHtml, bundleBrowserEntry, openBenchPage } from './bench-browser-lib.js'
import { formatBytes, formatMs, row } from './bench-lib.js'

const width = Number(process.env.BENCH_IMG_W) || 3000
const height = Number(process.env.BENCH_IMG_H) || 2000
const rounds = Number(process.env.BENCH_IMG_ROUNDS) || 3

async function main(): Promise<void> {
  console.log(`bench-image-normalize — ${width}x${height}, rounds=${rounds}\n`)
  const script = await bundleBrowserEntry(join(process.cwd(), 'scripts/bench-entries/image-normalize.ts'))
  const session = await openBenchPage(benchHtml('<div id="root"></div>'), script)
  if (!session) return
  try {
    const result = await session.page.evaluate(({ width, height, rounds }) =>
      window.__benchImageNormalize!({ width, height, rounds }), { width, height, rounds })
    row('source', 28, formatBytes(result.sourceBytes))
    row('normalized', 28, `${formatBytes(result.outBytes)} ${result.width}x${result.height} ${result.mediaType}`)
    row('normalize time', 28, `${formatMs(result.medianMs)} median`, `${formatMs(result.bestMs)} best`)
  } finally {
    await session.browser.close()
  }
}

await main()
