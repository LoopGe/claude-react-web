// Parse npm's cmd-shim .cmd files to extract the real script path.
//
// Used by resolveNpm (npm-install.ts) — this is the ONE parser; do not fork it.
// It only returns node-routable script targets, because the sole caller runs
// the result with the current node binary (`process.execPath`):
//   - .js/.mjs/.ts/.tsx/.jsx are accepted (deliberately case-SENSITIVE suffix
//     match, so a `CLI.JS` path is NOT mistaken for a routable script on NTFS)
//   - everything else is rejected: an .exe would be handed to node as a script,
//     .cmd/.bat bare-spawn throws EINVAL on Node ≥ 20.12.2 (CVE-2024-27980),
//     .cjs is outside the routable script list, and `node.exe` (which the
//     fallback regex would otherwise capture from the shim's
//     `IF EXIST "%dp0%\node.exe"` boilerplate) would spawn a bare interactive
//     node — silently hung installs.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLogger } from './log.js'

const log = createLogger('cmd-shim')

/** Script extensions the caller can run through node (case-sensitive, so an
 *  uppercase `.JS` target is not accepted). */
function isSpawnable(p: string): boolean {
  return /\.(js|mjs|tsx|ts|jsx)$/.test(p)
}

/** Extract the executable target from an npm cmd-shim .cmd file.
 *
 *  npm's cmd-shim generates files with a line like:
 *    "%_prog%"  %~dp0\node_modules\npm\bin\npm-cli.js %*
 *  The script path is resolved relative to the .cmd file's directory.
 *  Returns null when the shim can't be parsed or its target cannot be run
 *  through node. */
export function resolveCmdShim(cmdPath: string): string | null {
  try {
    const content = readFileSync(cmdPath, 'utf8')
    const cmdDir = dirname(cmdPath)

    // Match the NPM cmd-shim execution line pattern:
    //   "%_prog%" ... "%dp0%\relative\path.js" %*
    // or: %dp0%\relative\path.js
    // The `(?!node\.exe)` lookahead skips the `IF EXIST "%dp0%\node.exe"`
    // boilerplate line so the fallback only ever sees the exec line.
    const match =
      content.match(/%dp0%\\([^"]+\.js)"?\s*[%*]/) ?? content.match(/"%dp0%\\(?!node\.exe)([^"]+)"/)
    if (match) {
      const resolved = join(cmdDir, match[1])
      if (!isSpawnable(resolved)) return null
      if (existsSync(resolved)) {
        log.info(`resolved cmd-shim: ${cmdPath} → ${resolved}`)
        return resolved
      }
    }
  } catch {
    /* unreadable .cmd — fall through */
  }
  return null
}
