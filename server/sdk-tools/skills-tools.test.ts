import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir, rmRf, pluginToolCtx } from '../__test-utils__/index.js'
import {
  buildSkillsTools,
  createSkillsTools,
  SKILLS_MUTATING_TOOLS,
  SKILLS_READ_ONLY_TOOLS,
} from './skills-tools.js'

const host = { reloadSkillsForCwd: vi.fn(async () => ({})) }
const userDir = tempDir('skills-user')
const projectDir = tempDir('skills-project')
const homeDir = tempDir('skills-home')
const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
const prevHome = process.env.HOME
const prevProfile = process.env.USERPROFILE

function call(name: string, input: unknown, cwd: string | null) {
  const def = buildSkillsTools(host).find((t) => t.name === name)
  if (!def) throw new Error(`no tool ${name}`)
  return def.handler(input as never, pluginToolCtx({ cwd }))
}
const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.find((c) => c.type === 'text')?.text ?? ''

beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = userDir
  // The agents-user root is home-relative; pin it so the real ~/.agents
  // never leaks into listings (os.homedir: $HOME on POSIX, %USERPROFILE% win32).
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  mkdirSync(join(homeDir, '.agents', 'skills'), { recursive: true })
  vi.clearAllMocks()
})
afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = prevProfile
  rmRf(userDir)
  rmRf(projectDir)
  rmRf(homeDir)
})

describe('skills-tools', () => {
  it('pins the read-only set and the per-tool annotations exactly', () => {
    expect([...SKILLS_READ_ONLY_TOOLS].sort()).toEqual(['get', 'list', 'validate'])
    const tools = buildSkillsTools(host)
    const readOnlyHintOf = (name: string) => {
      const def = tools.find((t) => t.name === name)
      if (!def) throw new Error(`no tool ${name}`)
      return def.annotations?.readOnlyHint
    }
    for (const name of ['get', 'list', 'validate']) {
      expect(readOnlyHintOf(name)).toBe(true)
    }
    for (const name of ['create', 'update', 'delete']) {
      expect(readOnlyHintOf(name) ?? false).toBe(false)
    }
  })

  it('keeps the annotation-derived sets equal to the legacy read-only / mutating sets', () => {
    // The generic ToolServerRegistry derives FQNs from readOnlyHint; these
    // sets are the migration authority, so they must not drift.
    const tools = buildSkillsTools(host)
    const annotatedReadOnly = new Set(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name))
    const annotatedMutating = new Set(tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name))
    expect(annotatedReadOnly).toEqual(SKILLS_READ_ONLY_TOOLS)
    expect(annotatedMutating).toEqual(SKILLS_MUTATING_TOOLS)
  })

  it('creates a project skill and reloads the project cwd', async () => {
    const res = await call('create', { scope: 'project', name: 'demo', description: 'Demo' }, projectDir)
    expect(res.isError ?? false).toBe(false)
    expect(existsSync(join(projectDir, '.claude', 'skills', 'demo', 'SKILL.md'))).toBe(true)
    expect(host.reloadSkillsForCwd).toHaveBeenCalledWith(projectDir)
  })

  it('creates a user skill and reloads all scopes', async () => {
    await call('create', { scope: 'user', name: 'demo', description: 'Demo' }, projectDir)
    expect(existsSync(join(userDir, 'skills', 'demo', 'SKILL.md'))).toBe(true)
    expect(host.reloadSkillsForCwd).toHaveBeenCalledWith(undefined)
  })

  it('project scope without cwd is an error, never a user-scope write', async () => {
    const res = await call('create', { scope: 'project', name: 'demo' }, null)
    expect(res.isError).toBe(true)
    expect(text(res)).toMatch(/cwd/i)
    expect(existsSync(join(userDir, 'skills', 'demo'))).toBe(false)
  })

  it('get returns content and validate reports errors', async () => {
    await call('create', { scope: 'project', name: 'demo', description: 'Demo' }, projectDir)
    const got = JSON.parse(text(await call('get', { scope: 'project', name: 'demo' }, projectDir)))
    expect(got.skill.content).toContain('name: demo')
    const bad = JSON.parse(text(await call('validate', { content: 'no frontmatter' }, projectDir)))
    expect(bad.ok).toBe(false)
  })

  it('list filters by scope', async () => {
    await call('create', { scope: 'project', name: 'proj', description: 'P' }, projectDir)
    await call('create', { scope: 'user', name: 'usr', description: 'U' }, projectDir)
    const user = JSON.parse(text(await call('list', { scope: 'user' }, projectDir)))
    expect(user.skills.every((s: { scope: string }) => s.scope === 'user')).toBe(true)
    const project = JSON.parse(text(await call('list', { scope: 'project' }, projectDir)))
    expect(project.skills.every((s: { scope: string }) => s.scope === 'project')).toBe(true)
  })

  it('delete removes the skill', async () => {
    await call('create', { scope: 'project', name: 'demo' }, projectDir)
    const res = await call('delete', { scope: 'project', name: 'demo' }, projectDir)
    expect(res.isError ?? false).toBe(false)
    expect(existsSync(join(projectDir, '.claude', 'skills', 'demo'))).toBe(false)
  })

  it('builds a server with the expected name and flags', () => {
    const server = createSkillsTools(host)
    expect(server.name).toBe('skills-tools')
    expect(server.defaultEnabled).toBe(true)
    expect(server.requiresCwd).toBe(false)
  })

  it('creates an agents-project skill and reloads the project cwd', async () => {
    const res = await call('create', { scope: 'agents-project', name: 'demo', description: 'Demo' }, projectDir)
    expect(res.isError ?? false).toBe(false)
    expect(existsSync(join(projectDir, '.agents', 'skills', 'demo', 'SKILL.md'))).toBe(true)
    expect(host.reloadSkillsForCwd).toHaveBeenCalledWith(projectDir)
  })

  it('creates an agents-user skill under home and reloads all scopes', async () => {
    await call('create', { scope: 'agents-user', name: 'demo', description: 'Demo' }, projectDir)
    expect(existsSync(join(homeDir, '.agents', 'skills', 'demo', 'SKILL.md'))).toBe(true)
    expect(host.reloadSkillsForCwd).toHaveBeenCalledWith(undefined)
  })

  it('agents-project without cwd is an error, never a user-scope write', async () => {
    const res = await call('create', { scope: 'agents-project', name: 'demo' }, null)
    expect(res.isError).toBe(true)
    expect(text(res)).toMatch(/cwd/i)
    expect(existsSync(join(homeDir, '.agents', 'skills', 'demo'))).toBe(false)
  })

  it('cwd-less list includes agents-user skills', async () => {
    await call('create', { scope: 'agents-user', name: 'usr', description: 'U' }, null)
    const listed = JSON.parse(text(await call('list', {}, null)))
    expect(listed.skills.some((s: { scope: string; name: string }) => s.scope === 'agents-user' && s.name === 'usr')).toBe(true)
  })
})
