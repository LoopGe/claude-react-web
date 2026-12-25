// server/providers/native/tools/skill.test.ts
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeNativePorts } from '../../native-host-adapters.js'
import { NativeSkillCatalog } from '../skills.js'
import { SKILL_GUIDANCE, createSkillTool } from './skill.js'

// Skills come from four roots: the CLI config dir (user), `.claude/skills`
// (project) and the shared `.agents/skills` at both levels. All are redirected
// at a temp dir (home included) so the developer's real skills can never leak
// into an assertion.
let root: string
let project: string
let configDir: string
let previousConfigDir: string | undefined
let previousHome: string | undefined
let previousProfile: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'native-skill-tool-'))
  project = join(root, 'project')
  configDir = join(root, 'config')
  await mkdir(join(project, '.claude', 'skills'), { recursive: true })
  await mkdir(join(project, '.agents', 'skills'), { recursive: true })
  await mkdir(join(configDir, 'skills'), { recursive: true })
  await mkdir(join(root, 'home', '.agents', 'skills'), { recursive: true })
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  previousHome = process.env.HOME
  previousProfile = process.env.USERPROFILE
  process.env.HOME = join(root, 'home')
  process.env.USERPROFILE = join(root, 'home')
})

afterEach(async () => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = previousProfile
  await rm(root, { recursive: true, force: true })
})

async function writeSkill(
  name: string,
  opts: { description?: string; body?: string; frontmatter?: Record<string, string> } = {},
): Promise<void> {
  const dir = join(project, '.claude', 'skills', name)
  await mkdir(dir, { recursive: true })
  const extra = Object.entries(opts.frontmatter ?? {}).map(([key, value]) => `${key}: ${value}`)
  const content = [
    '---',
    `name: ${name}`,
    `description: ${opts.description ?? `${name} description`}`,
    ...extra,
    '---',
    '',
    opts.body ?? `# ${name}`,
    '',
  ].join('\n')
  await writeFile(join(dir, 'SKILL.md'), content, 'utf8')
}

const toolCtx = () => ({ cwd: project, signal: new AbortController().signal })

async function toolFor(policy: string[] | 'all' | undefined = 'all') {
  const catalog = new NativeSkillCatalog(project, makeNativePorts().skill)
  catalog.configure(policy)
  await catalog.reload()
  return createSkillTool(catalog)
}

describe('createSkillTool', () => {
  it('exposes the Skill tool interface', async () => {
    const tool = await toolFor()
    expect(tool.name).toBe('Skill')
    expect(tool.promptOrder).toBe(85)
    expect(tool.guidance).toBe(SKILL_GUIDANCE)
    expect(tool.isConcurrencySafe?.({ skill: 'demo' })).toBe(true)
    expect(tool.schema).toEqual({
      type: 'object',
      properties: { skill: { type: 'string' }, args: { type: 'string' } },
      required: ['skill'],
    })
  })

  it('returns the canonical body without frontmatter', async () => {
    await writeSkill('demo', { body: 'Demo instructions.' })
    const tool = await toolFor()

    const result = await tool.run({ skill: 'demo' }, toolCtx())
    expect(result).toEqual({
      text: `Base directory for this skill: ${join(project, '.claude', 'skills', 'demo')}\n\nDemo instructions.\n`,
    })
  })

  it('appends nonempty arguments through the CLI ARGUMENTS fallback', async () => {
    await writeSkill('demo', { body: 'Demo instructions.' })
    const tool = await toolFor()

    const result = await tool.run({ skill: 'demo', args: 'do the thing' }, toolCtx())
    expect(result.text).toBe(
      `Base directory for this skill: ${join(project, '.claude', 'skills', 'demo')}\n\nDemo instructions.\n\n\nARGUMENTS: do the thing`,
    )
  })

  it('substitutes $ARGUMENTS placeholders with the tool args', async () => {
    await writeSkill('demo', { body: 'Run: $ARGUMENTS' })
    const tool = await toolFor()

    const result = await tool.run({ skill: 'demo', args: 'a b' }, toolCtx())
    expect(result.text).toBe(
      `Base directory for this skill: ${join(project, '.claude', 'skills', 'demo')}\n\nRun: a b\n`,
    )
  })

  it('does not append for empty args', async () => {
    await writeSkill('demo')
    const tool = await toolFor()

    const result = await tool.run({ skill: 'demo', args: '' }, toolCtx())
    expect(result.text).toBe(
      `Base directory for this skill: ${join(project, '.claude', 'skills', 'demo')}\n\n# demo\n`,
    )
  })

  it('appends whitespace-only args verbatim (the fallback gates on non-empty, not trimmed)', async () => {
    await writeSkill('demo')
    const tool = await toolFor()

    const result = await tool.run({ skill: 'demo', args: '  \n\t' }, toolCtx())
    expect(result.text).toBe(
      `Base directory for this skill: ${join(project, '.claude', 'skills', 'demo')}\n\n# demo\n\n\nARGUMENTS:   \n\t`,
    )
  })

  it('errors on an unknown skill without running anything', async () => {
    const tool = await toolFor()
    const result = await tool.run({ skill: 'nope' }, toolCtx())
    expect(result).toEqual({ text: 'unknown skill: nope', isError: true })
  })

  it("errors on a skill the selection policy disabled ('off')", async () => {
    await writeSkill('demo')
    const catalog = new NativeSkillCatalog(project, makeNativePorts().skill)
    catalog.configure('all')
    await catalog.reload()
    catalog.applyOverrides({ demo: 'off' })

    const result = await createSkillTool(catalog).run({ skill: 'demo' }, toolCtx())
    expect(result).toEqual({ text: 'unknown skill: demo', isError: true })
  })

  it('errors on a skill excluded by the spawn allowlist', async () => {
    await writeSkill('demo')
    const tool = await toolFor([])

    const result = await tool.run({ skill: 'demo' }, toolCtx())
    expect(result).toEqual({ text: 'unknown skill: demo', isError: true })
  })

  it('errors on a disable-model-invocation skill without a stream call', async () => {
    await writeSkill('demo', { frontmatter: { 'disable-model-invocation': 'true' } })
    const tool = await toolFor('all')

    const result = await tool.run({ skill: 'demo', args: 'ignored' }, toolCtx())
    expect(result).toEqual({ text: 'unknown skill: demo', isError: true })
  })
})
