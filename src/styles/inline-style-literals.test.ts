// @vitest-environment node
// Static inline styles are banned in components. A `style={{ … }}` whose every
// value is a literal (`gap: 8`, `color: 'var(--fg-muted)'`) belongs in a class:
// a `u-*` primitive from primitives.css, or a named component class when the
// look recurs. `style` stays for values computed at runtime (a measured width,
// a drag position, a CSS custom property fed from state).

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const SRC = join(process.cwd(), 'src')

function tsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) tsxFiles(path, out)
    else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) out.push(path)
  }
  return out
}

const isLiteral = (node: ts.Expression): boolean =>
  ts.isStringLiteral(node) ||
  ts.isNoSubstitutionTemplateLiteral(node) ||
  ts.isNumericLiteral(node) ||
  (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand))

function staticStyles(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  // Parse only files that can hold a hit; parsing all of src is slow under a full run.
  if (!text.includes('style={{')) return []
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const hits: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && node.name.getText() === 'style' && node.initializer && ts.isJsxExpression(node.initializer)) {
      const expr = node.initializer.expression
      if (
        expr &&
        ts.isObjectLiteralExpression(expr) &&
        expr.properties.length > 0 &&
        expr.properties.every((p) => ts.isPropertyAssignment(p) && isLiteral(p.initializer))
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1
        hits.push(`${relative(process.cwd(), file).replace(/\\/g, '/')}:${line}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

describe('no static inline styles', () => {
  // Parses every candidate .tsx; give it headroom when the full suite shares the CPU.
  it('every all-literal style={{…}} has moved to a class', { timeout: 30_000 }, () => {
    const hits = tsxFiles(SRC).flatMap(staticStyles)
    expect(hits, `Use u-* primitives (primitives.css) or a component class:\n${hits.join('\n')}`).toEqual([])
  })
})
