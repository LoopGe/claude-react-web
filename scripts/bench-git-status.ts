// Git status/snapshot benchmark on a real repository.
//
// Run: npm run bench:git-status
// Env: BENCH_GIT_CWD=<path> BENCH_ROUNDS=5

import { getGitSnapshot, getStatus, probeRepo, runGit } from '../server/git.js'
import { formatMs, measureAsync, row } from './bench-lib.js'

const CWD = process.env.BENCH_GIT_CWD ?? process.cwd()
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 5

async function main(): Promise<void> {
  const probe = await probeRepo(CWD).catch(() => null)
  if (!probe) {
    console.log(`bench-git-status: ${CWD} is not a git work tree — skipped`)
    return
  }
  console.log(`bench-git-status — cwd=${CWD}, rounds=${ROUNDS}\n`)
  const probeStats = await measureAsync(async () => { await probeRepo(CWD) }, ROUNDS, 1)
  const statusStats = await measureAsync(async () => { await getStatus(CWD) }, ROUNDS, 1)
  const snapshotStats = await measureAsync(async () => { await getGitSnapshot(CWD) }, ROUNDS, 1)
  const baselineStats = await measureAsync(async () => {
    await runGit(CWD, ['status', '--porcelain=v2', '--branch'])
  }, ROUNDS, 1)
  row('probeRepo', 28, `${formatMs(probeStats.median)} median`)
  row('getStatus', 28, `${formatMs(statusStats.median)} median`)
  row('getGitSnapshot', 28, `${formatMs(snapshotStats.median)} median`)
  row('baseline raw git status', 28, `${formatMs(baselineStats.median)} median`)
}

await main()
