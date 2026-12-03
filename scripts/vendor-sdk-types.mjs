// One-shot extraction tool for the native-only plan Phase 2 (route a — host
// type internalization). Vendors the consumed @anthropic-ai/claude-agent-sdk
// type surface AND the @anthropic-ai/sdk API types it embeds into
// shared/sdk-shapes/, verbatim (JSDoc included), so the host stops importing
// either package. Re-run only to diff provenance against a new SDK pin — the
// vendored shapes are the app's own wire format from here on (route b of the
// removal plan eventually dissolves them into the neutral vocabulary).
//
// NOTE (Phase 4): the agent SDK is no longer a dependency. Re-running this
// tool requires a temporary install first:
//   npm i --no-save @anthropic-ai/claude-agent-sdk@<pin> @anthropic-ai/sdk@<pin>
// The vendored shared/sdk-shapes/ files are the sole source of truth meanwhile.
//
// Re-run semantics: the tool OVERWRITES shared/sdk-shapes (review the git
// diff afterwards — a hand-edited shape is a wire-format decision, not
// extraction noise); --dry-run reports counts without writing. After writing,
// a tsc self-check compiles the emitted files: any extraction hole (an
// unresolved namespace member, a dropped import, a collision) fails LOUDLY
// here instead of shipping broken shapes. Known cosmetic limitation: the
// namespace-qualifier rewrite is a text regex, so a JSDoc example mentioning
// Ns.Member is rewritten too (comments do not affect the compiled shapes).
//
// Mechanism: parse the SDK .d.ts, BFS the transitive closure of type-position
// references from the host-consumed seed names, resolve cross-file imports
// inside the API package, and emit two buckets (agent-sdk.ts / api-messages.ts)
// plus a barrel. External imports (MCP SDK, zod, node builtins) are preserved
// as type-only imports; nothing else is added.

import ts from 'typescript'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SDK_PKG = '@anthropic-ai/claude-agent-sdk'
const API_PKG = '@anthropic-ai/sdk'
const sdkDts = join(repoRoot, 'node_modules', SDK_PKG, 'sdk.d.ts')
const sdkVersion = JSON.parse(readFileSync(join(repoRoot, 'node_modules', SDK_PKG, 'package.json'), 'utf8')).version
const apiVersion = JSON.parse(readFileSync(join(repoRoot, 'node_modules', API_PKG, 'package.json'), 'utf8')).version

// The host-consumed surface (enumerated from host imports — production and
// test — across server/, shared/, src/ and desktop/ at extraction time).
const SEEDS = [
  'AgentDefinition', 'CanUseTool', 'EffortLevel', 'ElicitationResult', 'FastModeState',
  'McpHttpServerConfig', 'McpServerConfig', 'McpSSEServerConfig', 'McpStdioServerConfig',
  'McpSetServersResult', 'OnElicitation', 'OnUserDialog', 'Options', 'PermissionMode',
  'PermissionResult', 'PermissionUpdate', 'SDKMessage', 'SDKUserMessage', 'Settings',
  'SlashCommand', 'SpawnOptions', 'SpawnedProcess', 'UserDialogResult',
]

