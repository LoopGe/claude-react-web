// Build the Windows system-stats helper and copy it into dist/win-x64 so the
// plugin artifact store ships it alongside dist/service.mjs (the same layout
// as the computer-use CUA helper). The compiled exe is committed so plugin
// installs never need a Rust toolchain.
//
//   node plugins/system-stats/native/build.mjs
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')
const manifest = join(here, 'Cargo.toml')
const cargo =
  process.env.CARGO ??
  (process.platform === 'win32' && existsSync(join(process.env.USERPROFILE ?? '', '.cargo', 'bin', 'cargo.exe'))
    ? join(process.env.USERPROFILE ?? '', '.cargo', 'bin', 'cargo.exe')
    : 'cargo')

if (process.platform !== 'win32') {
  console.error('[system-stats-helper] the helper is Windows-only; build it on Windows')
  process.exit(1)
}

execFileSync(cargo, ['build', '--release', '--locked', '--manifest-path', manifest], {
  cwd: pluginRoot,
  stdio: 'inherit',
})

const built = join(here, 'target', 'release', 'crw-system-stats-helper.exe')
if (!existsSync(built)) {
  console.error(`[system-stats-helper] missing build artifact: ${built}`)
  process.exit(1)
}
const outDir = join(pluginRoot, 'dist', 'win-x64')
mkdirSync(outDir, { recursive: true })
const outFile = join(outDir, 'crw-system-stats-helper.exe')
copyFileSync(built, outFile)

const selfTest = execFileSync(outFile, ['--self-test'], { encoding: 'utf8' }).trim()
const parsed = JSON.parse(selfTest)
if (parsed?.ok !== true || typeof parsed?.snapshot !== 'object') {
  console.error(`[system-stats-helper] self-test failed: ${selfTest}`)
  process.exit(1)
}
console.log(`[system-stats-helper] ${outFile}`)
console.log(`[system-stats-helper] self-test: ${selfTest}`)
