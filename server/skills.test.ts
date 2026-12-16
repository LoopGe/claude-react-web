import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createSkill, deleteSkill, getSkill, getSkillRoots, listSkills, parseSkillFrontmatter, updateSkill } from './skills.js'
import type { SkillRecord } from '../shared/skills.js'

// The user-scope skills dir lives inside the CLI's config dir, so it has to
// follow $CLAUDE_CONFIG_DIR rather than a hardcoded ~/.claude — otherwise a
// relocated CLI writes and reads its user skills in one place while this app
// looks in another, and the Skills panel comes up empty with no error.
//
// Project-scope skills are NOT affected: those belong to the project
// (<cwd>/.claude/skills) and stay there regardless of the override.
describe('getSkillRoots — CLI config dir', () => {
  function withConfigDir<T>(value: string, fn: () => T): T {
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = value
    try {
      return fn()
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
    }
  }

  it('resolves the user root under $CLAUDE_CONFIG_DIR when set', () => {
    const user = withConfigDir('/custom/claude-config', () => getSkillRoots().find((r) => r.scope === 'user'))
    expect(user?.path).toBe(resolve('/custom/claude-config', 'skills'))
  })

  it('leaves the project root under the project working directory', () => {
    const project = withConfigDir('/custom/claude-config', () =>
      getSkillRoots('/some/project').find((r) => r.scope === 'project'),
    )
    expect(project?.path).toBe(resolve('/some/project', '.claude', 'skills'))
  })
})

describe('parseSkillFrontmatter — canonical body', () => {
  it('returns the raw body after the closing delimiter without changing invocation fields', () => {
    const parsed = parseSkillFrontmatter(
      '---\r\nname: demo\r\ndescription: Demo\r\ndisable-model-invocation: true\r\nuser-invocable: false\r\n---\r\n\r\nBody\r\nNext\r\n',
    )

    expect(parsed.errors).toEqual([])
    expect(parsed.body).toBe('\r\nBody\r\nNext\r\n')
    expect(parsed.disableModelInvocation).toBe(true)
    expect(parsed.userInvocable).toBe(false)
  })

  it('omits the body when the closing delimiter is missing', () => {
    const parsed = parseSkillFrontmatter('---\nname: demo\ndescription: Demo\nBody\n')

    expect(parsed.body).toBeUndefined()
    expect(parsed.errors).toEqual(['SKILL.md frontmatter is missing closing ---'])
  })
})

// SkillScope includes 'plugin' (read-only discovery of marketplace-plugin
// skills), but the writable-scope guard (isSkillScope) must stay the four
// writable scopes: plugin skills are never created or deleted through these
// paths.
describe('writable-scope guard — plugin scope is read-only', () => {
  it('createSkill rejects scope plugin with 400', async () => {
    await expect(createSkill({ scope: 'plugin', name: 'demo' })).rejects.toMatchObject({
      status: 400,
      message: 'scope must be user, project, agents-user or agents-project',
    })
  })

  it('deleteSkill rejects scope plugin with 400', async () => {
    await expect(deleteSkill('plugin', 'demo')).rejects.toMatchObject({
      status: 400,
      message: 'scope must be user, project, agents-user or agents-project',
    })
  })
})

// The native provider's skill catalog reads invocation flags off the listed
// records, so they have to survive the frontmatter parser and the record
// mapper — not just exist in the file.
describe('listSkills — invocation frontmatter', () => {
  it('populates disableModelInvocation, userInvocable and argumentHint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crw-skills-'))
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    const previousHome = process.env.HOME
    const previousProfile = process.env.USERPROFILE
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    process.env.HOME = join(root, 'home')
    process.env.USERPROFILE = join(root, 'home')
    try {
      const project = join(root, 'project')
      await mkdir(join(root, 'config', 'skills'), { recursive: true })
      await mkdir(join(root, 'home', '.agents', 'skills'), { recursive: true })
      await mkdir(join(project, '.agents', 'skills'), { recursive: true })
      const dir = join(project, '.claude', 'skills', 'topic')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'SKILL.md'), [
        '---',
        'name: topic',
        'description: A topic skill',
        'disable-model-invocation: true',
        'user-invocable: false',
        "argument-hint: '[topic]'",
        '---',
        '',
        'body',
        '',
      ].join('\n'), 'utf8')

      const { skills } = await listSkills(project)
      expect(skills.find((skill) => skill.name === 'topic')).toMatchObject({
        valid: true,
        disableModelInvocation: true,
        userInvocable: false,
        argumentHint: '[topic]',
      })
    } finally {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = previousProfile
      await rm(root, { recursive: true, force: true })
    }
  })
})

