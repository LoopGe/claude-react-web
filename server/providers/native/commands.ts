// Builtin slash-command catalog + custom `.claude/commands/*.md` discovery
// for the native provider.
//
// Neutral core module: Node builtins, the neutral shared frontmatter parser
// and name grammar, the scoped logger, the sibling skill-render substitution
// contract, and the neutral plugin-port payload types only. The user root is
// PASSED IN (the host resolves its config dir); nothing here reads host
// config. Discovery mirrors server/skills.ts (readdir, frontmatter,
// containment, project-wins dedupe), but commands are FLAT `.md` files under
// `.claude/commands` — not skill subdirectories — and a command's
// frontmatter is optional metadata, not a validity gate. Plugin commands
// arrive already discovered through the plugin port; the projection here
// qualifies their names and gates them against the slash grammar.

import { promises as fs } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import pkg from '../../../package.json' with { type: 'json' }
import { HOST_PLUGIN_API_VERSION } from '../../../shared/app-plugins/manifest.js'
import {
  CANONICAL_SKILL_NAME,
  CANONICAL_SKILL_NAME_FLAGS,
  CANONICAL_SKILL_NAME_SOURCE,
  MAX_SKILL_BYTES,
  VALID_SKILL_NAME,
  parseSkillFrontmatter,
} from '../../../shared/skills.js'
import { createLogger } from '../../log.js'
import type { ComposedCommand } from '../../../shared/session-contributions/types.js'
import { substituteSkillArguments } from './skill-render.js'

const log = createLogger('native-commands')

/** One row of the native slash-command surface. Builtin rows carry a
 *  host-authored prompt template as `body`; custom rows carry the file body. */
export interface NativeCommand {
  name: string
  description: string
  argumentHint: string
  builtin: boolean
  body?: string
  /** Set on an MCP prompt row (`/mcp__<server>__<prompt>`): the body is not
   *  static — the session resolves it with `prompts/get` on invocation. */
  mcpPrompt?: NativeMcpPromptSpec
}

/** One MCP prompt projected as a command row. */
export interface NativeMcpPromptSpec {
  server: string
  prompt: string
  /** Declared in the server's order: typed arguments map onto it positionally. */
  arguments: Array<{ name: string; required?: boolean }>
}

/** Server names that can form an unambiguous `mcp__<server>__<prompt>` name.
 *  The CLI refuses to list prompts for any other server (its notice tells the
 *  user to rename the server) instead of escaping the name. `__` is the
 *  delimiter, so a name containing it is refused too. */
const MCP_PROMPT_SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/

const COMMAND_NAME_RE = new RegExp('^' + CANONICAL_SKILL_NAME_SOURCE + '$', CANONICAL_SKILL_NAME_FLAGS)

/** Project discovered MCP prompts into command rows. Rows whose composed name
 *  falls outside the canonical slash grammar are dropped — the CLI's own
 *  eligibility gate (`AFt`). */
export function mcpPromptCommandRows(
  prompts: readonly {
    server: string
    name: string
    description?: string
    arguments: Array<{ name: string; required?: boolean }>
  }[],
): NativeCommand[] {
  const rows: NativeCommand[] = []
  for (const prompt of prompts) {
    if (!MCP_PROMPT_SAFE_SEGMENT.test(prompt.server) || prompt.server.includes('__')) continue
    const name = `mcp__${prompt.server}__${prompt.name}`
    if (!COMMAND_NAME_RE.test(name)) continue
    rows.push({
      name,
      description: prompt.description ?? '',
      argumentHint: prompt.arguments.map((argument) => argument.name).join(' '),
      builtin: false,
      mcpPrompt: {
        server: prompt.server,
        prompt: prompt.name,
        arguments: prompt.arguments.map((argument) => ({
          name: argument.name,
          ...(argument.required !== undefined ? { required: argument.required } : {}),
        })),
      },
    })
  }
  return rows
}

