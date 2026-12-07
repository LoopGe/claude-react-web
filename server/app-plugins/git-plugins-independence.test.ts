// Phase F independence guard: the GitPanel client plugin and the git-tools
// tool-provider plugin must be enable-able, disable-able, and buildable
// without each other. This pins the structural half (no cross import / no
// coupling by name); the functional halves live next to each implementation
// (`server/routes/git-write.test.ts` for "git-tools disabled", and
// `server/tool-servers/git-tools-plugin.test.ts` for "GitPanel disabled").

import { readFile, readdir } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

const PANEL_SRC = new URL('../../plugins/git-panel/src/', import.meta.url)
const TOOLS_SRC = new URL('../../plugins/git-tools/src/', import.meta.url)

async function sourceFiles(dir: URL): Promise<Array<{ name: string; text: string }>> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.ts'))
  return Promise.all(
    names.map(async (name) => ({ name, text: await readFile(new URL(name, dir), 'utf8') })),
  )
}

/** Every module specifier an import/require/re-export names. */
function specifiers(text: string): string[] {
  const out: string[] = []
  const patterns = [
    /(?:import|export)[^'"`]*?from\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    for (const match of text.matchAll(re)) out.push(match[1])
  }
  return out
}

describe('git plugins are independent', () => {
  it('the git-panel client imports nothing from git-tools, React, or the host', async () => {
    const files = await sourceFiles(PANEL_SRC)
    const forbidden = [/^react$/, /^react\//, /git-tools/, /(^|\/)server\//, /(^|\/)src\//, /shared\//]
    for (const file of files) {
      for (const spec of specifiers(file.text)) {
        for (const bad of forbidden) {
          expect(bad.test(spec), `${file.name} imports ${spec}`).toBe(false)
        }
      }
    }
  })

  it('the git-tools provider imports nothing from git-panel, React, or the DOM', async () => {
    const files = await sourceFiles(TOOLS_SRC)
    for (const file of files) {
      expect(file.text).not.toMatch(/\bgit-panel\b/)
      for (const spec of specifiers(file.text)) {
        expect(spec, `${file.name} imports ${spec}`).not.toMatch(/^react$|^react\/|git-panel/)
      }
    }
  })

  it('the git-panel talks to the canonical session-scoped git gateway', async () => {
    const files = await sourceFiles(PANEL_SRC)
    const text = files.map((f) => f.text).join('\n')
    // The panel reaches the same session-scoped HTTP surface the core panel
    // and the agent tools share through the published typed client — never a
    // private route, never the legacy cwd-query endpoint.
    expect(text).toMatch(/from\s*['"]@claude-react-web\/plugin-client['"]/)
    expect(text).toMatch(/createGitClient\(\s*\{\s*sessionId:\s*ctx\.sessionId/)
    const clientPkg = await readFile(
      new URL('../../packages/plugin-client/src/index.ts', import.meta.url),
      'utf8',
    )
    expect(clientPkg).toMatch(/\/api\/sessions\/\$\{encodeURIComponent\(sessionId\)\}\/git/)
  })
})
