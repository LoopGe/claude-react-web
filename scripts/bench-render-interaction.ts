// Browser benchmark: transcript mount/filter/streaming/session-switch.
//
// Run: npm run bench:render-interaction
// Env: BENCH_ROWS=800 BENCH_FLUSHES=50

import { join } from 'node:path'
import { benchHtml, bundleBrowserEntry, openBenchPage } from './bench-browser-lib.js'
import { formatMs, row } from './bench-lib.js'

const rows = Number(process.env.BENCH_ROWS) || 800
const flushes = Number(process.env.BENCH_FLUSHES) || 50

async function main(): Promise<void> {
  console.log(`bench-render-interaction — rows=${rows}, flushes=${flushes}\n`)
  const script = await bundleBrowserEntry(join(process.cwd(), 'scripts/bench-entries/render-interaction.tsx'))
  const session = await openBenchPage(benchHtml('<div id="root"></div>'), script)
  if (!session) return
  try {
    const result = await session.page.evaluate(({ rows, flushes }) =>
      window.__benchRenderInteraction!({ rows, rounds: flushes }), { rows, flushes })
    row('mount (rows)', 30, `${formatMs(result.mountMs)}`, `row renders=${result.rowRenders}`)
    row('search filter update', 30, formatMs(result.filterMs))
    row('stream flush avg', 30, `${formatMs(result.flushAvgMs)} (${formatMs(result.flushTotalMs)} total)`)
    row('session switch', 30, formatMs(result.switchMs))
  } finally {
    await session.browser.close()
  }
}

await main()
