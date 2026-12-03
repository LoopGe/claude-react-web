// Structural pin: the host vocabulary is SDK-free (native-only plan Phase 2,
// route a — type internalization). Files in server/, shared/, src/ and
// desktop/ must import NOTHING from @anthropic-ai/claude-agent-sdk OR
// @anthropic-ai/sdk (both surfaces are vendored under shared/sdk-shapes/),
// value OR type-only, in ANY import form: static import/export-from, inline
// import('pkg').T types, import-equals, dynamic import(), and subpath
// specifiers. The shapes are the app's own wire format now.
//
// There is no allowlisted importer: the former SDK adapter provider, its
// binary resolution, the version probe and the build's external marking were
// all deleted with the native-only removal, so every scanned file — tests
// included — must be SDK-free.
//
// Reads SOURCE TEXT through the TypeScript AST (the sdk-tools neutrality
// pin's idiom), so type-only imports and both quote styles are visible.

import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const BANNED_PACKAGES = ['@anthropic-ai/claude-agent-sdk', '@anthropic-ai/sdk']
const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Host roots scanned; no file may import the SDK. */
const ROOTS = ['server', 'shared', 'src', 'desktop']
/** Empty on purpose — kept so a future exception must be a deliberate edit. */
const ALLOWLIST: string[] = []

function isBanned(spec: string): boolean {
  return BANNED_PACKAGES.some((p) => spec === p || spec.startsWith(p + '/'))
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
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
  it('no host file imports the agent SDK', () => {
    const files: string[] = []
    for (const root of ROOTS) walk(join(repoRoot, root), files)
    // Root-level build files (vite.config.ts, vitest.config.ts, …) are part
    // of the host build graph too.
    for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.ts')) {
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
