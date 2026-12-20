import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/** Structural guard for the Phase 2 meta write boundary: production code
 *  mutates persisted session metadata only through the session-meta helpers
 *  (patchSessionMeta / touchSessionMeta / checkpointSessionMeta), never by
 *  assigning `*.meta.<field> =` directly. */

const ROOT = join(process.cwd(), 'server')

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(full)
  }
  return out
}

describe('session meta write boundary', () => {
  it('has no direct *.meta.<field> assignments outside session-meta.ts helpers', () => {
    const offenders: string[] = []
    const directWrite = /\b[A-Za-z_$][\w$]*\.meta\.[A-Za-z_$][\w$]*\s*=(?!=)/
    for (const file of sourceFiles(ROOT)) {
      const rel = relative(process.cwd(), file).split(sep).join('/')
      if (rel === 'server/session-meta.ts') continue
      const lines = readFileSync(file, 'utf8').split(/\r?\n/)
      lines.forEach((line, index) => {
        const trimmed = line.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return
        if (directWrite.test(line)) offenders.push(`${rel}:${index + 1}: ${trimmed}`)
      })
    }
    expect(offenders).toEqual([])
  })
})