// The plugin merge is OPT-IN: the skill-manager UI route keeps the plain
// four-writable-root call, while plugin-aware callers (native catalog, policy
// keyspace) pass pluginOpts. Plugin records whose SKILL.md realpath collides
// with a writable skill are dropped — the writable record wins (§5.8 Eze).
describe('listSkills — opt-in plugin merge', () => {
  function skillMd(name: string): string {
    return ['---', `name: ${name}`, `description: ${name} skill`, '---', '', 'body', ''].join('\n')
  }

  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'crw-skills-merge-'))
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    // Pin home too: the agents-user root is home-relative, and the real
    // ~/.agents/skills must not leak into these exact-list assertions.
    const previousHome = process.env.HOME
    const previousProfile = process.env.USERPROFILE
    process.env.HOME = join(root, 'home')
    process.env.USERPROFILE = join(root, 'home')
    await mkdir(join(root, 'home', '.agents', 'skills'), { recursive: true })
    const project = join(root, 'project')
    // User skill (real dir) + project skill.
    await mkdir(join(root, 'config', 'skills', 'shared'), { recursive: true })
    await writeFile(join(root, 'config', 'skills', 'shared', 'SKILL.md'), skillMd('shared'), 'utf8')
    await mkdir(join(project, '.claude', 'skills', 'proj'), { recursive: true })
    await writeFile(join(project, '.claude', 'skills', 'proj', 'SKILL.md'), skillMd('proj'), 'utf8')
    await mkdir(join(project, '.agents', 'skills'), { recursive: true })
    // Plugin: one unique skill + one dir junctioned to the user skill (same
    // SKILL.md realpath). Junctions need no privileges on Windows; POSIX gets
    // a plain symlink.
    const pluginDir = join(root, 'mp', 'plugin')
    await mkdir(join(pluginDir, 'skills', 'unique'), { recursive: true })
    await writeFile(join(pluginDir, 'skills', 'unique', 'SKILL.md'), skillMd('unique'), 'utf8')
    const linkPath = join(pluginDir, 'skills', 'linked')
    await mkdir(dirname(linkPath), { recursive: true })
    await symlink(join(root, 'config', 'skills', 'shared'), linkPath, 'junction')
    const cleanup = async () => {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      if (previousProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = previousProfile
      await rm(root, { recursive: true, force: true })
    }
    return { root, project, pluginDir, linkPath, cleanup }
  }

  it('without pluginOpts stays user/project only', async () => {
    const { project, cleanup } = await setup()
    try {
      const { roots, skills } = await listSkills(project)
      expect(skills.map((s) => s.name).sort()).toEqual(['proj', 'shared'])
      expect(skills.every((s) => s.scope !== 'plugin')).toBe(true)
      expect(roots.map((r) => r.scope)).toEqual(['agents-user', 'user', 'agents-project', 'project'])
    } finally {
      await cleanup()
    }
  })

  it('with contributed records appends them and drops realpath collisions with user/project', async () => {
    const { root, project, pluginDir, cleanup } = await setup()
    try {
      // The scanner itself surfaces the junctioned skill — the merge is what
      // drops it on the user-skill realpath collision.
      const contributed: SkillRecord[] = [
        {
          scope: 'plugin',
          name: 'plug:unique',
          description: 'unique skill',
          path: join(pluginDir, 'skills', 'unique', 'SKILL.md'),
          relativePath: 'SKILL.md',
          readOnly: true,
          valid: true,
          errors: [],
          plugin: 'plug',
        },
        {
          scope: 'plugin',
          name: 'plug:linked',
          description: 'linked skill',
          path: join(root, 'config', 'skills', 'shared', 'SKILL.md'),
          relativePath: 'SKILL.md',
          readOnly: true,
          valid: true,
          errors: [],
          plugin: 'plug',
        },
      ]
      const { roots, skills } = await listSkills(project, contributed)
      expect(skills.map((s) => s.name).sort()).toEqual(['plug:unique', 'proj', 'shared'])
      // The junctioned plugin skill resolves to the user skill's realpath —
      // dropped, and the surviving 'shared' record is the writable user one.
      expect(skills.filter((s) => s.name === 'shared')).toMatchObject([{ scope: 'user', readOnly: false }])
      expect(skills.find((s) => s.name === 'plug:unique')).toMatchObject({ scope: 'plugin', readOnly: true, plugin: 'plug' })
      // roots stays the four writable roots — plugin discovery adds no root.
      expect(roots.map((r) => r.scope)).toEqual(['agents-user', 'user', 'agents-project', 'project'])
    } finally {
      await cleanup()
    }
  })

  it('an empty contributed set appends nothing', async () => {
    const { project, cleanup } = await setup()
    try {
      const { skills } = await listSkills(project, [])
      expect(skills.map((s) => s.name).sort()).toEqual(['proj', 'shared'])
    } finally {
      await cleanup()
    }
  })
})

