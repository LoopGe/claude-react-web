// Compiles the native Windows installer update banner (update-banner.cpp) into
// a 32-bit DLL that the NSIS include embeds into $PLUGINSDIR.
//
// NSIS is a 32-bit process, so the DLL must be x86; vcvars32.bat supplies the
// x86 toolchain from Visual Studio Build Tools (located through vswhere). The
// DLL links the static CRT (/MT) and keeps no DirectWrite/Direct2D import
// dependency — both are loaded from System32 at runtime. Output:
// dist/desktop/installer/update-banner.dll (root /dist is gitignored).

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(here, '..', '..')

/** Output path shared by the NSIS include, package.mjs and preview.mjs. */
export function installerBannerDll(root = repoRoot) {
  return join(root, 'dist', 'desktop', 'installer', 'update-banner.dll')
}

export function buildInstallerBanner({ root = repoRoot } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('the installer update banner is a Windows-only NSIS artifact')
  }
  const vswhere = join(
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe',
  )
  if (!existsSync(vswhere)) {
    throw new Error(
      'building the installer update banner requires Visual Studio Build Tools ' +
        `(vswhere.exe not found at ${vswhere}); install the "Desktop development with C++" workload`,
    )
  }
  const probe = spawnSync(
    vswhere,
    [
      '-latest',
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
    ],
    { encoding: 'utf8' },
  )
  const visualStudio = (probe.stdout ?? '').trim()
  if (probe.status !== 0 || visualStudio === '') {
    throw new Error('Visual Studio C++ Build Tools (x86/x64) are not installed')
  }
  const vcvars = join(visualStudio, 'VC', 'Auxiliary', 'Build', 'vcvars32.bat')
  if (!existsSync(vcvars)) throw new Error(`vcvars32.bat not found at ${vcvars}`)

  const dll = installerBannerDll(root)
  const outputDir = dirname(dll)
  mkdirSync(outputDir, { recursive: true })
  const source = join(here, 'update-banner.cpp')
  const script = join(outputDir, 'compile-update-banner.cmd')
  const command = [
    '@echo off',
    'chcp 65001 >nul',
    `call "${vcvars}" >nul`,
    'if errorlevel 1 exit /b %errorlevel%',
    [
      'cl /nologo /LD /MT /O1 /W4 /WX /EHsc /utf-8',
      `"${source}" /Fo"${join(outputDir, 'update-banner.obj')}"`,
      `/link /OUT:"${dll}" /IMPLIB:"${join(outputDir, 'update-banner.lib')}"`,
      'user32.lib gdi32.lib dwmapi.lib gdiplus.lib shell32.lib ole32.lib uuid.lib advapi32.lib',
    ].join(' '),
  ]
  writeFileSync(script, `${command.join('\r\n')}\r\n`, 'utf8')
  let result
  try {
    result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', script], { stdio: 'inherit' })
  } finally {
    rmSync(script, { force: true })
  }
  if (result.status !== 0 || !existsSync(dll)) {
    throw new Error('native installer update banner compilation failed')
  }
  return dll
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
) {
  const dll = buildInstallerBanner()
  console.log(`Built installer update banner: ${dll}`)
}
