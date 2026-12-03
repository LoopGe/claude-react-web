#!/usr/bin/env node
// Copy gate for the client tree: no NEW hard-coded user-visible strings.
//
// Why a ratchet and not a rewrite: src/ already carries ~850 English literals
// across ~250 components, and translating them all is a multi-phase migration
// (P1–P4). A gate that fails on all of them would be permanently red, i.e.
// switched off within a week. So this gate counts per FILE and compares against
// a checked-in baseline: existing counts may only go down, and a file that is
// fully migrated must stay at 0. `--update` is the only way to raise a number,
// which makes adding copy to a still-unmigrated file an explicit, reviewable
// diff instead of a silent regression.
//
// What counts as copy:
//   * a JSX text node carrying any letter            <h4>Display defaults</h4>
//   * a copy attribute whose value is a literal      title="Provider"
//     (copy attributes + names ending in Aria/Copy/Description/Heading/Label/
//      Message/Placeholder/Summary/Text/Title/Tooltip, minus `…Key` names,
//      which reference keys instead of holding text)
//
// What does not:
//   * expressions, templates with substitutions, and `t('…')` calls
//   * strings without letters (`—`, `×`, `⌘K`, `100%`)
//   * a whole-string match against a non-translatable token list
//   * src/i18n/** (the runtime), test files, and type stubs
//
// One structural rule rides along: a component may not import the dictionary
// tables directly. Rendering must go through `useT` so a key cannot skip the
// active-locale binding and pin itself to English.
//
// Usage:
//   node scripts/verify-i18n-copy.mjs                  check against the baseline
//   node scripts/verify-i18n-copy.mjs --update         rewrite the baseline
//   node scripts/verify-i18n-copy.mjs --root <dir> --baseline <file>
//
// Exit codes: 0 clean, 1 violations, 2 usage error.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const here = dirname(fileURLToPath(import.meta.url))

/** Attributes that hold user-visible text. Explicit list first (it is what
 *  reviewers grep for), suffix rule second (it is what keeps the list from
 *  having to be extended for every new `…Label` prop). */
const COPY_ATTRIBUTES = new Set([
  'alt',
  'aria-description',
  'aria-label',
  'aria-placeholder',
  'aria-roledescription',
  'aria-valuetext',
  'confirmLabel',
  'description',
  'emptyLabel',
  'hint',
  'label',
  'placeholder',
  'title',
  'tooltip',
])

const COPY_ATTRIBUTE_SUFFIX = /(?:Aria|Copy|Description|Heading|Hint|Label|Message|Placeholder|Summary|Text|Title|Tooltip)$/

/** Names that end in a copy suffix but hold a dictionary key, not copy. */
const KEY_ATTRIBUTE_SUFFIX = /(?:Key|Id)$/

/** Whole-string values that are product/protocol nouns, not translated text.
 *  Only an exact match is excused — "API key" is still copy. */
const NON_TRANSLATABLE = new Set([
  'API',
  'CLI',
  'CRW',
  'Git',
  'GPT',
  'HTML',
  'HTTP',
  'JSON',
  'MCP',
  'OK',
  'PDF',
  'PNG',
  'SSE',
  'SVG',
  'Token',
  'URL',
  'User',
])

const LETTER = /\p{L}/u

/** Directories/files under the scanned root that this gate does not own. */
const SKIP_PATH = [/(^|\/)i18n\//, /\.test\.tsx$/, /\.d\.tsx?$/]

const DICTIONARY_IMPORT = /from ['"][^'"]*shared\/i18n\/(dictionaries|runtime)['"]/

function walkTsx(root, out = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const path = join(root, entry.name)
    if (entry.isDirectory()) walkTsx(path, out)
    else if (entry.name.endsWith('.tsx')) out.push(path)
  }
  return out
}

function isCopyAttribute(name) {
  if (KEY_ATTRIBUTE_SUFFIX.test(name)) return false
  return COPY_ATTRIBUTES.has(name) || COPY_ATTRIBUTE_SUFFIX.test(name)
}

/** A literal that is actual copy: it has a letter and is not a bare
 *  product/protocol noun. */
function isCopyText(text) {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  if (!trimmed) return false
  if (!LETTER.test(trimmed)) return false
  return !NON_TRANSLATABLE.has(trimmed)
}

/** Literal text of an attribute initializer, or null when it is dynamic. */
function literalText(init) {
  if (!init) return null
  if (ts.isStringLiteral(init)) return init.text
  if (ts.isJsxExpression(init) && init.expression && ts.isNoSubstitutionTemplateLiteral(init.expression)) {
    return init.expression.text
  }
  return null
}

/** Count user-visible literals in one file. Returns the offending lines so a
 *  failure points at the exact place instead of just a number. */