// The cross-client shared convention: `.agents/skills` at project and user
// level. os.homedir() reads $HOME on POSIX and %USERPROFILE% on win32, so the
// home override sets both — each platform ignores the other's variable.
describe('agents shared roots', () => {
  async function withHome<T>(value: string, fn: () => T | Promise<T>): Promise<T> {
    const prevHome = process.env.HOME
    const prevProfile = process.env.USERPROFILE
    process.env.HOME = value
    process.env.USERPROFILE = value
    try {
      return await fn()
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevProfile
    }
  }

  function skillMd(name: string): string {
    return ['---', `name: ${name}`, `description: ${name} skill`, '---', '', 'body', ''].join('\n')
  }

  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'crw-skills-agents-'))
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config')
    const home = join(root, 'home')
    const project = join(root, 'project')
    // All four roots exist empty so discovery never logs a readdir warning.
    await mkdir(join(root, 'config', 'skills'), { recursive: true })
    await mkdir(join(home, '.agents', 'skills'), { recursive: true })
    await mkdir(join(project, '.claude', 'skills'), { recursive: true })
    await mkdir(join(project, '.agents', 'skills'), { recursive: true })
    const cleanup = async () => {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
      await rm(root, { recursive: true, force: true })
    }
    return { root, home, project, cleanup }
  }

  it('getSkillRoots lists the agents roots under home and cwd', async () => {
    const { home, project, cleanup } = await setup()
    try {
      const roots = await withHome(home, () => getSkillRoots(project))
      expect(roots.find((r) => r.scope === 'agents-user')?.path).toBe(resolve(home, '.agents', 'skills'))
      expect(roots.find((r) => r.scope === 'agents-project')?.path).toBe(resolve(project, '.agents', 'skills'))
      expect(roots.every((r) => r.writable)).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it('listSkills discovers project and user .agents skills', async () => {
    const { home, project, cleanup } = await setup()
    try {
      await mkdir(join(project, '.agents', 'skills', 'ashared'), { recursive: true })
      await writeFile(join(project, '.agents', 'skills', 'ashared', 'SKILL.md'), skillMd('ashared'), 'utf8')
      await mkdir(join(home, '.agents', 'skills', 'ushared'), { recursive: true })
      await writeFile(join(home, '.agents', 'skills', 'ushared', 'SKILL.md'), skillMd('ushared'), 'utf8')
      const { skills } = await withHome(home, () => listSkills(project))
      expect(skills.find((s) => s.name === 'ashared')).toMatchObject({ scope: 'agents-project', valid: true, readOnly: false })
      expect(skills.find((s) => s.name === 'ushared')).toMatchObject({ scope: 'agents-user', valid: true, readOnly: false })
    } finally {
      await cleanup()
    }
  })

  it('same-name records list in dedup order: project .claude wins, then project .agents, user .claude, user .agents', async () => {
    const { root, home, project, cleanup } = await setup()
    try {
      const dirs = [
        join(home, '.agents', 'skills', 'dup'),
        join(root, 'config', 'skills', 'dup'),
        join(project, '.agents', 'skills', 'dup'),
        join(project, '.claude', 'skills', 'dup'),
      ]
      for (const dir of dirs) {
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'SKILL.md'), skillMd('dup'), 'utf8')
      }
      const { skills } = await withHome(home, () => listSkills(project))
      // The native catalog dedupes last-wins over this order, so the order IS
      // the precedence contract.
      expect(skills.filter((s) => s.name === 'dup').map((s) => s.scope)).toEqual([
        'agents-user', 'user', 'agents-project', 'project',
      ])
    } finally {
      await cleanup()
    }
  })

  it('createSkill/getSkill/updateSkill/deleteSkill round-trip in agents-project', async () => {
    const { project, cleanup } = await setup()
    try {
      const created = await createSkill({ scope: 'agents-project', cwd: project, name: 'demo' })
      expect(created.path).toBe(resolve(project, '.agents', 'skills', 'demo', 'SKILL.md'))
      const read = await getSkill('agents-project', 'demo', project)
      expect(read.content).toContain('name: demo')
      const updated = await updateSkill({
        scope: 'agents-project',
        cwd: project,
        name: 'demo',
        content: skillMd('demo').replace('body', 'updated body'),
      })
      expect(updated.content).toContain('updated body')
      await deleteSkill('agents-project', 'demo', project)
      await expect(getSkill('agents-project', 'demo', project)).rejects.toMatchObject({ status: 404 })
    } finally {
      await cleanup()
    }
  })

  it('createSkill agents-user lands under the home .agents root', async () => {
    const { home, cleanup } = await setup()
    try {
      const created = await withHome(home, () => createSkill({ scope: 'agents-user', name: 'demo' }))
      expect(created.path).toBe(resolve(home, '.agents', 'skills', 'demo', 'SKILL.md'))
    } finally {
      await cleanup()
    }
  })

  it('treats missing skill roots as confirmed empty, not incomplete', async () => {
    const { root, home, project, cleanup } = await setup()
    try {
      await rm(join(root, 'config', 'skills'), { recursive: true, force: true })
      await rm(join(home, '.agents', 'skills'), { recursive: true, force: true })
      await rm(join(project, '.claude', 'skills'), { recursive: true, force: true })
      await rm(join(project, '.agents', 'skills'), { recursive: true, force: true })
      const result = await withHome(home, () => listSkills(project))
      expect(result.incomplete).toBeUndefined()
    } finally {
      await cleanup()
    }
  })

  it('reports incomplete when a skill root path is not a directory', async () => {
    const { home, project, cleanup } = await setup()
    try {
      await rm(join(project, '.claude', 'skills'), { recursive: true, force: true })
      await writeFile(join(project, '.claude', 'skills'), 'not a directory', 'utf8')
      const result = await withHome(home, () => listSkills(project))
      expect(result.incomplete).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it('skips an unreadable skill, keeps confirmed skills, and reports incomplete', async () => {
    const { home, project, cleanup } = await setup()
    try {
      await mkdir(join(project, '.claude', 'skills', 'good'), { recursive: true })
      await writeFile(join(project, '.claude', 'skills', 'good', 'SKILL.md'), skillMd('good'), 'utf8')
      // SKILL.md as a directory makes readSkill fail with a non-413 error.
      await mkdir(join(project, '.claude', 'skills', 'broken', 'SKILL.md'), { recursive: true })
      const result = await withHome(home, () => listSkills(project))
      expect(result.skills.map((s) => s.name)).toEqual(['good'])
      expect(result.incomplete).toBe(true)
    } finally {
      await cleanup()
    }
  })
})
