// Shared build + dist-drift check for bundled App Plugins (plugins/*).
//
// Each plugin's crw-plugin.json declares its runtime.service / runtime.client
// outputs; the matching TypeScript source is src/<kind>.ts. A plugin with no
// src/ entry is a static/prebuilt asset plugin: build skips it and --check only
// asserts its declared runtime files exist.
//
// Usage:
//   node scripts/plugin-build.mjs                 build every source-backed plugin
//   node scripts/plugin-build.mjs <dir> [...]     build specific plugin directories
//   node scripts/plugin-build.mjs --check         build to a temp dir and compare bytes
//
// The helper also exports buildPlugin(dir, options) for plugins with extra
// native-asset steps (computer-use, system-stats).

import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pluginsRoot = join(repoRoot, 'plugins')
const sdkIndex = join(repoRoot, 'packages/plugin-api/src/index.ts')
const sdkRpc = join(repoRoot, 'packages/plugin-api/src/rpc.ts')

const SDK_ALIASES = {
  '@claude-react-web/plugin-api/rpc': sdkRpc,
  '@claude-react-web/plugin-api': sdkIndex,
}

// Bundled service code may pull CJS dependencies (yaml, etc.); every service
// bundle gets the same createRequire shim so no plugin needs a special option.
// The import is aliased because bundled source may itself import createRequire
// (e.g. claude-plugins → server/win32-native.ts); a duplicate binding would be
// a runtime SyntaxError.
const SERVICE_BANNER =
  "import { createRequire as __crwCreateRequire } from 'node:module';const require=__crwCreateRequire(import.meta.url);"

function readManifest(pluginDir) {
  const file = join(pluginDir, 'crw-plugin.json')
  if (!existsSync(file)) throw new Error(`no crw-plugin.json in ${pluginDir}`)
  const stat = statSync(file)
  if (!stat.isFile()) throw new Error(`${file} is not a file`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** Discover bundled plugin directories under plugins/ (sorted by name). */
export function discoverPlugins(root = pluginsRoot) {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name))
    .filter((dir) => existsSync(join(dir, 'crw-plugin.json')))
    .sort()
}

function targetsOf(pluginDir, manifest) {
  const targets = []
  for (const kind of ['service', 'client']) {
    const outRel = manifest.runtime?.[kind]
    if (typeof outRel !== 'string' || outRel.length === 0) continue
    const outFile = join(pluginDir, outRel)
    const sourceFile = join(pluginDir, 'src', `${kind}.ts`)
    targets.push({ kind, outFile, outRel, sourceFile, hasSource: existsSync(sourceFile) })
  }
  return targets
}

async function buildTarget(target, outFile) {
  mkdirSync(dirname(outFile), { recursive: true })
  await build({
    absWorkingDir: repoRoot,
    entryPoints: [target.sourceFile],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
    alias: SDK_ALIASES,
    platform: target.kind === 'service' ? 'node' : 'browser',
    target: target.kind === 'service' ? 'node20' : 'es2022',
    ...(target.kind === 'service' ? { banner: { js: SERVICE_BANNER } } : {}),
  })
}

function firstDifference(a, b) {
  const max = Math.min(a.length, b.length)
  for (let i = 0; i < max; i += 1) {
    if (a[i] !== b[i]) return i
  }
  if (a.length !== b.length) return max
  return -1
}

/**
 * Build one plugin directory. With `check: true`, builds into a temporary
 * directory and byte-compares the result against committed dist files without
 * modifying the tree.
 */
export async function buildPlugin(pluginDir, options = {}) {
  const dir = resolve(pluginDir)
  const check = options.check === true
  const manifest = readManifest(dir)
  const name = typeof manifest.id === 'string' ? manifest.id : relative(repoRoot, dir)
  const targets = targetsOf(dir, manifest)
  const built = []
  const skipped = []
  const drifted = []
  let tempDir = null

  try {
    if (check) tempDir = mkdtempSync(join(tmpdir(), 'crw-plugin-dist-'))
    for (const target of targets) {
      if (!target.hasSource) {
        skipped.push(target.outRel)
        if (check && !existsSync(target.outFile)) {
          drifted.push({ name, target: target.outRel, reason: 'declared runtime file is missing' })
        }
        continue
      }
      const destination = check
        ? join(tempDir, `${name.replace(/[^A-Za-z0-9._-]/g, '_')}-${target.kind}.mjs`)
        : target.outFile
      await buildTarget(target, destination)
      if (!check) {
        built.push(target.outRel)
        continue
      }
      if (!existsSync(target.outFile)) {
        drifted.push({ name, target: target.outRel, reason: 'committed bundle is missing' })
        continue
      }
      const fresh = readFileSync(destination)
      const committed = readFileSync(target.outFile)
      if (!fresh.equals(committed)) {
        const index = firstDifference(fresh, committed)
        drifted.push({
          name,
          target: target.outRel,
          reason: `differs from fresh build (first byte ${index}; fresh ${fresh.length}, committed ${committed.length})`,
        })
      } else {
        built.push(target.outRel)
      }
    }
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }

  return { name, dir, built, skipped, drifted }
}

function parseArgs(argv) {
  const check = argv.includes('--check')
  const dirs = argv
    .filter((arg) => !arg.startsWith('--'))
    .map((arg) => resolve(process.cwd(), arg))
  return { check, dirs }
}

async function main() {
  const { check, dirs } = parseArgs(process.argv.slice(2))
  const targets = dirs.length > 0 ? dirs : discoverPlugins()
  let failed = false
  for (const dir of targets) {
    const result = await buildPlugin(dir, { check })
    if (!check) {
      if (result.built.length === 0 && result.skipped.length === 0) {
        console.log(`[plugin-build] ${result.name}: nothing to build`)
      } else if (result.built.length > 0) {
        console.log(`[plugin-build] ${result.name}: built ${result.built.join(', ')}`)
      } else {
        console.log(`[plugin-build] ${result.name}: static (${result.skipped.join(', ')})`)
      }
      continue
    }
    if (result.drifted.length > 0) {
      failed = true
      for (const item of result.drifted) {
        console.error(`[plugin-build] drift: ${item.name} ${item.target}: ${item.reason}`)
      }
    } else {
      console.log(
        `[plugin-build] ${result.name}: up to date (${[...result.built, ...result.skipped].join(', ') || 'no runtime files'})`,
      )
    }
  }
  if (failed) {
    console.error('[plugin-build] committed plugin dist is stale; run npm run build:plugins')
    process.exitCode = 1
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  await main()
}