/** Map the typed positional text onto the declared argument names and enforce
 *  `required`, with the CLI's exact refusal sentence. */
export function mcpPromptArguments(cmd: NativeCommand, rawArgs: string): Record<string, string> {
  const spec = cmd.mcpPrompt
  if (!spec) throw new Error(`not an MCP prompt command: ${cmd.name}`)
  const trimmed = rawArgs.trim()
  const values = trimmed ? trimmed.split(/\s+/) : []
  const missing = spec.arguments.filter((_, index) => spec.arguments[index]!.required && values[index] === undefined)
  if (missing.length > 0) {
    throw new Error(
      `Missing required argument${missing.length === 1 ? '' : 's'}: ${missing.map((argument) => argument.name).join(', ')}. ` +
        `Usage: /${cmd.name} ${cmd.argumentHint}`,
    )
  }
  const args: Record<string, string> = {}
  for (const [index, argument] of spec.arguments.entries()) {
    const value = values[index]
    if (value !== undefined) args[argument.name] = value
  }
  return args
}

/** `/automation` prompt template: the command is only a template — the model
 *  turns the user's natural-language request into `automation-tools` calls.
 *  The request rides inline via `$ARGUMENTS` (empty request → the model lists
 *  automations), and the tool-missing line covers a session where the
 *  automation-tools server is disabled. */
const AUTOMATION_COMMAND_BODY = [
  "Manage this workspace's automations.",
  '',
  'Request: $ARGUMENTS',
  '',
  'Use the automation-tools MCP tools (`mcp__automation-tools__*`): `create` adds one; `list`, `update`, `runs`, `pause`, `resume`, `run` and `delete` manage them (find ids with `list`).',
  'Triggers: {type:"at", at:"in 10 minutes" | "2026-12-27T09:00", tz?}, {type:"every", every:"1 hour", tz?} or {type:"cron", cron:"0 9 * * 1-5", tz?}; use `cron` for wall-clock schedules and omit `tz` for the host\'s local zone.',
  'A prompt targets this session by default; omit `targetSessionId` and `newSession` unless the user asks for another session or a fresh session each run (`newSession: {}` inherits this session\'s setup).',
  'Runs are unattended: permission requests, questions, plan reviews and plugin approvals are auto-denied, so mention when the task needs a permissive target-session mode.',
  "If the request is empty, list this workspace's automations. If the automation tools are unavailable, tell the user to enable the automation-tools MCP server.",
  'Reply in one line: what changed and when it runs.',
].join('\n')

/** `/create-plugin` prompt template: the Extensions page's Create plugin
 *  entry seeds this command into a fresh session. The model reads the bundled
 *  authoring docs, writes a manifest-v2 plugin under `.crw-plugins/<id>/`,
 *  validates it, and installs through the approval-gated `plugin-dev-tools`
 *  server (manual local-directory install remains the fallback when the tools
 *  are unavailable). */
