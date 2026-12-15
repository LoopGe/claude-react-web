// Standalone entry for the Windows ACL confinement runner.
//
// Built to dist/sandbox-runner.mjs (web) and dist/desktop/sandbox-runner.mjs
// (desktop). The provider spawns it as a separate Node/Electron-as-Node
// process; it creates the restricted token, materializes the grants, spawns the
// caller's argv with inherited stdio, and mirrors the exit code.

import { runWindowsAclRunner } from './runner.js'

process.exitCode = await runWindowsAclRunner(process.argv.slice(2))