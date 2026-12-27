// Search benchmark: file search (git-backed + fs/native walk), native rank,
// and SessionSearchIndex cold/warm query.
//
// Run: npm run bench:search
// Env: BENCH_FILES=1500 BENCH_SEARCH_MESSAGES=3000 BENCH_ROUNDS=5

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { searchFiles } from '../server/file-search.js'
import { nativeSearch } from '../server/native-search.js'
import { createSessionSearchIndex } from '../server/session-search-index.js'
import { formatMs, measureAsync, measureSync, row } from './bench-lib.js'

const FILES = Number(process.env.BENCH_FILES) || 1500
const MESSAGES = Number(process.env.BENCH_SEARCH_MESSAGES) || 3000
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5

async function benchFileSearch(): Promise<void> {
  console.log('File search:')
  const repoRoot = process.cwd()
  if (existsSync(join(repoRoot, '.git'))) {
    const stats = await measureAsync(async () => { await searchFiles(repoRoot, 'component', 20) }, ROUNDS, 1)
    const res = await searchFiles(repoRoot, 'component', 20)
    row('  current repo (git ls-files)', 32, `${formatMs(stats.median)} median`, `hits=${res.length}`)
  }

  const dir = await mkdtemp(join(tmpdir(), 'crw-bench-search-'))
  try {
    const dirs = ['src/components', 'src/utils', 'src/server', 'docs/guide', 'packages/core/src']
    for (const d of dirs) await mkdir(join(dir, d), { recursive: true })
    for (let i = 0; i < FILES; i++) {
      const d = dirs[i % dirs.length]!
      const name = i % 7 === 0 ? `Component-${i}-file.ts` : `module-${i}.ts`
      await writeFile(join(dir, d, name), `export const id = ${i}\nexport const needle = false\n`)
    }
    const stats = await measureAsync(async () => { await searchFiles(dir, 'component', 20) }, ROUNDS, 1)
    const res = await searchFiles(dir, 'component', 20)
    row(`  temp non-repo tree (${FILES} files)`, 32, `${formatMs(stats.median)} median`, `hits=${res.length}`, `nativeWalk=${nativeSearch ? 'yes' : 'fallback'}`)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  console.log('')
}

function benchNativeRank(): void {
  console.log('Native path ranking:')
  if (!nativeSearch) {
    console.log('  native search addon not loaded — skipped')
    console.log('')
    return
  }
  const paths = Array.from({ length: 30_000 }, (_, i) => `src/modules/feature-${i % 40}/component-${i}.tsx`)
  const stats = measureSync(() => { nativeSearch!.rankPaths(paths, 'srccomp', 20) }, ROUNDS, 1)
  row('  rankPaths 30k paths', 32, `${formatMs(stats.median)} median`)
  console.log('')
}

async function benchSessionSearch(): Promise<void> {
  console.log('Session message search index:')
  const messages = Array.from({ length: MESSAGES }, (_, seq) => ({
    seq,
    msg: {
      type: 'assistant',
      uuid: `a-${seq}`,
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `message ${seq} ${seq % 20 === 0 ? 'needle search target' : 'ordinary content'} ${'padding '.repeat(20)}` }],
      },
    },
  }))
  const pageFor = (before: number | undefined, limit: number) => {
    const eligible = before === undefined ? messages : messages.filter((m) => m.seq < before)
    const page = eligible.slice(Math.max(0, eligible.length - limit))
    return {
      generation: 1,
      headSeq: messages.length,
      totalCount: messages.length,
      startIndex: page[0]?.seq ?? before ?? 0,
      hasMore: (page[0]?.seq ?? 0) > 0,
      messages: page,
      tombstones: [],
    }
  }
  const deps = {
    async getWindow(_id: string, before?: number, limit = 500) { return pageFor(before, limit) },
    async getAfter(_id: string, afterSeq: number, limit: number) {
      const page = messages.filter((m) => m.seq > afterSeq).slice(0, limit)
      return { generation: 1, headSeq: messages.length, totalCount: messages.length, messages: page }
    },
    async isDegraded() { return false },
    async getTombstoneEpoch() { return 0 },
  }
  const index = createSessionSearchIndex(deps)
  const t0 = performance.now()
  const cold = await index.search('bench', 'needle', 20)
  const coldMs = performance.now() - t0
  const warmStats = await measureAsync(async () => { await index.search('bench', 'needle', 20) }, ROUNDS, 1)
  row(`  cold build+search (${MESSAGES} msgs)`, 36, `${formatMs(coldMs)}`, `hits=${cold.totalHits}`)
  row('  warm search', 36, `${formatMs(warmStats.median)} median`)
}

async function main(): Promise<void> {
  console.log(`bench-search — files=${FILES} messages=${MESSAGES} rounds=${ROUNDS}\n`)
  await benchFileSearch()
  benchNativeRank()
  await benchSessionSearch()
}

await main()
