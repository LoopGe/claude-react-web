import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { scanClaudeCliTranscripts, createClaudeCliImporter } from './claude-cli.js'
import { convertCliTranscript } from '../providers/native-adopt.js'

const T0 = 1_700_000_000_000
const ts = (i: number) => new Date(T0 + i * 1000).toISOString()

function userLine(uuid: string, text: string, cwd = '/repo') {
  return {
    type: 'user', uuid, timestamp: ts(1), cwd,
    message: { role: 'user', content: text },
  }
}

let root: string
const prevEnv = process.env.CLAUDE_CONFIG_DIR

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'claude-cli-import-'))
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude')
})

afterEach(async () => {
  if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = prevEnv
  await rm(root, { recursive: true, force: true })
})

async function fixture(lines: unknown[], opts: { id?: string; project?: string } = {}): Promise<string> {
  const project = opts.project ?? 'repo'
  const dir = join(root, 'claude', 'projects', project)
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${opts.id ?? 'session-a'}.jsonl`)
  await writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8')
  return file
}

describe('Claude CLI transcript importer', () => {
  it('scans a session file, exposes preview/cwd, and hides the absolute path', async () => {
    await fixture([
      userLine('u1', 'hello'),
      { type: 'last-prompt', lastPrompt: 'hello' },
    ])
    const rows = await scanClaudeCliTranscripts()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ sourceId: 'session-a', cwd: '/repo', preview: 'hello' })
    expect(rows[0].absolutePath).toContain('session-a.jsonl')
  })

  it('filters by cwd with normalized comparison', async () => {
    await fixture([userLine('u1', 'hello', '/repo')], { id: 'a' })
    await fixture([userLine('u2', 'other', '/other')], { id: 'b' })
    expect((await scanClaudeCliTranscripts({ cwd: '/repo' })).map((r) => r.sourceId)).toEqual(['a'])
  })

  it('converts through the same converter as adopt and leaves the source byte-identical', async () => {
    const file = await fixture([userLine('u1', 'hello')])
    const candidate = (await scanClaudeCliTranscripts())[0]
    const before = await readFile(file)
    const proposal = await createClaudeCliImporter().convert(candidate)
    expect(proposal.ok).toBe(true)
    if (!proposal.ok) throw new Error('narrow')
    expect(proposal.events.map((e) => e.type)).toEqual(['user/message'])
    const expected = await convertCliTranscript([userLine('u1', 'hello')], { id: 'session-a', cwd: '/repo' })
    if (!expected.ok) throw new Error('fixture refused')
    expect(proposal.events).toEqual(expected.events)
    expect(await readFile(file)).toEqual(before)
  })

  it('refuses a malformed transcript as a whole', async () => {
    await fixture([userLine('u1', 'hello'), { type: 'mystery-line' }])
    const candidate = (await scanClaudeCliTranscripts())[0]
    const proposal = await createClaudeCliImporter().convert(candidate)
    expect(proposal).toMatchObject({ ok: false })
    if (proposal.ok) throw new Error('narrow')
    expect(proposal.reason).toMatch(/mystery-line/)
  })
})
