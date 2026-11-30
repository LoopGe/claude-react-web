// Structural pin: the first-party tool servers are SDK-free (native-only plan
// Phase 1). Every production file in this directory must import NOTHING from
// @anthropic-ai/claude-agent-sdk — value OR type-only. The in-process MCP
// hosting is the repo's own @modelcontextprotocol/sdk dependency; the SDK
// package stays a dependency of the claude provider only, until its removal.
//
// Reads SOURCE TEXT through the TypeScript AST (like the native vocabulary
// neutrality pin), so type-only imports and both quote styles are visible.

import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'
const dir = fileURLToPath(new URL('.', import.meta.url))

function sdkImports(file: string): string[] {
  const text = readFileSync(join(dir, file), 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === SDK_PACKAGE
    ) {
      hits.push(node.getText(sf))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

describe('sdk-tools SDK neutrality', () => {
  it('no production file imports the agent SDK (value or type-only)', () => {
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(files.length).toBeGreaterThan(0)
    const violations = files.flatMap((f) => sdkImports(f).map((imp) => `${f}: ${imp}`))
    expect(violations).toEqual([])
  })
})
