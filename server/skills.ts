import { promises as fs, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import { claudeConfigDir } from './claude-config-dir.js'
import { MAX_SKILL_IMPORT_TOTAL_BYTES } from './constants.js'

const log = createLogger('skills-core')
import type { SkillImportFile, SkillRecord, SkillRootInfo, SkillScope, SkillValidationResponse } from '../shared/skills.js'
import { MAX_SKILL_BYTES, SKILL_SOURCE_FILE, VALID_SKILL_NAME, isWritableSkillScope, parseSkillFrontmatter } from '../shared/skills.js'

// The SKILL.md frontmatter parser + size cap live in shared/skills.ts
// (neutral, host-free); this module re-exports them so host consumers can
// keep importing from here.
export { MAX_SKILL_BYTES, parseSkillFrontmatter } from '../shared/skills.js'
export type { ParsedSkillFrontmatter } from '../shared/skills.js'

const SKILL_FILE = 'SKILL.md'
const MAX_SKILL_IMPORT_FILES = 200

export interface SkillWriteInput {
  scope: SkillScope
  cwd?: string
  name: string
  description?: string
  content?: string
}

export interface SkillUpdateInput {
  scope: SkillScope
  cwd?: string
  name: string
  content: string
}

export interface SkillImportPathInput {
  scope: SkillScope
  cwd?: string
  path: string
  name?: string
  overwrite?: boolean
}

export interface SkillImportFilesInput {
  scope: SkillScope
  cwd?: string
  name?: string
  files: SkillImportFile[]
  overwrite?: boolean
}

export interface SkillImportResult {
  skill: SkillRecord
  importedFiles: number
}

interface PreparedImportFile {
  relativePath: string
  data: Buffer
}
function isSkillScope(value: unknown): value is SkillScope {
  return isWritableSkillScope(value)
}

function normalizeCwd(cwd?: string): string {
  return resolve(cwd && cwd.trim() ? cwd : process.cwd())
}

function skillRoot(scope: SkillScope, cwd?: string): string {
  if (scope === 'user') return resolve(claudeConfigDir(), 'skills')
  // The shared-convention user root is home-relative by design — it is NOT
  // relocated by CLAUDE_CONFIG_DIR (that variable owns Claude-native state).
  if (scope === 'agents-user') return resolve(homedir(), '.agents', 'skills')
  if (scope === 'agents-project') return resolve(normalizeCwd(cwd), '.agents', 'skills')
  return resolve(normalizeCwd(cwd), '.claude', 'skills')
}

function ensureInside(root: string, target: string): void {
  const rel = relative(root, target)
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return
  throw new HttpError(400, 'Path escapes skills root')
}

function assertValidSkillName(name: string): string {
  const trimmed = name.trim()
  if (!VALID_SKILL_NAME.test(trimmed)) {
    throw new HttpError(400, 'Skill name must start with a letter or number and contain only letters, numbers, dot, dash, or underscore')
  }
  if (trimmed === '.' || trimmed === '..') throw new HttpError(400, 'Invalid skill name')
  return trimmed
}

function defaultSkillContent(name: string, description?: string): string {
  const desc = description?.trim() || `Use the ${name} skill.`
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n\n${desc}\n`
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.access(path)
    return true
  } catch {
    return false
  }
}

/** Read the `.crw-source.json` provenance sidecar from an installed skill
 *  directory. Missing or malformed files mean "no provenance" (folder
 *  imports, hand-written skills) — never an error. */
async function readSkillSource(dir: string): Promise<SkillRecord['source']> {
  try {
    const raw = await fs.readFile(resolve(dir, SKILL_SOURCE_FILE), 'utf8')
    const parsed = JSON.parse(raw) as { source?: unknown; relativePath?: unknown; lastSha?: unknown }
    if (typeof parsed.source !== 'string' || typeof parsed.relativePath !== 'string' || typeof parsed.lastSha !== 'string') {
      return undefined
    }
    return { source: parsed.source, relativePath: parsed.relativePath, lastSha: parsed.lastSha }
  } catch {
    return undefined
  }
}

async function readSkill(scope: SkillScope, name: string, cwd?: string, includeContent = false): Promise<SkillRecord> {
  const root = skillRoot(scope, cwd)
  const safeName = assertValidSkillName(name)
  const dir = resolve(root, safeName)
  const file = resolve(dir, SKILL_FILE)
  ensureInside(root, dir)
  ensureInside(root, file)
  let stat
  try {
    stat = await fs.stat(file)
  } catch {
    throw new HttpError(404, 'Skill not found')
  }
  if (!stat.isFile()) throw new HttpError(404, 'Skill not found')
  if (stat.size > MAX_SKILL_BYTES) throw new HttpError(413, 'Skill file is too large')
  const content = await fs.readFile(file, 'utf8')
  const parsed = parseSkillFrontmatter(content)
  const frontmatterName = parsed.name?.trim() || safeName
  const errors = [...parsed.errors]
  if (parsed.name && parsed.name !== safeName) errors.push(`frontmatter.name must match directory name (${safeName})`)
  const source = await readSkillSource(dir)
  return {
    scope,
    name: frontmatterName,
    description: parsed.description ?? '',
    path: file,
    relativePath: relative(normalizeCwd(cwd), file),
    readOnly: false,
    valid: errors.length === 0,
    errors,
    updatedAt: stat.mtimeMs,
    size: stat.size,
    ...(parsed.disableModelInvocation !== undefined ? { disableModelInvocation: parsed.disableModelInvocation } : {}),
    ...(parsed.userInvocable !== undefined ? { userInvocable: parsed.userInvocable } : {}),
    ...(parsed.argumentHint !== undefined ? { argumentHint: parsed.argumentHint } : {}),
    ...(includeContent ? { content } : {}),
    ...(source ? { source } : {}),
  }
}

function isMissingDir(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code
  return code === 'ENOENT'
}

interface ScopeListing {
  skills: SkillRecord[]
  incomplete: boolean
}

async function listScope(scope: SkillScope, cwd?: string): Promise<ScopeListing> {
  const root = skillRoot(scope, cwd)
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (err) {
    // ENOENT is the normal "no skills root here" case; any other failure
    // (permission/I/O, or the root path is not a directory) means discovery
    // could not check this scope and is reported incomplete.
    if (isMissingDir(err)) return { skills: [], incomplete: false }
    log.warn(`listScope readdir failed scope=${scope} root=${root}: ${(err as Error).message ?? err}`)
    return { skills: [], incomplete: true }
  }
  const skills: SkillRecord[] = []
  let incomplete = false
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = basename(entry.name)
    if (!VALID_SKILL_NAME.test(name)) continue
    try {
      skills.push(await readSkill(scope, name, cwd, false))
    } catch (err) {
      if (err instanceof HttpError && err.status === 413) {
        const file = resolve(root, name, SKILL_FILE)
        skills.push({
          scope,
          name,
          description: '',
          path: file,
          relativePath: relative(normalizeCwd(cwd), file),
          readOnly: false,
          valid: false,
          errors: ['Skill file is too large'],
        })
      } else {
        // A skill directory whose SKILL.md could not be read (race, I/O) is
        // skipped, but discovery is reported incomplete for this pass.
        log.warn(`listScope read failed scope=${scope} name=${name}: ${(err as Error).message ?? err}`)
        incomplete = true
      }
    }
  }
  return {
    skills: skills.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope)),
    incomplete,
  }
}

export function getSkillRoots(cwd?: string): SkillRootInfo[] {
  return [
    { scope: 'agents-user', path: skillRoot('agents-user'), writable: true },
    { scope: 'user', path: skillRoot('user'), writable: true },
    { scope: 'agents-project', path: skillRoot('agents-project', cwd), writable: true },
    { scope: 'project', path: skillRoot('project', cwd), writable: true },
  ]
}

/** Realpath for dedup, or null when it cannot be resolved. A failed realpath
 *  means dedup is impossible for that path — the record is kept (§5.8 VXt:
 *  resolution failure keeps the skill but abandons dedup, with a warning). */
function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

export async function listSkills(
  cwd?: string,
  contributed: readonly SkillRecord[] = [],
): Promise<{ roots: SkillRootInfo[]; skills: SkillRecord[]; incomplete?: true }> {
  // Scan order IS the same-name precedence contract: the native catalog
  // dedupes last-wins, so project .claude > project .agents > user .claude >
  // user .agents (client-native wins a level, project wins over user).
  const results = await Promise.all([
    listScope('agents-user', cwd),
    listScope('user', cwd),
    listScope('agents-project', cwd),
    listScope('project', cwd),
  ])
  const incomplete = results.some((result) => result.incomplete)
  const skills = results.flatMap((result) => result.skills)
  if (contributed.length > 0) {
    // The writable user/project record wins a realpath collision (§5.8 Eze:
    // contributed skills dedup against the user-level realpath set first).
    const claimed = new Set<string>()
    for (const record of skills) {
      const real = realpathOrNull(record.path)
      if (real !== null) claimed.add(real)
    }
    for (const record of contributed) {
      const real = realpathOrNull(record.path)
      if (real !== null && claimed.has(real)) continue
      skills.push(record)
      if (real !== null) claimed.add(real)
    }
  }
  // roots stays the four writable roots — contributed skills add no root.
  return {
    roots: getSkillRoots(cwd),
    skills,
    ...(incomplete ? { incomplete: true as const } : {}),
  }
}

export async function getSkill(scope: SkillScope, name: string, cwd?: string): Promise<SkillRecord> {
  if (!isSkillScope(scope)) throw new HttpError(400, 'scope must be user, project, agents-user or agents-project')
  return readSkill(scope, name, cwd, true)
}

export function validateSkillContent(content: string, expectedName?: string): SkillValidationResponse {
  const errors: string[] = []
  if (content.length > MAX_SKILL_BYTES) errors.push('Skill file is too large')
  const parsed = parseSkillFrontmatter(content)
  errors.push(...parsed.errors)
  if (expectedName && parsed.name && parsed.name !== expectedName) {
    errors.push(`frontmatter.name must match directory name (${expectedName})`)
  }
  return {
    ok: errors.length === 0,
    errors,
    name: parsed.name,
    description: parsed.description,
  }
}

export async function createSkill(input: SkillWriteInput): Promise<SkillRecord> {
  if (!isSkillScope(input.scope)) throw new HttpError(400, 'scope must be user, project, agents-user or agents-project')
  const name = assertValidSkillName(input.name)
  const content = input.content ?? defaultSkillContent(name, input.description)
  const validation = validateSkillContent(content, name)
  if (!validation.ok) throw new HttpError(400, validation.errors.join('; '))

  const root = skillRoot(input.scope, input.cwd)
  const dir = resolve(root, name)
  const file = resolve(dir, SKILL_FILE)
  ensureInside(root, dir)
  ensureInside(root, file)
  if (await fileExists(file)) throw new HttpError(409, 'Skill already exists')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(file, content, 'utf8')
  return readSkill(input.scope, name, input.cwd, true)
}

export async function updateSkill(input: SkillUpdateInput): Promise<SkillRecord> {
  if (!isSkillScope(input.scope)) throw new HttpError(400, 'scope must be user, project, agents-user or agents-project')
  const name = assertValidSkillName(input.name)
  const validation = validateSkillContent(input.content, name)
  if (!validation.ok) throw new HttpError(400, validation.errors.join('; '))

  const root = skillRoot(input.scope, input.cwd)
  const dir = resolve(root, name)
  const file = resolve(dir, SKILL_FILE)
  ensureInside(root, dir)
  ensureInside(root, file)
  if (!(await fileExists(file))) throw new HttpError(404, 'Skill not found')
  await fs.writeFile(file, input.content, 'utf8')
  return readSkill(input.scope, name, input.cwd, true)
}

function safeImportRelativePath(rawPath: string): string {
  const normalized = rawPath.replaceAll('\\', '/').replace(/^\/+/, '')
  if (!normalized || /^[A-Za-z]:/.test(normalized) || normalized.includes(':') || normalized.includes('\0')) {
    throw new HttpError(400, 'Invalid import file path')
  }
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) {
    throw new HttpError(400, 'Invalid import file path')
  }
  return parts.join('/')
}

function decodeImportFile(file: SkillImportFile): PreparedImportFile {
  if (!file || typeof file.path !== 'string' || typeof file.data !== 'string' || file.encoding !== 'base64') {
    throw new HttpError(400, 'files must contain { path, data, encoding: "base64" } entries')
  }
  const payload = file.data.includes('base64,') ? file.data.slice(file.data.indexOf('base64,') + 'base64,'.length) : file.data
  const compact = payload.replace(/\s/g, '')
  if (compact.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new HttpError(400, `Invalid base64 data for ${file.path}`)
  }
  return { relativePath: safeImportRelativePath(file.path), data: Buffer.from(compact, 'base64') }
}

function normalizeImportFiles(files: SkillImportFile[]): { files: PreparedImportFile[]; suggestedName?: string } {
  if (!Array.isArray(files) || files.length === 0) throw new HttpError(400, 'files are required')
  if (files.length > MAX_SKILL_IMPORT_FILES) throw new HttpError(413, 'Too many files in skill import')

  const decoded = files.map(decodeImportFile)
  const skillFilePaths = decoded
    .map((file) => file.relativePath)
    .filter((filePath) => filePath === SKILL_FILE || filePath.endsWith(`/${SKILL_FILE}`))
  if (skillFilePaths.length === 0) throw new HttpError(400, 'Imported directory must contain SKILL.md')

  let prefix = ''
  if (!skillFilePaths.includes(SKILL_FILE)) {
    const prefixes = [...new Set(skillFilePaths.map((filePath) => filePath.slice(0, -SKILL_FILE.length).replace(/\/$/, '')))]
    if (prefixes.length !== 1) throw new HttpError(400, 'Import exactly one skill directory at a time')
    prefix = prefixes[0]
  }

  let total = 0
  const seen = new Set<string>()
  const normalized: PreparedImportFile[] = []
  for (const file of decoded) {
    if (prefix && file.relativePath !== prefix && !file.relativePath.startsWith(`${prefix}/`)) {
      throw new HttpError(400, 'All imported files must belong to the selected skill directory')
    }
    const relativePath = prefix ? file.relativePath.slice(prefix.length + 1) : file.relativePath
    if (!relativePath) continue
    const safePath = safeImportRelativePath(relativePath)
    if (seen.has(safePath)) throw new HttpError(400, `Duplicate import file: ${safePath}`)
    seen.add(safePath)
    total += file.data.byteLength
    if (total > MAX_SKILL_IMPORT_TOTAL_BYTES) throw new HttpError(413, 'Skill import is too large')
    normalized.push({ relativePath: safePath, data: file.data })
  }
  if (!normalized.some((file) => file.relativePath === SKILL_FILE)) {
    throw new HttpError(400, 'Imported directory must contain SKILL.md')
  }
  const suggestedName = prefix ? basename(prefix) : undefined
  return { files: normalized, suggestedName }
}

function fallbackSkillName(name: string | undefined): string | undefined {
  if (!name) return undefined
  try {
    return assertValidSkillName(name)
  } catch {
    return undefined
  }
}

function resolveImportedSkillName(content: string, explicitName?: string, fallbackName?: string): string {
  const parsed = parseSkillFrontmatter(content)
  const name = explicitName?.trim()
    ? assertValidSkillName(explicitName)
    : parsed.name?.trim() || fallbackSkillName(fallbackName)
  if (!name) throw new HttpError(400, 'Skill name is required when SKILL.md has no frontmatter.name')
  const validation = validateSkillContent(content, name)
  if (!validation.ok) throw new HttpError(400, validation.errors.join('; '))
  return name
}

async function installPreparedFiles(
  scope: SkillScope,
  cwd: string | undefined,
  name: string,
  files: PreparedImportFile[],
  overwrite?: boolean,
): Promise<SkillImportResult> {
  const root = skillRoot(scope, cwd)
  const dir = resolve(root, name)
  ensureInside(root, dir)
  if ((await fileExists(dir)) && !overwrite) throw new HttpError(409, 'Skill already exists')
  const temp = resolve(root, `.${name}.import-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  ensureInside(root, temp)
  await fs.rm(temp, { recursive: true, force: true })
  await fs.mkdir(temp, { recursive: true })
  try {
    for (const file of files) {
      const dest = resolve(temp, file.relativePath)
      ensureInside(temp, dest)
      await fs.mkdir(dirname(dest), { recursive: true })
      await fs.writeFile(dest, file.data)
    }
    if (await fileExists(dir)) await fs.rm(dir, { recursive: true, force: true })
    await fs.rename(temp, dir)
  } catch (err) {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  return { skill: await readSkill(scope, name, cwd, true), importedFiles: files.length }
}

async function collectSourceFiles(sourceDir: string, currentDir = sourceDir, state = { count: 0, total: 0 }): Promise<PreparedImportFile[]> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true })
  const files: PreparedImportFile[] = []
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new HttpError(400, 'Skill import cannot include symbolic links')
    const absolutePath = resolve(currentDir, entry.name)
    const relativePath = safeImportRelativePath(relative(sourceDir, absolutePath))
    if (entry.isDirectory()) {
      files.push(...await collectSourceFiles(sourceDir, absolutePath, state))
      continue
    }
    if (!entry.isFile()) continue
    const stat = await fs.stat(absolutePath)
    state.count += 1
    state.total += stat.size
    if (state.count > MAX_SKILL_IMPORT_FILES) throw new HttpError(413, 'Too many files in skill import')
    if (state.total > MAX_SKILL_IMPORT_TOTAL_BYTES) throw new HttpError(413, 'Skill import is too large')
    files.push({ relativePath, data: await fs.readFile(absolutePath) })
  }
  return files
}

