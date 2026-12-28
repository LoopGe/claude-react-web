// Pin for the Claude compatibility seam.
//
// Same house style as `server/providers/seam-neutrality.test.ts`: read the
// SOURCE TEXT rather than the loaded module graph, so type-only imports are
// caught too. Paths resolve relative to this file (server/compat/).

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'
import { CLAUDE_COMPAT_MODULES } from './claude-compat.js'

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))
const SERVER_ROOT = here('..')
const REPO_ROOT = join(SERVER_ROOT, '..')

/** Every import/export-from specifier in a source file (both quote styles). */
function importSpecifiers(path: string): string[] {
  const src = readFileSync(path, 'utf8')
  return [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1])
}

/** Names pulled from a specific module by named imports (`type` markers and
 *  `as` aliases stripped). The clause is `[^}]*` on purpose: a lazy
 *  `[\s\S]*?` would happily span earlier imports and concatenate every
 *  clause up to the target module. */
function importedNames(path: string, moduleBase: string): string[] {
  const src = readFileSync(path, 'utf8')
  const re = new RegExp(
    `import\\s+(?:type\\s+)?\\{([^}]*)\\}\\s+from\\s+['"][^'"]*${moduleBase}['"]`,
    'g',
  )
  return [...src.matchAll(re)].flatMap(m =>
    m[1]
      .split(',')
      .map(n => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
      .filter(Boolean),
  )
}

/** Production server sources only: no tests, no helpers, no node_modules. */
function productionSources(dir = SERVER_ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__test-utils__' || entry.name.startsWith('.')) return []
      return productionSources(path)
    }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) return []
    return [path]
  })
}

const repoPath = (p: string) => relative(REPO_ROOT, p).split('\\').join('/')

describe('claude compat seam', () => {
  it('imports exactly the modules it declares', () => {
    const actual = [...new Set(importSpecifiers(here('./claude-compat.ts')))].sort()
    expect(actual).toEqual([...CLAUDE_COMPAT_MODULES].sort())
  })

  it('exposes exactly the compat surface it declares', () => {
    const src = readFileSync(here('./claude-compat.ts'), 'utf8')
    const fns = [...src.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map(m => m[1]).sort()
    expect(fns).toEqual([
      'claudeCompatConfigDir',
      'claudeCompatUserConfigPath',
      'discoverClaudeCompatCommands',
      'resolveClaudeCompatUserConfigPath',
    ])
  })

  it('does not import the removed CLI session adopter', () => {
    const offenders = productionSources()
      .filter(p => importSpecifiers(p).some(s => s.endsWith('/native-adopt.js') || s === './native-adopt.js'))
      .map(repoPath)
    expect(offenders).toEqual([])
  })

  it('keeps CLI transcript readers inside an explicit allowlist', () => {
    // Files that still read CLI transcripts directly: the native history page
    // cache, cut-seed anchors, host subagent transcript reads, and
    // permanent-delete cleanup. Set equality keeps the list honest in both
    // directions (no new importer sneaks in, no stale entry lingers). The
    // compat seam itself no longer re-exports them.
    const CLI_FILE_SYMBOLS = [
      'findTranscriptFile',
      'readTurnAnchorsFromDisk',
      'readLastUserPrompt',
      'deleteTranscriptFile',
      'deleteTranscriptFiles',
    ]
    const callers = productionSources()
      .filter(p => importedNames(p, 'history-reader\\.js').some(n => CLI_FILE_SYMBOLS.includes(n)))
      .map(repoPath)
      .sort()
    expect(callers).toEqual([
      'server/jsonl-cache.ts',
      'server/session-cut.ts',
      'server/session-deletion-coordinator.ts',
      'server/subagent-transcripts.ts',
    ])
  })

  it('keeps direct claude-config-dir importers on an explicit allowlist', () => {
    // The remaining core surfaces that still talk to the CLI's config dir.
    // Set equality keeps the fence honest: a new direct import must either go
    // through the compat seam or join this list deliberately.
    const callers = productionSources()
      .filter(p => importSpecifiers(p).some(s => s.endsWith('/claude-config-dir.js') || s === './claude-config-dir.js'))
      .map(repoPath)
      .sort()
    expect(callers).toEqual([
      'server/compat/claude-compat.ts',
      'server/history-reader.ts',
      'server/session-manager.ts',
      'server/skills.ts',
      'server/subagent-watcher.ts',
    ])
  })

  it('never reaches app-owned native logs', () => {
    const specifiers = importSpecifiers(here('./claude-compat.ts'))
    for (const banned of ['native-resumable-listing', 'session-log/']) {
      expect(specifiers.filter(s => s.includes(banned))).toEqual([])
    }
  })
})
