// Structural pin: the host vocabulary is SDK-free (native-only plan Phase 2,
// route a — type internalization). Production files outside the claude
// provider must import NOTHING from @anthropic-ai/claude-agent-sdk OR
// @anthropic-ai/sdk (both surfaces are vendored under shared/sdk-shapes/),
// value OR type-only, in ANY import form: static import/export-from, inline
// import('pkg').T types, import-equals, dynamic import(), and subpath
// specifiers. The shapes are the app's own wire format now.
//
// The sole allowlist is server/providers/claude/** — the SDK adapter, deleted
// with the provider in Phase 4. Runtime package references that are not
// imports (claude-binary resolution, update-checker's version probe, the
// build's external marking) are Phase 4 deletion items, outside this pin's
// import-graph scope. Test files are excluded: host test fixtures migrate
// with the package removal in Phase 4.
//
// Reads SOURCE TEXT through the TypeScript AST (the sdk-tools neutrality
// pin's idiom), so type-only imports and both quote styles are visible.

import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const BANNED_PACKAGES = ['@anthropic-ai/claude-agent-sdk', '@anthropic-ai/sdk']
const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Production roots scanned; the claude provider is the sole SDK importer. */
const ROOTS = ['server', 'shared', 'src', 'desktop']
const ALLOWLIST = [join(repoRoot, 'server', 'providers', 'claude') + sep]

function isBanned(spec: string): boolean {
  return BANNED_PACKAGES.some((p) => spec === p || spec.startsWith(p + '/'))
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full)
    }
  }
}

function sdkImports(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  // Cheap pre-filter: only parse files that mention a banned package at all.
  if (!BANNED_PACKAGES.some((p) => text.includes(p))) return []
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const hits: string[] = []
  const record = (node: ts.Node): void => {
    hits.push(node.getText(sf).split('\n')[0])
  }
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isBanned(node.moduleSpecifier.text)
    ) {
      record(node)
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal) &&
      isBanned(node.argument.literal.text)
    ) {
      record(node)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression) &&
      isBanned(node.moduleReference.expression.text)
    ) {
      record(node)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0]) &&
      isBanned(node.arguments[0].text)
    ) {
      record(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

describe('host vocabulary SDK neutrality', () => {
  it('no production file outside the claude provider imports the agent SDK', () => {
    const files: string[] = []
    for (const root of ROOTS) walk(join(repoRoot, root), files)
    // Root-level production build files (vite.config.ts, vitest.config.ts, …)
    // are part of the host build graph too.
    for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        files.push(join(repoRoot, entry.name))
      }
    }
    expect(files.length).toBeGreaterThan(0)
    const violations = files
      .filter((f) => !ALLOWLIST.some((a) => f.startsWith(a)))
      .flatMap((f) => sdkImports(f).map((imp) => `${relative(repoRoot, f)}: ${imp}`))
    expect(violations).toEqual([])
  }, 30_000)
})
