// Run npm / npx with exact argv on every platform.
//
// Node >= 18.20 (CVE-2024-27980) refuses to spawn .cmd/.bat shims without a
// shell, and npm/npx ARE .cmd shims on Windows — a bare spawnSync('npm')
// fails with ENOENT there. Going through shell:true instead would concatenate
// argv with bare spaces (DEP0190), splitting any passthrough argument that
// contains spaces or cmd metacharacters.
//
// The way out is what the shims themselves do: every standard node install
// ships npm next to the node binary — inside the node directory as
// node_modules/npm/bin/npm-cli.js (windows installer, nvm-windows, fnm,
// volta, setup-node), or in the sibling lib/ tree as
// ../lib/node_modules/npm/bin/npm-cli.js (nvm/fnm/volta on Linux/macOS,
// Debian/Ubuntu's nodejs+npm packages). Spawning `node <npm-cli.js> <args>`
// reproduces the shim's exec line exactly — no shell, exact argv, identical
// on Linux/macOS/CI.

import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'

/** Absolute path of npm's cli entry for the running node install. */
function npmEntry(bin) {
  // Build scripts always run under plain `node` (npm run …), so
  // process.execPath is the real node.exe — never the Electron app exe.
  const nodeDir = dirname(process.execPath)
  const entryName = `${bin}-cli.js`
  const candidates = [
    // Windows-style layout: npm beside the binary.
    join(nodeDir, 'node_modules', 'npm', 'bin', entryName),
    // POSIX layout (nvm/fnm/volta on Linux/macOS, distro packages):
    // nodeDir/../lib/node_modules/npm.
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', entryName),
  ]
  const entry = candidates.find((c) => existsSync(c))
  if (!entry) {
    throw new Error(
      `npm CLI entry not found (tried ${candidates.join(', ')}) — cannot run ${bin} without its .cmd shim ` +
        '(Node >= 18.20 blocks .cmd without a shell). Run this script under a standard node install.',
    )
  }
  return entry
}

/**
 * Run `npm <args>` (bin='npm') or `npx <args>` (bin='npx') with exact argv.
 * Throws on spawn failure or non-zero exit (execFileSync semantics — callers
 * that rely on try/catch keep working); inherits stdio.
 */
export function runNpm(bin, args, opts = {}) {
  const res = spawnSync(process.execPath, [npmEntry(bin), ...args], {
    cwd: opts.cwd,
    stdio: 'inherit',
    shell: false,
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`${bin} ${args.join(' ')} exited with ${res.status ?? `signal ${res.signal}`}`)
  }
  return res
}