/** Parsed declaration universe of one .d.ts file. */
const files = new Map()
function loadFile(abs) {
  const key = resolve(abs)
  if (files.has(key)) return files.get(key)
  const text = readFileSync(key, 'utf8')
  const sf = ts.createSourceFile(key, text, ts.ScriptTarget.Latest, true)
  const decls = new Map()
  const consts = new Map() // ambient const (zod schemas etc.) -> VariableStatement
  const namespaces = new Map() // declaration-space namespace merged with a type
  const imports = new Map() // local name -> { specifier, namespace? }
  const reexports = new Map() // exported name -> specifier
  const starReexports = [] // `export * from '...'` specifiers
  for (const stmt of sf.statements) {
    if ((ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isEnumDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
      decls.set(stmt.name.text, stmt)
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) consts.set(d.name.text, stmt)
      }
    } else if (ts.isModuleDeclaration(stmt) && stmt.name && ts.isIdentifier(stmt.name) && stmt.body) {
      namespaces.set(stmt.name.text, stmt)
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const spec = stmt.moduleSpecifier.text
      const clause = stmt.importClause
      if (clause.name) imports.set(clause.name.text, { specifier: spec })
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          imports.set(clause.namedBindings.name.text, { specifier: spec, namespace: true })
        } else {
          for (const el of clause.namedBindings.elements) {
            imports.set(el.name.text, { specifier: spec, imported: el.propertyName?.text ?? el.name.text })
          }
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) {
      const spec = stmt.moduleSpecifier.text
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          reexports.set(el.name.text, { specifier: spec, imported: el.propertyName?.text ?? el.name.text })
        }
      } else if (!stmt.exportClause) {
        starReexports.push(spec)
      }
    }
  }
  const entry = { sf, decls, consts, namespaces, imports, reexports, starReexports }
  files.set(key, entry)
  return entry
}

/** Resolve a module specifier from a source file to a .d.ts path, or null for externals. */
function resolveSpec(spec, fromFile) {
  if (spec.startsWith('.')) {
    const base = resolve(dirname(fromFile), spec).replace(/\.m?js$/, '')
    for (const cand of [base + '.d.ts', join(base, 'index.d.ts')]) {
      if (existsSync(cand)) return cand
    }
    return null
  }
  if (spec.startsWith(API_PKG + '/') || spec === API_PKG) {
    const sub = spec === API_PKG ? '' : spec.slice(API_PKG.length + 1)
    const base = join(repoRoot, 'node_modules', API_PKG, sub).replace(/\.m?js$/, '')
    for (const cand of [base + '.d.ts', join(base, 'index.d.ts')]) {
      if (existsSync(cand)) return cand
    }
    return null
  }
  return null // external: MCP SDK, zod, node builtins — kept as imports
}

