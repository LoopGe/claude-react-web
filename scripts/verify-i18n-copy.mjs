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
// What counts as copy (in BOTH .tsx and .ts):
//   * a JSX text node carrying any letter            <h4>Display defaults</h4>
//   * a copy-named value that renders text:
//       - JSX attribute                               title="Provider"
//       - object property                             { label: 'Restart' }
//       - variable declaration                        const statusText = 'Live'
//       - function return                             statusLabel() { return 'Live' }
//       - parameter default                           cancelLabel = 'Cancel'
//     A "copy name" is the attribute set below plus names ending in
//     Aria/Copy/Description/Heading/Hint/Label/Message/Placeholder/Summary/
//     Text/Title/Tooltip, minus `…Key`/`…Id` names (which hold keys, not copy).
//   * a rendered expression in one of those positions: string/template literal,
//     conditional branch, `||`/`??` fallback, or `+` concatenation. Dynamic
//     text assembled outside a copy-named position (`<span>{status}</span>`)
//     is not counted — the string has to be identifiable at the call site.
//   * string arguments to known copy sinks: toast.* / alert / confirm / prompt,
//     error/notice/status setters, and the label helpers named in COPY_CALL.
//
// What does not:
//   * className/style/id/key and other machine-facing attributes
//   * code/JSON/shell/URL/path placeholders (`{"field": "value"}`,
//     `Bash(npm test)`, `https://…`, `/sessions/:id`)
//   * strings without letters (`—`, `×`, `⌘K`, `100%`)
//   * a whole-string match against a non-translatable token list
//   * src/i18n/** (the runtime), tests/test utilities, type stubs, and the
//     deliberate non-copy constant modules (settings-copy/setup-copy)
//   * pure state machinery (session-store/, client-debug/) whose strings are
//     diagnostics, not interface copy
//
// Still out of scope: thrown/custom Error messages and text stored in
// data-shaped fields with non-copy names. Extend COPY_CALL / isCopyName when a
// new UI sink appears; do not widen to every string literal.
//
// One structural rule rides along: a component may not import the dictionary
// tables directly. Rendering must go through `useT` so a key cannot skip the
// active-locale binding and pin itself to English. The ambient translator
// (`i18n/ambient`) is the single documented exception, for React surfaces
// above LocaleProvider; only `error-capture-boundary.tsx` may import it.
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
  'body',
  'confirmLabel',
  'description',
  'emptyLabel',
  'heading',
  'hint',
  'label',
  'message',
  'placeholder',
  'summary',
  'text',
  'title',
  'tooltip',
])

const COPY_ATTRIBUTE_SUFFIX = /(?:Aria|Copy|Description|Heading|Hint|Label|Message|Placeholder|Summary|Text|Title|Tooltip)$/

/** Names that end in a copy suffix but hold a dictionary key, not copy. */
const KEY_ATTRIBUTE_SUFFIX = /(?:Key|Id)$/

/** Whole-string values that are product/protocol nouns or drawn glyph marks,
 *  not translated text. Only an exact match is excused — "API key" is still
 *  copy. */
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
  // Keyboard keys are named the same in every locale.
  'Alt',
  'Backspace',
  'Cmd',
  'Ctrl',
  'Enter',
  'Esc',
  'Escape',
  'Meta',
  'Shift',
  'Tab',
  // Product names are the same in every locale.
  'Claude Code',
  'Claude Web',
  'claude-react-web',
  // Third-party product names and stream names.
  'GitHub',
  'stderr',
  // Example directory name in the marketplace subfolder placeholder.
  'plugins',
  // Drawn mark inside the Markdown file glyph (SVG <text>, not prose).
  'M↓',
])

/** Values that are syntax, not prose. A copy-named slot may legitimately hold
 *  a JSON example, a shell command, a permission-rule grammar or a route;
 *  counting those would make a fully migrated file unable to reach 0. */
