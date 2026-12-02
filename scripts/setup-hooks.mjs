#!/usr/bin/env node
// Point git at the repo's `.githooks/` directory on `npm install`. No-op when
// this isn't a git checkout (e.g. installing the published tarball, where
// `prepare` doesn't run anyway) and never fails the install — CI enforces
// commitlint on PRs regardless.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

if (!existsSync('.git')) process.exit(0)

// The gate itself (`.githooks/commit-msg`) runs @commitlint/cli through its
// own entry point instead of the `npx commitlint` shim, which needs a
// node_modules/.bin link and otherwise tries to download the package. Check
// the entry here so a pruned or --omit=dev install announces the switched-off
// gate at install time rather than at the first commit.
const commitlintEntry = join(process.cwd(), 'node_modules', '@commitlint', 'cli', 'cli.js')
if (!existsSync(commitlintEntry)) {
  console.warn(
    '[setup-hooks] @commitlint/cli is not installed — the commit-msg gate will skip until `npm install` restores it (CI still enforces it).',
  )
}

try {
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { stdio: 'ignore' })
} catch {
  // git unavailable or a read-only checkout — carry on.
}