const CREATE_PLUGIN_COMMAND_BODY = [
  'Create a Claude React Web App Plugin for the request below.',
  '',
  'Request: $ARGUMENTS',
  '',
  'If the request is empty, ask what the plugin should do before writing any files.',
  '',
  'Tooling: when the `plugin-dev-tools` MCP server is available (`mcp__plugin-dev-tools__*`), use it:',
  '- `plugin_dev_docs` without a topic lists the bundled authoring docs. Read `zero-dependency` first (then `readme` and the relevant topic); the other docs\' TypeScript examples import `@claude-react-web/plugin-api`, which is not published — translate those helpers to the dependency-free contract (`ctx.tools.z`, `ctx.tools.defineTool`, plain object exports) instead of importing that package.',
  '- `plugin_dev_validate` checks the directory after writing.',
  '- `plugin_dev_install` validates, asks the user to approve installation and installs the plugin as a dev link; show the user the plugin id, version and declared permissions before calling it, and stop if the user does not approve.',
  '- `plugin_dev_status` shows runtime state (including `lastError`) for iterating after install.',
  '',
  'Write the plugin under `.crw-plugins/<plugin-id>/` in the session working directory:',
  '- `crw-plugin.json` — manifest v2;',
  '- `dist/service.mjs` — pre-built plain ESM (the host never runs npm install or a build for a plugin);',
  '- `README.md` — short usage and install notes.',
  '',
  'Manifest shape (ids are lowercase; plugin `id` is reverse-DNS, tool-server ids are global):',
  '{',
  '  "manifestVersion": 2,',
  '  "id": "com.example.my-plugin",',
  '  "name": "My Plugin",',
  '  "description": "One line describing what the plugin does.",',
  '  "version": "0.1.0",',
  `  "engines": { "claudeReactWeb": "^${pkg.version}", "pluginApi": "^${HOST_PLUGIN_API_VERSION}", "node": ">=20" },`,
  '  "runtime": { "service": "dist/service.mjs" },',
  '  "permissions": [],',
  '  "contributes": {',
  '    "toolServers": [',
  '      { "id": "my-plugin-tools", "title": "My Plugin", "defaultEnabled": true, "requiresCwd": true }',
  '    ]',
  '  }',
  '}',
  '',
  'Runtime contract:',
  '- `dist/service.mjs` is plain ESM with `export default { activate(ctx) { ... } }` (or `export function activate(ctx)`).',
  '- `@claude-react-web/plugin-api` is not published to npm: do not import it and do not add node_modules. Use the host-provided `ctx.tools.z` (zod) and `ctx.tools.defineTool`.',
  '- Register tools with `ctx.tools.register("<serverId>", { tools: [...] })`; the server id must be declared in `contributes.toolServers`. Each tool is `{ name, description, input: { field: ctx.tools.z.string() }, annotations, handler }`.',
  '- A handler receives `(args, call)` and returns `{ content: [{ type: "text", text: "..." }] }`. `call` exposes `sessionId`, `cwd`, `storage`, `config`, `secrets`, `network.fetch`, `ai.request`, `session.send`, `log` and more; `ctx` exposes the same host services plus `ctx.commands.register` and `ctx.effect`.',
  '- Declare only the permissions the code uses in `permissions` (for example `"storage"`, `"ai.request"`, `"messages.selectedText"`, or `{ "permission": "network.fetch", "params": { "hosts": ["api.example.com"] } }`).',
  '- Plugin code runs in-process with host trust: keep it small, dependency-free, and avoid reading files outside the workspace except through host APIs.',
  '',
  'Validate `crw-plugin.json` parses as JSON and `node --check dist/service.mjs` passes. Prefer `plugin_dev_install` when available; never install or enable the plugin without explicit user consent. If `plugin-dev-tools` is unavailable, print the plugin directory path and tell the user to open Extensions → Add plugin → Local directory, select that folder, then enable its tool server. If the request needs a client panel or connector beyond a server-side tool provider, read the relevant bundled docs and build the simplest complete part you can verify, saying what the follow-up would need.',
].join('\n')

/** The builtin slash commands. `/init`, `/review`, `/automation` and
 *  `/create-plugin` are
 *  prompt commands: `/init` and `/review` carry no `$ARGUMENTS` placeholder,
 *  so user arguments ride the shared substitution contract's
 *  `\n\nARGUMENTS: <args>` fallback; `/automation` places the request inline
 *  via `$ARGUMENTS` (see substituteSkillArguments). `/compact` is a CONTROL
 *  ACTION, not a prompt: it carries no body and is intercepted by the session
 *  before command/skill expansion (the host callback triggers in-place
 *  compaction). `/plan` is also a control action (soft planning on/off), with
 *  no body. Reaching expandCommandBody with a bodyless row is a loud
 *  invariant violation. */
