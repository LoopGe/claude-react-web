// Startup benchmark: createServerContext, JSON store load, preset catalog
// load, and optional packaged CLI cold start (when dist/cli.mjs exists).
//
// Run: npm run bench:startup
// Env: BENCH_STARTUP_ROUNDS=3 BENCH_PRESETS=200

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createServerContext } from '../server/bootstrap.js'
import { SessionStore } from '../server/persistence.js'
import { PresetStore } from '../server/preset-store.js'
import { stats, formatMs, row } from './bench-lib.js'

const ROUNDS = Number(process.env.BENCH_STARTUP_ROUNDS) || 3
const PRESETS = Number(process.env.BENCH_PRESETS) || 200

async function benchServerContext(): Promise<void> {
  console.log('createServerContext (appPlugins=false):')
  const samples: number[] = []
  for (let i = 0; i < ROUNDS; i++) {
    const stateDir = await mkdtemp(join(tmpdir(), 'crw-bench-start-'))
    const t0 = performance.now()
    let ctx: Awaited<ReturnType<typeof createServerContext>> | null = null
    try {
      ctx = await createServerContext({
        stateDir,
        cwd: process.cwd(),
        model: 'bench-model',
        appPlugins: false,
        dev: false,
        host: 'web',
      })
      samples.push(performance.now() - t0)
    } finally {
      // Let the fire-and-forget boot heartbeat settle before deleting the
      // temp state dir (shutdown clears the interval, not the initial call).
      await new Promise((r) => setTimeout(r, 30))
      await ctx?.shutdown().catch(() => {})
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  const s = stats(samples)
  row('  cold context build', 32, `${formatMs(s.median)} median`, `${formatMs(s.best)} best`)
  console.log('')
}

async function benchStoreLoads(): Promise<void> {
  console.log('Store loads:')
  const dir = await mkdtemp(join(tmpdir(), 'crw-bench-stores-'))
  try {
    // sessions.json with N minimal metadata rows
    const sessions = Array.from({ length: 1000 }, (_, i) => ({
      id: `s-${i}`, cwd: '/repo', createdAt: 1, lastActivityAt: i, model: 'm',
    }))
    await writeFile(join(dir, 'sessions.json'), JSON.stringify(sessions))
    const sessionStats = await measureLoad(async () => {
      const store = new SessionStore({ stateDir: dir })
      await store.load()
    })
    row('  SessionStore.load (1000 rows)', 32, `${formatMs(sessionStats)} median`)

    // presets/*.yml with N custom presets
    await mkdir(join(dir, 'presets'), { recursive: true })
    const yamlFor = (i: number) =>
      `version: 1\nname: bench-${i}\nenabled: true\ndescription: bench preset ${i}\nprompt: You are preset ${i}.\n`
    for (let i = 0; i < PRESETS; i++) await writeFile(join(dir, 'presets', `bench-${i}.yml`), yamlFor(i))
    const presetStats = await measureLoad(async () => {
      const store = new PresetStore({ stateDir: dir, builtins: [] })
      await store.load()
    })
    row(`  PresetStore.load (${PRESETS} presets)`, 32, `${formatMs(presetStats)} median`)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  console.log('')
}

async function measureLoad(fn: () => Promise<void>): Promise<number> {
  await fn()
  const samples: number[] = []
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now()
    await fn()
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]!
}

async function benchCliColdStart(): Promise<void> {
  const dist = join(process.cwd(), 'dist', 'cli.mjs')
  console.log('Packaged CLI cold start:')
  if (!existsSync(dist)) {
    console.log('  dist/cli.mjs not found — run npm run build:server first (skipped)')
    return
  }
  const samples: number[] = []
  for (let i = 0; i < ROUNDS; i++) {
    const stateDir = await mkdtemp(join(tmpdir(), 'crw-bench-cli-'))
    const port = 36000 + Math.floor(Math.random() * 2000)
    const child = spawn(process.execPath, [
      dist, '--state-dir', stateDir, '--host', '127.0.0.1', '--port', String(port),
      '--no-open', '--disable-app-plugins', '--cwd', process.cwd(),
    ], { stdio: 'ignore' })
    const t0 = performance.now()
    try {
      await waitForHealth(port, 15_000)
      samples.push(performance.now() - t0)
    } finally {
      child.kill()
      await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})
    }
  }
  const s = stats(samples)
  row('  process spawn → /api/health', 32, `${formatMs(s.median)} median`, `${formatMs(s.best)} best`)
}

async function waitForHealth(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`)
      if (res.ok) return
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`server on port ${port} did not answer /api/health within ${timeoutMs}ms`)
}

await benchServerContext()
await benchStoreLoads()
await benchCliColdStart()