const CODE_LIKE =
  /^(?:[{[<]|\/|\.{1,2}\/|~|\$|#|@|--?[\w]|[\w-]+\(|[a-z][a-z0-9+.-]*:\/\/|(?:npx|npm|pnpm|yarn)\b)/i

const LETTER = /\p{L}/u

/** Calls whose arguments are rendered copy. `toast.show` is special-cased
 *  below because its first argument is the toast kind, not the message. */
const COPY_CALL = /^(?:set(?:Error|Err|Notice|Message|BulkProgress|JsonError)|notify|notifyWithActions|refuse|runOp|askThenRun|commitWithRollback|checkbox|label|tooltip)$/

/** Directories/files under the scanned root that this gate does not own. */
const SKIP_PATH = [
  /(?:^|\/)i18n\//,
  /\.test\.(?:ts|tsx)$/,
  /\.d\.tsx?$/,
  /(?:^|\/)test-utils\//,
  /(?:^|\/)test\//,
  // Pure state/replay diagnostics — not interface chrome.
  /(?:^|\/)session-store\//,
  // Crash diagnostics recorded by the module-level error listeners; browser-
  // supplied messages are data for the crash card, not interface copy.
  /(?:^|\/)error-capture\.ts$/,
  // Dev-only inspector surface.
  /(?:^|\/)client-debug\//,
  // Deliberately non-copy literals (product/file/grammar examples).
  /(?:^|\/)components\/settings\/settings-copy\.ts$/,
  /(?:^|\/)components\/setup-copy\.ts$/,
]

const DICTIONARY_IMPORT = /from ['"][^'"]*shared\/i18n\/(dictionaries|runtime)['"]/

/** The ambient translator bypasses React context by design; only a surface
 *  that renders ABOVE LocaleProvider may use it. */
const AMBIENT_IMPORT = /(?:^|\/)i18n\/ambient(?:\.js)?$/
const AMBIENT_IMPORT_ALLOWED = new Set(['error-capture-boundary.tsx'])

const scriptKindOf = (fileName) => (fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

function walkSources(root, out = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const path = join(root, entry.name)
    if (entry.isDirectory()) walkSources(path, out)
    else if (entry.name.endsWith('.tsx') || (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts'))) {
      out.push(path)
    }
  }
  return out
}

/** SCREAMING_SNAKE label tables (`KIND_LABEL`, `SERVER_LABELS`) hold the
 *  same copy as their camelCase prop counterparts. */
const SCREAMING_COPY_SUFFIX = /(?:LABELS?|TEXTS?|MESSAGES?|TITLES?|HINTS?|DESCRIPTIONS?|SUMMARIES|HEADINGS?|PLACEHOLDERS?|TOOLTIPS?)$/

/** True for a name that holds rendered text: attributes, properties,
 *  variables, returns and parameter defaults all use the same vocabulary. */
function isCopyName(name) {
  if (KEY_ATTRIBUTE_SUFFIX.test(name) || /_(?:KEY|ID)$/.test(name)) return false
  if (COPY_ATTRIBUTES.has(name) || COPY_ATTRIBUTE_SUFFIX.test(name)) return true
  return /^[A-Z0-9_]+$/.test(name) && SCREAMING_COPY_SUFFIX.test(name)
}

/** A literal that is actual copy: it has a letter, is not a bare
 *  product/protocol noun, and is not a code-shaped example. */
function isCopyText(text) {
  const trimmed = text.replace(/\s+/g, ' ').trim()
  if (!trimmed) return false
  if (!LETTER.test(trimmed)) return false
  if (NON_TRANSLATABLE.has(trimmed)) return false
  // Single uppercase letters are keycaps; combos (`Alt+N`, `Ctrl+K`) are
  // chords. Both read the same in every locale.
  if (/^\p{Lu}$/u.test(trimmed)) return false
  if (/^[A-Za-z0-9]+(?:\+[A-Za-z0-9]+)+$/.test(trimmed)) return false
  // A dictionary key is not copy — label maps often hold keys, not text.
  if (/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$/.test(trimmed)) return false
  return !CODE_LIKE.test(trimmed)
}

/** Strip wrappers that do not change what the expression renders. */
function unwrapExpression(node) {
  let current = node
  while (current) {
    if (ts.isJsxExpression(current) && current.expression) {
      current = current.expression
    } else if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression
    } else {
      break
    }
  }
  return current
}

/** Copy strings a single rendered expression can produce. Conditional
 *  branches, template substitutions, `+` concatenation and `||`/`??`
 *  fallbacks are all rendered text, so a literal hidden in any branch is
 *  still a literal. */
function copyTextsOf(expression, out = []) {
  const node = unwrapExpression(expression)
  if (!node) return out
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    if (isCopyText(node.text)) out.push({ node, text: node.text })
  } else if (ts.isTemplateExpression(node)) {
    const text = node.head.text + node.templateSpans.map((span) => ` ${span.literal.text}`).join('')
    if (isCopyText(text)) out.push({ node, text })
  } else if (ts.isConditionalExpression(node)) {
    copyTextsOf(node.whenTrue, out)
    copyTextsOf(node.whenFalse, out)
  } else if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.PlusToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    copyTextsOf(node.left, out)
    copyTextsOf(node.right, out)
  }
  return out
}

/** Arguments of a call that render copy, or null when the callee is not a
 *  known copy sink. `toast.show(kind, message, …)` skips the kind; a bare
 *  `toast('error', message)` (optional-call form) does the same. */
function copyCallArguments(callee, node) {
  const args = node.arguments ?? []
  if (/^toast\.(?:error|success|info|warning)$/.test(callee)) return args.slice(0, 1)
  if (/^toast(?:\.show)?$/.test(callee)) return args.slice(1, 2)
  if (/^(?:alert|confirm|prompt)$/.test(callee)) return args.slice(0, 1)
  if (COPY_CALL.test(callee)) return args
  return null
}

/** Count user-visible literals in one file. Returns the offending lines so a
 *  failure points at the exact place instead of just a number. */
export function findCopyLiterals(source, fileName = 'file.tsx') {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindOf(fileName))
  const found = []
  const seen = new Set()
  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1

  const add = (node, text, kind) => {
    const start = node.getStart(sourceFile)
    if (seen.has(start)) return
    seen.add(start)
    found.push({ line: lineOf(node), text: text.replace(/\s+/g, ' ').trim(), kind })
  }
  const addExpression = (expression, kind) => {
    for (const item of copyTextsOf(expression)) add(item.node, item.text, kind)
  }

  const visit = (node, fnName) => {
    if (ts.isJsxText(node)) {
      if (isCopyText(node.text)) add(node, node.text, 'jsx-text')
    } else if (ts.isJsxAttribute(node)) {
      const name = node.name.getText(sourceFile)
      if (isCopyName(name)) addExpression(node.initializer, `attr:${name}`)
    } else if (ts.isJsxExpression(node)) {
      // Attribute initializers were handled above; this is a child expression.
      if (!(ts.isJsxAttribute(node.parent) && node.parent.initializer === node)) {
        addExpression(node.expression, 'child')
      }
    } else if (ts.isPropertyAssignment(node)) {
      // Menu / tab / radio data tables carry their copy in object literals
      // (`{ label: 'Restart' }`), not in JSX — the same rule must apply or a
      // "migrated" menu keeps rendering English.
      const name = node.name.getText(sourceFile).replace(/^['"]|['"]$/g, '')
      if (isCopyName(name)) addExpression(node.initializer, `prop:${name}`)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isCopyName(node.name.text)) {
      const initializer = unwrapExpression(node.initializer)
      // A label table (`{ error: 'Error' }`) carries its copy in the values;
      // the keys are ids and are not part of isCopyName's vocabulary.
      if (initializer && ts.isObjectLiteralExpression(initializer)) {
        for (const property of initializer.properties) {
          if (!ts.isPropertyAssignment(property)) continue
          const key = property.name.getText(sourceFile).replace(/^['"]|['"]$/g, '')
          addExpression(property.initializer, `var:${node.name.text}.${key}`)
        }
      } else {
        addExpression(node.initializer, `var:${node.name.text}`)
      }
    } else if (ts.isBindingElement(node) && node.initializer && isCopyName(node.name.getText(sourceFile))) {
      addExpression(node.initializer, `default:${node.name.getText(sourceFile)}`)
    } else if (ts.isReturnStatement(node) && fnName && isCopyName(fnName)) {
      addExpression(node.expression, `return:${fnName}`)
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sourceFile)
      const args = copyCallArguments(callee, node)
      if (args) for (const arg of args) addExpression(arg, `arg:${callee}`)
    } else if (ts.isNewExpression(node)) {
      const callee = node.expression.getText(sourceFile)
      if (callee === 'Notification' && node.arguments) {
        for (const arg of node.arguments) addExpression(arg, `new:${callee}`)
      }
    }

    // A nested callback must not inherit the outer copy-named function: a
    // `return '…'` inside `some(() => …)` is not the outer label's copy.
    let nextFn = fnName
    if (ts.isFunctionDeclaration(node)) nextFn = node.name?.text ?? null
    else if (ts.isMethodDeclaration(node)) nextFn = ts.isIdentifier(node.name) ? node.name.text : null
    else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
        nextFn = node.parent.name.text
      } else if (ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) {
        nextFn = node.parent.name.text
      } else {
        nextFn = null
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextFn))
  }

  visit(sourceFile, null)
  return found
}

/** A component reaching into the dictionary tables bypasses the active locale. */
export function findDirectDictionaryImports(source, fileName = 'file.tsx') {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindOf(fileName))
  const found = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      const dictionary = DICTIONARY_IMPORT.test(`from '${specifier}'`)
      const ambient = AMBIENT_IMPORT.test(specifier) && !AMBIENT_IMPORT_ALLOWED.has(fileName)
      if (dictionary || ambient) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        found.push({ line, text: specifier, kind: dictionary ? 'dictionary-import' : 'ambient-import' })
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
  for (const path of walkSources(root)) {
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
  for (const entry of entries) {
    const hint =
      entry.kind === 'ambient-import'
        ? '  (ambient translation is only for surfaces above LocaleProvider)'
        : ''
    lines.push(`    ${entry.file}:${entry.line}  ${entry.text}${hint}`)
  }
  return `${lines.join('\n')}\n`
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