export function findCopyLiterals(source, fileName = 'file.tsx') {
  const scriptKind = ts.ScriptKind.TSX
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind)
  const found = []
  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1

  const visit = (node) => {
    if (ts.isJsxText(node)) {
      if (isCopyText(node.text)) {
        found.push({ line: lineOf(node), text: node.text.replace(/\s+/g, ' ').trim(), kind: 'jsx-text' })
      }
    } else if (ts.isJsxAttribute(node)) {
      const name = node.name.getText(sourceFile)
      if (isCopyAttribute(name)) {
        const text = literalText(node.initializer)
        if (text !== null && isCopyText(text)) found.push({ line: lineOf(node), text, kind: `attr:${name}` })
      }
    } else if (ts.isPropertyAssignment(node)) {
      // Menu / tab / radio data tables carry their copy in object literals
      // (`{ label: 'Restart' }`), not in JSX — the same rule must apply or a
      // "migrated" menu keeps rendering English.
      const name = node.name.getText(sourceFile).replace(/^['"]|['"]$/g, '')
      if (isCopyAttribute(name)) {
        const text = literalText(node.initializer)
        if (text !== null && isCopyText(text)) found.push({ line: lineOf(node), text, kind: `prop:${name}` })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return found
}

/** A component reaching into the dictionary tables bypasses the active locale. */
export function findDirectDictionaryImports(source, fileName = 'file.tsx') {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (DICTIONARY_IMPORT.test(`from '${node.moduleSpecifier.text}'`)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        found.push({ line, text: node.moduleSpecifier.text, kind: 'dictionary-import' })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

/** Scan a root and return per-file counts plus the offending locations. */
export function scanTree(root) {
  const counts = {}
  const details = {}
  const dictionaryImports = []
  for (const path of walkTsx(root)) {
    const rel = relative(root, path).split('\\').join('/')
    if (SKIP_PATH.some((pattern) => pattern.test(`/${rel}`))) continue
    const source = readFileSync(path, 'utf8')
    const literals = findCopyLiterals(source, rel)
    if (literals.length > 0) {
      counts[rel] = literals.length
      details[rel] = literals
    }
    const imports = findDirectDictionaryImports(source, rel)
    if (imports.length > 0) dictionaryImports.push({ file: rel, ...imports[0] })
  }
  return { counts, details, dictionaryImports }
}

export function compareToBaseline(counts, baseline) {
  const problems = []
  const baseFiles = baseline.files ?? {}
  for (const [file, count] of Object.entries(counts)) {
    const allowed = baseFiles[file] ?? 0
    if (count > allowed) problems.push({ file, count, allowed })
  }
  return problems
}

function readBaseline(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`baseline not found: ${path} (run with --update to create it)`)
    }
    throw err
  }
}

function serializeBaseline(counts) {
  const files = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)))
  const total = Object.values(files).reduce((sum, n) => sum + n, 0)
  return `${JSON.stringify({ total, files }, null, 2)}\n`
}

function parseArgs(argv) {
  const options = {
    root: join(here, '..', 'src'),
    baseline: join(here, 'i18n-copy.baseline.json'),
    update: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--update') options.update = true
    else if (arg === '--root') options.root = resolve(argv[++i] ?? '')
    else if (arg === '--baseline') options.baseline = resolve(argv[++i] ?? '')
    else if (arg === '--help' || arg === '-h') return null
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (err) {
    process.stderr.write(`${err.message}\n`)
    return 2
  }
  if (!options) {
    process.stdout.write('usage: node scripts/verify-i18n-copy.mjs [--update] [--root <dir>] [--baseline <file>]\n')
    return 0
  }
  if (!statSync(options.root, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write(`scan root is not a directory: ${options.root}\n`)
    return 2
  }

  const { counts, details, dictionaryImports } = scanTree(options.root)

  if (options.update) {
    writeFileSync(options.baseline, serializeBaseline(counts))
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
    process.stdout.write(
      `i18n copy gate: baseline written (${total} strings in ${Object.keys(counts).length} files)\n`,
    )
    // A baseline rewrite must not hide the structural rule.
    if (dictionaryImports.length > 0) {
      process.stdout.write(formatDictionaryImports(dictionaryImports))
      return 1
    }
    return 0
  }

  let baseline
  try {
    baseline = readBaseline(options.baseline)
  } catch (err) {
    process.stderr.write(`${err.message}\n`)
    return 2
  }

  const problems = compareToBaseline(counts, baseline)
  if (problems.length === 0 && dictionaryImports.length === 0) {
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
    process.stdout.write(
      `i18n copy gate: OK (${total} known strings in ${Object.keys(counts).length} files; baseline ${baseline.total ?? '?'})\n`,
    )
    return 0
  }

  process.stdout.write('i18n copy gate: FAILED\n')
  for (const problem of problems) {
    process.stdout.write(
      `  ${problem.file}: ${problem.count} hard-coded strings (baseline ${problem.allowed})\n`,
    )
    for (const literal of details[problem.file]) {
      process.stdout.write(`    ${problem.file}:${literal.line}  [${literal.kind}] ${literal.text}\n`)
    }
  }
  if (dictionaryImports.length > 0) process.stdout.write(formatDictionaryImports(dictionaryImports))
  process.stdout.write(
    '\nMove the copy into shared/i18n/dictionaries/<locale>/ and read it through useT();\n' +
      'only raise the baseline (--update) for a file you are deliberately not migrating yet.\n',
  )
  return 1
}

function formatDictionaryImports(entries) {
  const lines = ['', "  components must use useT('<ns>') instead of importing dictionaries:"]
  for (const entry of entries) lines.push(`    ${entry.file}:${entry.line}  ${entry.text}`)
  return `${lines.join('\n')}\n`
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
