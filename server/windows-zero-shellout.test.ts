// Regression guard for the Windows zero-shell-out cleanup. These production
// modules must not launch PowerShell, cmd, reg.exe, chcp.com, taskkill or a
// VBS wrapper. User-facing shell tools (Bash/PowerShell tools, hooks, exec)
// and external CLIs (git/npm/open-path) are intentionally outside this list.

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

function read(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), 'utf8')
}

/** Remove line/block comments so stale prose about removed shell-outs never
 *  counts as a forbidden call site. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const noChildProcessFiles = [
  'server/shell-encoding.ts',
  'server/daemon/register/windows.ts',
  'server/win32-job.ts',
  'plugins/system-stats/src/hardware.ts',
  'plugins/system-stats/src/service.ts',
  'plugins/system-stats/src/collect.ts',
  'plugins/system-stats/src/native-si.ts',
]

describe('Windows zero shell-out guard', () => {
  for (const file of noChildProcessFiles) {
    it(`${file} does not import node:child_process`, () => {
      const code = stripComments(read(file))
      expect(code).not.toMatch(/from ['"]node:child_process['"]/)
      expect(code).not.toMatch(/require\(['"]node:child_process['"]\)/)
      expect(code).not.toMatch(/\b(execFileSync|execFile|spawnSync|execSync)\s*\(/)
    })
  }

  it('shell-encoding uses only the native codepage APIs', () => {
    const code = stripComments(read('server/shell-encoding.ts'))
    expect(code).not.toContain("'chcp.com'")
    expect(code).not.toMatch(/'reg'|\breg\s+query\b/i)
    expect(code).not.toContain('execFileSync')
    expect(code).toContain('getConsoleOutputCodePage')
    expect(code).toContain('getOemCodePage')
  })

  it('daemon registration uses native registry and the Rust launcher only', () => {
    const code = stripComments(read('server/daemon/register/windows.ts'))
    expect(code).not.toContain('fs.writeFile')
    expect(code).not.toContain('vbsContent')
    expect(code).not.toMatch(/'reg'|reg\s+(add|query|delete)\b/i)
    expect(code).toContain('writeHkcuRunValue')
    expect(code).toContain('readHkcuRunValue')
    expect(code).toContain('deleteHkcuRunValue')
    expect(code).toContain('resolveDaemonLauncherPath')
  })

  it('win32-job captures identity and kills trees through the native addon only', () => {
    const code = stripComments(read('server/win32-job.ts'))
    expect(code).not.toMatch(/'powershell'|Get-Process|StartTime\.ToFileTime/i)
    expect(code).not.toMatch(/'taskkill'|\/T.*\/F/)
    expect(code).toContain('processIdentity')
    expect(code).toContain('terminateProcessTree')
  })

  it('system-stats Windows path has no PowerShell/PDH/systeminformation fallback code', () => {
    const files = [
      'plugins/system-stats/src/hardware.ts',
      'plugins/system-stats/src/service.ts',
      'plugins/system-stats/src/collect.ts',
      'plugins/system-stats/src/native-si.ts',
    ]
    for (const file of files) {
      const code = stripComments(read(file))
      expect(code, file).not.toContain('powershell.exe')
      expect(code, file).not.toContain('Get-CimInstance')
      expect(code, file).not.toContain('Win32_PerfFormattedData')
      expect(code, file).not.toContain("from './pdh.js'")
      expect(code, file).not.toContain('createPdhGpuUtilProbe')
    }
    expect(existsSync(fileURLToPath(new URL('../plugins/system-stats/src/pdh.ts', import.meta.url)))).toBe(false)
    expect(existsSync(fileURLToPath(new URL('../plugins/system-stats/src/abort.ts', import.meta.url)))).toBe(false)
  })

  it('open-path Windows readers have no PowerShell fallback strings', () => {
    for (const file of ['server/app-paths.ts', 'server/open-path-icons.ts']) {
      const code = stripComments(read(file))
      expect(code, file).not.toMatch(/powershell(\.exe)?|ExtractAssociatedIcon/i)
    }
    expect(stripComments(read('server/app-paths.ts'))).not.toMatch(/child_process/)
  })

  it('ships the Rust daemon launcher crate and build entry', () => {
    expect(existsSync(fileURLToPath(new URL('../native/daemon-launcher/Cargo.toml', import.meta.url)))).toBe(true)
    expect(existsSync(fileURLToPath(new URL('../native/daemon-launcher/src/main.rs', import.meta.url)))).toBe(true)
    const build = read('scripts/build-native.mjs')
    const artifacts = read('scripts/native-artifacts.mjs')
    expect(build).toContain('native-artifacts.mjs')
    expect(artifacts).toContain('crw-daemon-launcher')
    expect(artifacts).toContain('native/daemon-launcher/Cargo.toml')
  })
})