export const BUILTIN_COMMANDS: NativeCommand[] = [
  {
    name: 'init',
    description: 'Analyze the codebase and create or improve CLAUDE.md',
    argumentHint: '',
    builtin: true,
    body: [
      'Analyze this codebase and write a CLAUDE.md file at the repository root to guide future Claude Code sessions working here.',
      '',
      'Explore before writing: read the existing documentation (README, any CLAUDE.md), the package and build configuration, and enough of the source tree to understand the layout. Then write CLAUDE.md covering:',
      '',
      '- Commands: install, build, dev, test, lint, typecheck — verified from the actual configuration, not guessed.',
      '- Architecture: the major directories and modules, how they fit together, and the non-obvious design decisions a newcomer would miss.',
      "- Conventions worth knowing: code style, naming, error handling, and anything the tooling enforces.",
      '',
      'If a CLAUDE.md already exists, improve it in place instead of replacing it wholesale. Keep it concise and factual — document only what you verified from the code.',
    ].join('\n'),
  },
  {
    name: 'review',
    description: 'Review the current changes for correctness and security issues',
    argumentHint: '',
    builtin: true,
    body: [
      'Review the current changes in this repository.',
      '',
      'Start with git status and git diff (staged and unstaged) to see what changed; if the working tree is clean, review the most recent commit instead. Read the surrounding code of each changed file so the review understands context, not just the diff.',
      '',
      "Look for correctness bugs first: broken edge cases, incorrect logic, missing error handling, and behavior that contradicts the project's conventions. Then note clear security or performance problems. Skip style nitpicks unless they hide a real defect.",
      '',
      'Report findings as a prioritized list, each with a file:line reference, what is wrong, and a concrete suggested fix. If the changes look sound, say so plainly.',
    ].join('\n'),
  },
  {
    name: 'automation',
    description: 'Create, list, update, pause, resume or delete scheduled automations',
    argumentHint: '[request]',
    builtin: true,
    body: AUTOMATION_COMMAND_BODY,
  },
  {
    name: 'create-plugin',
    description: 'Create a Claude React Web App plugin',
    argumentHint: '[request]',
    builtin: true,
    body: CREATE_PLUGIN_COMMAND_BODY,
  },
  {
    name: 'compact',
    description: 'Compact the conversation in place to free context space',
    argumentHint: '[instructions]',
    builtin: true,
    // No body: a control action intercepted before expansion, never a prompt.
    // Trailing arguments are focus instructions for the host summarizer.
  },
]

/** User root first, project second — the dedupe below lets the project win.
 *  An absent/empty cwd means "no project root" (user-only discovery); the
 *  neutral core never falls back to process.cwd(). */
function commandRoots(cwd: string | undefined, userRoot: string): string[] {
  const roots = [resolve(userRoot, 'commands')]
  if (cwd && cwd.trim()) roots.push(resolve(cwd, '.claude', 'commands'))
  return roots
}

/** Mirrors server/skills.ts ensureInside: a resolved command path must stay
 *  inside its root. Entry names come from readdir and pass VALID_SKILL_NAME,
 *  so an escape is impossible by construction — this is a loud invariant
 *  against future name-derivation changes, not a silent filter. */
function ensureInside(root: string, target: string): void {
  const rel = relative(root, target)
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return
  throw new Error('Command path escapes its commands root')
}

/** Parse one command document. A plain markdown file (no leading `---`) is a
 *  valid command whose whole text is the prompt body; a frontmatter block
 *  that never closes is a broken document and is skipped. */
