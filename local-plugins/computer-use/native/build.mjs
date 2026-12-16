// Compile the Windows helper with the C# compiler that ships with Visual
// Studio Build Tools (Roslyn) or the .NET Framework itself. No .NET SDK or
// NuGet restore is required; the output is a single .NET Framework 4.x exe
// that runs on every Windows 10 2004+ machine.
//
//   node native/build.mjs
//
// Set CUA_CSC to an explicit csc.exe path when auto-detection misses it.
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(root, '..')
const srcDir = resolve(root, 'src')
const manifest = resolve(root, 'app.manifest')
const outDir = resolve(pluginRoot, 'bin', 'win-x64')
const outExe = join(outDir, 'CuaHelper.exe')

function safeReaddir(path) {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

function findCsc() {
  const explicit = process.env.CUA_CSC
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`CUA_CSC does not exist: ${explicit}`)
    return explicit
  }
  const candidates = []
  for (const base of [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']]) {
    if (!base) continue
    const vsRoot = join(base, 'Microsoft Visual Studio')
    if (!existsSync(vsRoot)) continue
    for (const year of safeReaddir(vsRoot)) {
      const yearDir = join(vsRoot, year)
      for (const edition of safeReaddir(yearDir)) {
        for (const rel of [
          'MSBuild/Current/Bin/Roslyn/csc.exe',
          'MSBuild/Current/Bin/amd64/Roslyn/csc.exe',
        ]) {
          const candidate = join(yearDir, edition, rel)
          if (existsSync(candidate)) candidates.push(candidate)
        }
      }
    }
  }
  const frameworkDir = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319')
  candidates.push(join(frameworkDir, 'csc.exe'))
  return candidates.find(existsSync)
}

function build() {
  if (process.platform !== 'win32') throw new Error('The CUA helper is Windows-only')
  const csc = findCsc()
  if (!csc) throw new Error('No C# compiler found. Install Visual Studio Build Tools or set CUA_CSC.')

  const frameworkDir = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319')
  const references = [
    join(frameworkDir, 'mscorlib.dll'),
    join(frameworkDir, 'System.dll'),
    join(frameworkDir, 'System.Core.dll'),
    join(frameworkDir, 'System.Drawing.dll'),
    join(frameworkDir, 'System.Windows.Forms.dll'),
    join(frameworkDir, 'WPF', 'UIAutomationClient.dll'),
    join(frameworkDir, 'WPF', 'UIAutomationTypes.dll'),
    join(frameworkDir, 'WPF', 'WindowsBase.dll'),
  ]
  const missing = references.filter((path) => !existsSync(path))
  if (missing.length > 0) throw new Error(`Missing .NET Framework assemblies: ${missing.join(', ')}`)

  const sources = safeReaddir(srcDir)
    .filter((name) => name.endsWith('.cs'))
    .sort()
    .map((name) => join(srcDir, name))
  if (sources.length === 0) throw new Error('No C# sources found')

  mkdirSync(outDir, { recursive: true })
  const args = [
    '-nologo',
    '-noconfig',
    '-optimize+',
    '-debug-',
    '-platform:x64',
    '-target:exe',
    `-win32manifest:${manifest}`,
    `-out:${outExe}`,
    ...references.map((path) => `-r:${path}`),
    ...sources,
  ]
  console.log(`[cua-helper] csc: ${csc}`)
  const compile = spawnSync(csc, args, { stdio: 'inherit' })
  if (compile.error) throw compile.error
  if (compile.status !== 0) throw new Error(`csc exited with code ${compile.status}`)

  const version = spawnSync(outExe, ['--version'], { encoding: 'utf8' })
  if (version.status !== 0) throw new Error(`CuaHelper.exe --version failed: ${version.stderr || version.status}`)
  const selfTest = spawnSync(outExe, ['--self-test'], { encoding: 'utf8' })
  if (selfTest.status !== 0) throw new Error(`CuaHelper.exe --self-test failed: ${selfTest.stderr || selfTest.stdout}`)
  console.log(`[cua-helper] built ${outExe}`)
  console.log(`[cua-helper] ${selfTest.stdout.trim()}`)
}

try {
  build()
} catch (error) {
  console.error(`[cua-helper] ${error.message}`)
  process.exit(1)
}