export async function importSkillFromPath(input: SkillImportPathInput): Promise<SkillImportResult> {
  if (!isSkillScope(input.scope)) throw new HttpError(400, 'scope must be user, project, agents-user or agents-project')
  if (typeof input.path !== 'string' || !input.path.trim()) throw new HttpError(400, 'path is required')
  if (!isAbsolute(input.path)) throw new HttpError(400, 'path must be absolute')
  const sourceDir = resolve(input.path)
  const stat = await fs.stat(sourceDir).catch(() => null)
  if (!stat || !stat.isDirectory()) throw new HttpError(400, 'path must be a directory')
  const skillFile = resolve(sourceDir, SKILL_FILE)
  const skillStat = await fs.stat(skillFile).catch(() => null)
  if (!skillStat || !skillStat.isFile()) throw new HttpError(400, 'Selected directory must contain SKILL.md')
  if (skillStat.size > MAX_SKILL_BYTES) throw new HttpError(413, 'Skill file is too large')
  const skillContent = await fs.readFile(skillFile, 'utf8')
  const name = resolveImportedSkillName(skillContent, input.name, basename(sourceDir))
  const files = await collectSourceFiles(sourceDir)
  if (!files.some((file) => file.relativePath === SKILL_FILE)) throw new HttpError(400, 'Selected directory must contain SKILL.md')
  return installPreparedFiles(input.scope, input.cwd, name, files, input.overwrite)
}

