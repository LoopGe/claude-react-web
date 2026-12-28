// Local preview for the installer update banner. Compiles the DLL when missing
// and launches the same rundll32 entry the installer uses, with the banner text
// read from desktop/installer/installer.nsh (single source for the LangStrings).
//
//   node desktop/installer/preview.mjs --theme dark --lang zh [--exe <installer.exe|icon.ico>]
//
// The real card is owned by the silent NSIS update and closes when the install
// finishes; in the preview, press Alt+F4 on the card to close it.

import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { INSTALLER_LCID_OF, parseUpdateWaitLangStrings } from './banner-locales.mjs'
import { buildInstallerBanner, installerBannerDll } from './build.mjs'

if (process.platform !== 'win32') {
  throw new Error('the installer update banner can only be previewed on Windows')
}

const here = fileURLToPath(new URL('.', import.meta.url))
const root = resolve(here, '..', '..')
const args = process.argv.slice(2)

function option(name, fallback) {
  const index = args.indexOf(name)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`)
  return value
}

const theme = option('--theme', 'light')
const lang = option('--lang', 'zh')
if (theme !== 'light' && theme !== 'dark') throw new Error('--theme must be light or dark')
if (lang !== 'zh' && lang !== 'en') throw new Error('--lang must be zh or en')
const lcid = INSTALLER_LCID_OF[lang === 'zh' ? 'zh_CN' : 'en_US']

const nsis = readFileSync(join(here, 'installer.nsh'), 'utf8')
const text = parseUpdateWaitLangStrings(nsis).entries.get(lcid)
if (text === undefined) throw new Error(`INSTALLER_UPDATE_WAIT missing for LCID ${lcid} in installer.nsh`)

let exe = option('--exe', undefined)
if (exe === undefined) {
  const distDir = join(root, 'dist', 'desktop', 'dist')
  const installers = existsSync(distDir)
    ? readdirSync(distDir)
        .filter((name) => name.toLowerCase().endsWith('.exe'))
        .map((name) => join(distDir, name))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    : []
  exe = installers[0] ?? join(root, 'desktop', 'build', 'icon.ico')
}
exe = resolve(exe)
if (!existsSync(exe)) throw new Error(`icon source not found: ${exe}`)

const dll = installerBannerDll(root)
if (!existsSync(dll)) buildInstallerBanner({ root })

// The DLL is x86 (NSIS is 32-bit): point at SysWOW64 explicitly instead of
// relying on a 64-bit rundll32 to hand off a 32-bit DLL.
const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
const rundll32 = join(systemRoot, 'SysWOW64', 'rundll32.exe')
// windowsVerbatimArguments + explicit quotes reproduce the installer's raw tail:
//   "<installer>" <lcid> <theme> <text>
// The entry name omits the W suffix: rundll32 then resolves our W export and
// passes a Unicode command line (an explicit W gives ANSI bytes).
const child = spawn(rundll32, [`"${dll}",ShowUpdateBanner`, `"${exe}"`, String(lcid), theme, text], {
  windowsVerbatimArguments: true,
  detached: true,
  stdio: 'ignore',
})
child.unref()
console.log(`Showing installer update banner (theme=${theme}, lang=${lang}, icon=${exe})`)
console.log('Press Alt+F4 on the card to close it.')
