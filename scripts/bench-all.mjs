// Run the whole benchmark suite sequentially.
//
// Run: npm run bench:all
// (Browser benchmarks skip cleanly when no Chromium executable is available.)

import { spawnSync } from 'node:child_process'

const SCRIPTS = [
  'bench:history',
  'bench:stream',
  'bench:store',
  'bench:store-snapshot',
  'bench:ws-fanout',
  'bench:http-edge',
  'bench:context',
  'bench:wire-projection',
  'bench:compact',
  'bench:log-flush',
  'bench:transcript-cold-open',
  'bench:markdown-highlight',
  'bench:image-normalize',
  'bench:render-interaction',
  'bench:search',
  'bench:git-status',
  'bench:startup',
]

let failed = 0
for (const script of SCRIPTS) {
  console.log(`\n════════ ${script} ════════`)
  const result = process.platform === 'win32'
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `npm run ${script}`], {
        stdio: 'inherit',
        env: process.env,
      })
    : spawnSync('npm', ['run', script], {
        stdio: 'inherit',
        env: process.env,
      })
  if (result.status !== 0) {
    failed++
    console.error(`[bench-all] ${script} exited with ${result.status}`)
  }
}
console.log(`\nbench-all: ${SCRIPTS.length - failed}/${SCRIPTS.length} scripts succeeded`)
process.exitCode = failed > 0 ? 1 : 0