function parseCommand(content: string, fileBase: string): NativeCommand | null {
  const normalized = content.replace(/^\uFEFF/, '')
  if (normalized.split(/\r?\n/, 1)[0].trim() !== '---') {
    return { name: fileBase, description: '', argumentHint: '', builtin: false, body: normalized }
  }
  const parsed = parseSkillFrontmatter(normalized)
  if (parsed.body === undefined) return null
  const name = parsed.name && VALID_SKILL_NAME.test(parsed.name) ? parsed.name : fileBase
  return {
    name,
    description: parsed.description ?? '',
    argumentHint: parsed.argumentHint ?? '',
    builtin: false,
    // The single separator newline after the closing delimiter belongs to
    // the document format, not the prompt (same strip as skill-render).
    body: parsed.body.replace(/^\r?\n/, ''),
  }
}

async function listCommandRoot(root: string): Promise<NativeCommand[]> {
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    // A missing commands dir is the ordinary case (most projects have none).
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw err
  }
  const out: NativeCommand[] = []
  for (const entry of entries) {
    // Flat regular files only. A symlink reports isSymbolicLink() — never
    // isFile() — so a link pointing outside the root is never read.
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const fileBase = basename(entry.name, '.md')
    if (!VALID_SKILL_NAME.test(fileBase)) continue
    const file = resolve(root, entry.name)
    ensureInside(root, file)
    const stat = await fs.stat(file)
    if (stat.size > MAX_SKILL_BYTES) continue
    const cmd = parseCommand(await fs.readFile(file, 'utf8'), fileBase)
    if (cmd) out.push(cmd)
  }
  return out
}

/** Discover custom commands from the user root (`<userRoot>/commands`) and
 *  the project root (`<cwd>/.claude/commands`). A project command overwrites
 *  a same-name user command — the project is the more specific owner
 *  (mirrors the skill catalog's project-wins dedupe). Builtin rows are NOT
 *  included; the session catalog concatenates BUILTIN_COMMANDS separately. */
export async function discoverCommands(cwd: string | undefined, userRoot: string): Promise<NativeCommand[]> {
  const byName = new Map<string, NativeCommand>()
  for (const root of commandRoots(cwd, userRoot)) {
    for (const cmd of await listCommandRoot(root)) byName.set(cmd.name, cmd)
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Project host-resolved plugin contributions into catalog command rows.
 *  Each command is qualified `${pluginName}:${cmd.name}` — the loader's bare
 *  name may itself be multi-segment for a nested command file
 *  (`frontend:component`), so the qualified name can carry several `:`.
 *  Manifest shadowing and per-plugin containment are the loader's contract
 *  (already applied); rows keep the authored metadata and prompt body and
 *  sort by qualified name for a deterministic catalog. Same-qualified-name
 *  collisions across plugins are left to the session catalog's first-wins
 *  dedupe, exactly like custom rows.
 *
 *  Every qualified name is gated against the canonical slash grammar: a row
 *  the invocation parser could never tokenize is reported loudly and omitted
 *  — never listed broken. The loader's sanitizer (path segments AND object-map
 *  keys) keeps valid plugins inside this domain, so a refusal here means the
 *  name derivation drifted from the grammar — a loud invariant fence, the
 *  same role ensureInside plays for path containment. */
export function pluginCommandRows(commands: readonly ComposedCommand[]): NativeCommand[] {
  const out: NativeCommand[] = []
  for (const cmd of commands) {
    const name = `${cmd.namespace}:${cmd.name}`
    if (!CANONICAL_SKILL_NAME.test(name)) {
      log.warn(`plugin command ${name}: qualified name is outside the slash grammar, omitting the row`)
      continue
    }
    out.push({
      name,
      description: cmd.description,
      argumentHint: cmd.argumentHint,
      builtin: false,
      body: cmd.body,
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** The command body with the invocation's positional arguments substituted,
 *  through the SAME contract skills use ($ARGUMENTS / $N / the ARGUMENTS
 *  fallback). A row without a body is a broken catalog entry, not an empty
 *  prompt. */
export function expandCommandBody(cmd: NativeCommand, args: string): string {
  if (cmd.body === undefined) throw new Error(`Command /${cmd.name} has no body to expand`)
  return substituteSkillArguments(cmd.body, args)
}