/** Type-position references inside a node (internal closure + external usage). */
function referencesOf(node) {
  const names = new Set()
  const visit = (n) => {
    const dotted = (t) => {
      const parts = []
      while (ts.isQualifiedName(t)) { parts.unshift(t.right.text); t = t.left }
      if (ts.isIdentifier(t)) { parts.unshift(t.text); return parts.join('.') }
      return null
    }
    if (ts.isTypeReferenceNode(n)) {
      const d = dotted(n.typeName)
      if (d) names.add(d)
    } else if (ts.isTypeQueryNode(n)) {
      const d = dotted(n.exprName)
      if (d && !d.includes('.')) names.add(d)
    } else if (ts.isExpressionWithTypeArguments(n)) {
      const d = dotted(n.expression)
      if (d) names.add(d)
    } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) {
      names.add({ importType: n.argument.literal.text, qualifier: n.qualifier && ts.isIdentifier(n.qualifier) ? n.qualifier.text : null })
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return names
}

// BFS extraction. `included` entries: { name, node, file, bucket }.
const included = []
const seen = new Set()
const externalNeeds = new Map() // specifier -> Set of LOCAL names (or '*' namespace)
const externalAliases = new Map() // `${specifier}#${local}` -> imported name
const externalNs = new Map() // specifier -> namespace local name
const queue = SEEDS.map((name) => ({ name, file: sdkDts }))

while (queue.length) {
  const { name, file } = queue.shift()
  const key = file + '#' + name
  if (seen.has(key)) continue
  seen.add(key)
  const uni = loadFile(file)
  const bucket = file.startsWith(join(repoRoot, 'node_modules', API_PKG)) ? 'api' : 'agent'
  const decl = uni.decls.get(name) ?? uni.consts.get(name)
  if (decl) {
    included.push({ name, node: decl, file, bucket })
    // A declaration-space namespace merged with the type ships with it.
    const ns = uni.namespaces.get(name)
    const nodes = ns ? [decl, ns] : [decl]
    if (ns) included.push({ name, node: ns, file, bucket, ns: true })
    for (const ref of nodes.flatMap((n) => [...referencesOf(n)])) {
      if (typeof ref !== 'string') {
        // import('...').X type — resolve and enqueue
        const target = resolveSpec(ref.importType, file)
        if (target && ref.qualifier) queue.push({ name: ref.qualifier, file: target })
        continue
      }
      if (ref.includes('.')) {
        // Namespace-qualified reference (Ns.Member, or deeper).
        const parts = ref.split('.')
        const ns = parts[0]
        const member = parts[1]
        const nsImp = uni.imports.get(ns)
        if (nsImp?.namespace && parts.length > 2) {
          // Deep chain through a namespace import: external packages keep the
          // full chain verbatim (z.core.$strip); internal ones are unsupported.
          const target = resolveSpec(nsImp.specifier, file)
          if (target) throw new Error(`unsupported deep qualified reference: ${ref} (in ${file})`)
          const set = externalNeeds.get(nsImp.specifier) ?? new Set()
          set.add('*')
          externalNeeds.set(nsImp.specifier, set)
          externalNs.set(nsImp.specifier, ns)
          continue
        }
        if (parts.length > 2) throw new Error(`unsupported deep qualified reference: ${ref} (in ${file})`)
        if (uni.namespaces.has(ns)) {
          // A merged type's namespace ships with it — but a RE-EXPORT namespace
          // (namespace body of export-froms) must still resolve its members.
          const nsNode = uni.namespaces.get(ns)
          if (nsNode.body && ts.isModuleBlock(nsNode.body)) {
            for (const stmt of nsNode.body.statements) {
              if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
                for (const el of stmt.exportClause.elements) {
                  if (el.name.text !== member) continue
                  const target = resolveSpec(stmt.moduleSpecifier.text, file)
                  if (target) queue.push({ name: el.propertyName?.text ?? member, file: target })
                }
              }
            }
          }
          continue
        }
        const imp = uni.imports.get(ns)
        if (imp?.namespace) {
          const target = resolveSpec(imp.specifier, file)
          if (target) queue.push({ name: member, file: target })
          else {
            const set = externalNeeds.get(imp.specifier) ?? new Set()
            set.add('*')
            externalNeeds.set(imp.specifier, set)
            externalNs.set(imp.specifier, ns)
          }
        }
        continue
      }
      // (qualified references handled above)
      if (uni.decls.has(ref) || uni.consts.has(ref)) {
        queue.push({ name: ref, file })
      } else if (uni.imports.has(ref) || uni.reexports.has(ref)) {
        const imp = uni.imports.get(ref) ?? uni.reexports.get(ref)
        const target = resolveSpec(imp.specifier, file)
        if (target) {
          queue.push({ name: imp.imported ?? ref, file: target })
        } else {
          const set = externalNeeds.get(imp.specifier) ?? new Set()
          set.add(imp.namespace ? '*' : ref)
          if (!imp.namespace && imp.imported && imp.imported !== ref) externalAliases.set(`${imp.specifier}#${ref}`, imp.imported)
          externalNeeds.set(imp.specifier, set)
        }
      }
      // else: generic parameter / local / builtin — not a top-level reference
    }
    continue
  }
  // Not a declaration here: follow import/re-export chains.
  const imp = uni.imports.get(name) ?? uni.reexports.get(name)
  if (imp) {
    const target = resolveSpec(imp.specifier, file)
    if (target) {
      queue.push({ name: imp.imported ?? name, file: target })
    } else {
      const set = externalNeeds.get(imp.specifier) ?? new Set()
      set.add(imp.namespace ? '*' : name)
      if (imp.namespace) externalNs.set(imp.specifier, name)
      if (!imp.namespace && imp.imported && imp.imported !== name) externalAliases.set(`${imp.specifier}#${name}`, imp.imported)
      externalNeeds.set(imp.specifier, set)
    }
    continue
  }
  // `export * from` chains: retry the name in each star target.
  if (uni.starReexports.length) {
    for (const spec of uni.starReexports) {
      const target = resolveSpec(spec, file)
      if (target) queue.push({ name, file: target })
    }
    continue
  }
  throw new Error(`unresolved type reference: ${name} (from ${file})`)
}