export async function importSkillFiles(input: SkillImportFilesInput): Promise<SkillImportResult> {
  if (!isSkillScope(input.scope)) throw new HttpError(400, 'scope must be user, project, agents-user or agents-project')
  const normalized = normalizeImportFiles(input.files)
  const skillFile = normalized.files.find((file) => file.relativePath === SKILL_FILE)
  if (!skillFile) throw new HttpError(400, 'Imported directory must contain SKILL.md')
  if (skillFile.data.byteLength > MAX_SKILL_BYTES) throw new HttpError(413, 'Skill file is too large')
  const skillContent = skillFile.data.toString('utf8')
  const name = resolveImportedSkillName(skillContent, input.name, normalized.suggestedName)
  return installPreparedFiles(input.scope, input.cwd, name, normalized.files, input.overwrite)
}
export async function deleteSkill(scope: SkillScope, name: string, cwd?: string): Promise<void> {
  if (!isSkillScope(scope)) throw new HttpError(400, 'scope must be user, project, agents-user or agents-project')
  const safeName = assertValidSkillName(name)
  const root = skillRoot(scope, cwd)
  const dir = resolve(root, safeName)
  ensureInside(root, dir)
  if (!(await fileExists(dir))) throw new HttpError(404, 'Skill not found')
  await fs.rm(dir, { recursive: true, force: true })
}
