// First-party `skills-tools` in-process MCP server (local in-process hosting).
//
// Exposes skill management (list / get / validate / create / update / delete)
// to the agent as `mcp__skills-tools__*`, reusing server/skills.ts wholesale so
// the on-disk layout, name/frontmatter validation and path-escape guards are
// exactly the ones the skills HTTP routes use. There is no new file handling
// here — only the scope→cwd decision and the post-write reload.
//
// SCOPE is the one new decision this module makes: a project-level call needs
// the session cwd, so without one it errors instead of quietly writing into the
// user directory or process.cwd(). A scope-less `list` in such a session
// reports user-level skills only. The cwd comes from the per-call context the
// generic ToolServerRegistry builds (the calling session's), never from a
// build-time binding.
//
// After every write the host re-discovers skills (`reloadSkillsForCwd`) so the
// live Query picks up the change; the result carries that outcome so the model
// can report a partial failure. Reads are annotated `readOnlyHint` — the
// permission-broker's exemption — while writes prompt like any other MCP tool.

import { z } from 'zod'
import { pluginTool } from './plugin-tool.js'
import type { HostBuiltinToolServer } from './types.js'
import type { PluginToolDefinition } from '../tool-servers/types.js'
import { guard, json } from './call-result.js'
import {
  createSkill,
  deleteSkill,
  getSkill,
  listSkills,
  updateSkill,
  validateSkillContent,
} from '../skills.js'
import { isProjectSkillScope, isUserSkillScope, WRITABLE_SKILL_SCOPES, type SkillScope } from '../../shared/skills.js'

/** Server name — tool FQN is `mcp__skills-tools__{name}`. */
export const SKILLS_TOOLS_SERVER_NAME = 'skills-tools'

/** Bare read-only tool names — permission-broker exemption via the registry. */
export const SKILLS_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['list', 'get', 'validate'])

/** Bare mutating tool names — they add / rewrite / remove SKILL.md files. */
export const SKILLS_MUTATING_TOOLS: ReadonlySet<string> = new Set(['create', 'update', 'delete'])

/** Structural slice of the host the skills tools need — declared locally so
 *  this module stays free of session internals and tests can pass a fake. */
export interface SkillsToolsHost {
  reloadSkillsForCwd(cwd?: string): Promise<unknown>
}

const PROJECT_CWD_ERROR = 'project-scope skills require a session cwd'

const SCOPE = z
  .enum(WRITABLE_SKILL_SCOPES)
  .describe("'agents-project' is <cwd>/.agents/skills and 'agents-user' is ~/.agents/skills (cross-client shared roots — prefer these for new skills); 'project' is <cwd>/.claude/skills and 'user' is the CLI config dir's skills/ (Claude-native roots)")

/** Project scope's directory. Errors loudly rather than falling back to the
 *  user directory or process.cwd(): writing a "project" skill into the wrong
 *  tree is worse than refusing. */
function requireProjectCwd(cwd: string | null): string {
  if (!cwd) throw new Error(PROJECT_CWD_ERROR)
  return cwd
}

/** cwd argument for the skills core: project-level scopes are rooted at (and
 *  require) the session cwd; user-level scopes ignore it as a root but use it
 *  to render the same project-relative `relativePath` the HTTP routes report. */
function scopeCwd(scope: SkillScope, cwd: string | null): string | undefined {
  return isProjectSkillScope(scope) ? requireProjectCwd(cwd) : cwd ?? undefined
}

/** Keep a listed root/skill only when it belongs to the requested scope, or —
 *  with no scope — when it is not a project entry of a cwd-less session. */
function inRequestedScope<T extends { scope: SkillScope }>(
  entry: T,
  scope: SkillScope | undefined,
  cwd: string | null,
): boolean {
  return scope ? entry.scope === scope : cwd !== null || isUserSkillScope(entry.scope)
}

/** The tool definitions for the skills-tools server, bound to the host. The
 *  calling session's cwd arrives per call as `ctx.cwd` (null when the session
 *  has none — project scope then errors). Exported separately from the server
 *  builder so tests can assert the tool set / annotations and invoke handlers
 *  without owning an McpServer. */