// Cross-bucket references: agent types naming api types become a local import.
const apiNames = new Set(included.filter((e) => e.bucket === 'api').map((e) => e.name))
const agentNeedsApi = new Set()
for (const e of included) {
  if (e.bucket !== 'agent') continue
  for (const ref of referencesOf(e.node)) {
    if (typeof ref === 'string' && apiNames.has(ref) && !loadFile(e.file).decls.has(ref)) agentNeedsApi.add(ref)
  }
}

function emit(bucket, entries, extraImport) {
  const lines = []
  const bucketNames = new Set(entries.map((e) => e.name))
  // Duplicate bare names across source files would collide in the flat bucket.
  const byName = new Map()
  for (const e of entries) {
    const prev = byName.get(e.name)
    if (prev && prev.file !== e.file && !e.ns) throw new Error(`bucket ${bucket}: duplicate type name ${e.name} (${prev.file} vs ${e.file})`)
    if (!e.ns) byName.set(e.name, e)
  }
  // Names referenced by this bucket (computed once, not per specifier).
  const used = new Set()
  for (const e of entries) {
    for (const ref of referencesOf(e.node)) {
      if (typeof ref === 'string') used.add(ref)
    }
  }
  for (const [spec, names] of externalNeeds) {
    const nsLocal = externalNs.get(spec)
    const nsUsed = nsLocal && [...used].some((r) => r.startsWith(nsLocal + '.'))
    if (nsUsed) lines.push(`import type * as ${nsLocal} from '${spec}'`)
    const named = [...names].filter((n) => n !== '*' && used.has(n))
    if (named.length) {
      const parts = named.sort().map((n) => {
        const imported = externalAliases.get(`${spec}#${n}`)
        return imported && imported !== n ? `${imported} as ${n}` : n
      })
      lines.push(`import type { ${parts.join(', ')} } from '${spec}'`)
    }
  }
  if (extraImport) lines.push(extraImport)
  lines.push('')
  const emittedNodes = new Set()
  for (const e of entries) {
    if (emittedNodes.has(e.node)) continue
    emittedNodes.add(e.node)
    let text = e.node.getFullText().trim()
    // Only type aliases/interfaces lose `declare`; value declarations (const,
    // enum, class) and ambient namespaces KEEP it — stripping would emit
    // invalid initializers or runtime code on a future re-run.
    if (ts.isTypeAliasDeclaration(e.node) || ts.isInterfaceDeclaration(e.node)) {
      text = text.replace(/export declare /g, 'export ')
    }
    // Namespace-import-qualified references (Ns.Member) become bare members:
    // the member is vendored into the same flat bucket.
    const uni = loadFile(e.file)
    for (const [local, imp] of uni.imports) {
      if (!imp.namespace) continue
      text = text.replace(new RegExp(`\\b${local}\\.(\\w+)`, 'g'), (m, member) =>
        bucketNames.has(member) ? member : m)
    }
    lines.push(text, '')
  }
  return lines.join('\n')
}

const agentEntries = included.filter((e) => e.bucket === 'agent')
const apiEntries = included.filter((e) => e.bucket === 'api')
// The barrel re-exports both buckets with `export type *` — a cross-bucket
// name collision would be silently excluded from it. Fail loud instead.
const agentNames = new Set(agentEntries.map((e) => e.name))
const collisions = apiEntries.filter((e) => agentNames.has(e.name)).map((e) => e.name)
if (collisions.length) throw new Error(`cross-bucket name collisions (barrel would drop them): ${[...new Set(collisions)].join(', ')}`)
const outDir = join(repoRoot, 'shared', 'sdk-shapes')
if (process.argv.includes('--dry-run')) {
  console.log(`[dry-run] agent types: ${agentEntries.length}, api types: ${apiEntries.length}, no collisions`)
  process.exit(0)
}
mkdirSync(outDir, { recursive: true })