export function buildSkillsTools(host: SkillsToolsHost): PluginToolDefinition<any>[] {
  const readOnly = { readOnlyHint: true }

  return [
    pluginTool(
      'list',
      "List available skills with their scope, path, validity and errors. Filter with scope; a session without a cwd returns only user-level skills (project-level scopes are unavailable there).",
      { scope: SCOPE.optional() },
      async (a, ctx) =>
        guard(async () => {
          const cwd = ctx.cwd
          const scope = a.scope
          if (scope && isProjectSkillScope(scope)) requireProjectCwd(cwd)
          // listSkills always reads every root; the out-of-scope half (a
          // cwd-less session's project trees) is dropped, never returned.
          const listed = await listSkills(cwd ?? undefined)
          return json({
            roots: listed.roots.filter((root) => inRequestedScope(root, scope, cwd)),
            skills: listed.skills.filter((skill) => inRequestedScope(skill, scope, cwd)),
          })
        }),
      { annotations: readOnly },
    ),
    pluginTool(
      'get',
      'Read one skill including its full SKILL.md content. scope selects the root (see the scope parameter).',
      { scope: SCOPE, name: z.string().describe('skill directory name') },
      async (a, ctx) =>
        guard(async () => json({ skill: await getSkill(a.scope, a.name, scopeCwd(a.scope, ctx.cwd)) })),
      { annotations: readOnly },
    ),
    pluginTool(
      'validate',
      'Validate SKILL.md content without touching disk: checks the YAML frontmatter (required description, valid name) and, when name is given, that frontmatter.name matches it. Returns { ok, errors, name, description }.',
      { content: z.string().describe('full SKILL.md content'), name: z.string().optional().describe('expected skill name') },
      async (a) => guard(async () => json(validateSkillContent(a.content, a.name))),
      { annotations: readOnly },
    ),
    pluginTool(
      'create',
      'Create a skill. Pass content for a full SKILL.md, or omit it to generate a stub from name/description. Fails if the skill already exists.',
      {
        scope: SCOPE,
        name: z.string().describe('skill directory name'),
        description: z.string().optional(),
        content: z.string().optional().describe('full SKILL.md; generated from name/description when omitted'),
      },
      async (a, ctx) =>
        guard(async () => {
          const skill = await createSkill({
            scope: a.scope,
            cwd: scopeCwd(a.scope, ctx.cwd),
            name: a.name,
            description: a.description,
            content: a.content,
          })
          const reload = await host.reloadSkillsForCwd(isProjectSkillScope(a.scope) ? ctx.cwd ?? undefined : undefined)
          return json({ skill, reload })
        }),
    ),
    pluginTool(
      'update',
      'Replace an existing skill\'s SKILL.md content. The content is validated first and frontmatter.name must match the directory name.',
      { scope: SCOPE, name: z.string().describe('skill directory name'), content: z.string().describe('full SKILL.md') },
      async (a, ctx) =>
        guard(async () => {
          const skill = await updateSkill({ scope: a.scope, cwd: scopeCwd(a.scope, ctx.cwd), name: a.name, content: a.content })
          const reload = await host.reloadSkillsForCwd(isProjectSkillScope(a.scope) ? ctx.cwd ?? undefined : undefined)
          return json({ skill, reload })
        }),
    ),
    pluginTool(
      'delete',
      'Delete a skill directory (recursive, no confirmation). Returns { ok, reload }.',
      { scope: SCOPE, name: z.string().describe('skill directory name') },
      async (a, ctx) =>
        guard(async () => {
          await deleteSkill(a.scope, a.name, scopeCwd(a.scope, ctx.cwd))
          const reload = await host.reloadSkillsForCwd(isProjectSkillScope(a.scope) ? ctx.cwd ?? undefined : undefined)
          return json({ ok: true, reload })
        }),
    ),
  ]
}

/** The skills-tools host built-in. requiresCwd is false — user-level
 *  management works without a session cwd; only project-level scopes need
 *  one, and they error loudly when absent. */
export function createSkillsTools(host: SkillsToolsHost): HostBuiltinToolServer {
  return {
    name: SKILLS_TOOLS_SERVER_NAME,
    description: 'List, read, validate, create, update and delete skills (user/project and shared agents-user/agents-project scopes)',
    defaultEnabled: true,
    requiresCwd: false,
    tools: buildSkillsTools(host),
  }
}