const header = (pkg, ver, src) => `// VENDORED type surface — provenance: ${pkg}@${ver} (${src}).
// Extracted verbatim by scripts/vendor-sdk-types.mjs (native-only plan Phase 2,
// route a). These shapes are the app's own wire format now: do NOT re-sync
// casually; a shape change is a wire-format decision. The agent SDK package
// was removed in Phase 4 — these vendored shapes are the sole source of truth.`

const apiSorted = apiEntries.sort((a, b) => a.file.localeCompare(b.file) || a.node.pos - b.node.pos)
const agentSorted = agentEntries.sort((a, b) => a.node.pos - b.node.pos)

writeFileSync(join(outDir, 'api-messages.ts'),
  header(API_PKG, apiVersion, 'resources type declarations') + '\n\n' +
  emit('api', apiSorted, null))
let agentText = emit('agent', agentSorted, agentNeedsApi.size ? `import type { ${[...agentNeedsApi].sort().join(', ')} } from './api-messages.js'` : null)
// The ONE documented normalization: the SDK d.ts was generated against an
// older zod4 exposing z.ZodPreprocess<Inner>; the installed zod models
// preprocess as ZodPipe<ZodTransform, Inner> — identical OUTPUT inference,
// which is all SandboxSettings (the sole consumer) reads.
if (agentText.includes('z.ZodPreprocess')) {
  agentText = agentText.split('z.ZodPreprocess').join('ZodPreprocess')
  const alias = [
    '// Normalization (installed zod): the SDK d.ts\'s z.ZodPreprocess<Inner, U> is',
    '// ZodPipe<ZodTransform, Inner> here — identical output inference (the second',
    '// parameter is the old preprocess input hint, irrelevant to output).',
    'type ZodPreprocess<T extends z.core.$ZodType, _U = unknown> = z.ZodPipe<z.ZodTransform<unknown, unknown>, T>',
    '',
  ].join('\n')
  const lines = agentText.split('\n')
  let lastImport = -1
  for (let i = 0; i < lines.length; i++) if (lines[i].startsWith('import ')) lastImport = i
  lines.splice(lastImport + 1, 0, '', alias)
  agentText = lines.join('\n')
}
writeFileSync(join(outDir, 'agent-sdk.ts'),
  header(SDK_PKG, sdkVersion, 'sdk.d.ts') + '\n\n' + agentText)
writeFileSync(join(outDir, 'index.ts'),
  `// Barrel for the vendored host wire-format shapes (see each module's\n// provenance header). Consumers import types from here.\nexport type * from './agent-sdk.js'\nexport type * from './api-messages.js'\n`)

console.log(`agent types: ${agentSorted.length}, api types: ${apiSorted.length}`)
console.log('external imports:', [...externalNeeds.keys()].join(', '))
console.log('agent -> api:', [...agentNeedsApi].sort().join(', '))

// Self-check: compile the emitted files standalone. Any unresolved reference
// the extraction missed fails here, loudly, before the shapes are trusted.
const program = ts.createProgram({
  rootNames: [join(outDir, 'index.ts'), join(outDir, 'agent-sdk.ts'), join(outDir, 'api-messages.ts')],
  options: {
    noEmit: true, strict: true, skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  },
})
const diags = ts.getPreEmitDiagnostics(program)
if (diags.length) {
  const fmt = ts.formatDiagnosticsWithColorAndContext(diags, {
    getCanonicalFileName: (f) => f,
    getCurrentDirectory: () => repoRoot,
    getNewLine: () => '\n',
  })
  console.error(fmt)
  throw new Error(`vendored output failed the tsc self-check (${diags.length} diagnostics)`)
}
console.log('tsc self-check: OK')
