// One-directory listing for the side panel's Files page.
//
// Read-only and bounded: names + types + sizes, never contents. The caller
// passes the session cwd (live OR dormant — the same resolver as file-search)
// and a cwd-relative path. Containment is enforced on REAL paths: both the
// root and the target are realpath'd before `isPathInside`, so a symlinked
// directory that points outside the cwd is refused rather than listed.

import { readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isPathInside, validateRelativePath } from '../shared/app-plugins/path-security.js'
import type { WorkspaceListEntry, WorkspaceListResult } from '../shared/workspace-list.js'
import { WORKSPACE_LIST_MAX_ENTRIES } from '../shared/workspace-list.js'
import { HttpError } from './errors.js'
import { runGit, isInsideWorkTree } from './git.js'

const IS_WINDOWS = process.platform === 'win32'

/** Directory names never worth a tree row (VCS internals). */
const HIDDEN_NAMES = new Set(['.git'])

/** Resolve and validate `rel` under `cwd`. Returns both real paths. */
async function resolveInside(cwd: string, rel: string): Promise<{ root: string; target: string }> {
  const raw = rel.replace(/\\/g, '/')
  const normalized = raw.replace(/^\/+|\/+$/g, '')
  // Validate BEFORE stripping the leading slash: `/tmp/x` must stay an
  // absolute-path rejection (400), not silently become the relative `tmp/x`
  // and 404 when nothing matches under the root.
  if (raw !== '') {
    const issue = validateRelativePath(raw, { isWindows: IS_WINDOWS })
    if (issue) throw new HttpError(400, `invalid path: ${issue}`)
  }
  let root: string
  try {
    root = await realpath(cwd)
  } catch {
    throw new HttpError(404, 'session working directory is missing')
  }
  let target: string
  try {
    target = await realpath(normalized ? join(root, normalized) : root)
  } catch {
    throw new HttpError(404, 'directory not found')
  }
  if (!isPathInside(target, root, { isWindows: IS_WINDOWS })) {
    throw new HttpError(403, 'path escapes the session working directory')
  }
  return { root, target }
}

/** Names git ignores among `names` (relative to `dirRel`). Empty when the
 *  directory is not in a work tree or git is unavailable — ignored marks are
 *  a hint, never a gate. */
async function ignoredNames(root: string, dirRel: string, names: string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set()
  try {
    if (!(await isInsideWorkTree(root))) return new Set()
    const prefix = dirRel ? `${dirRel}/` : ''
    const input = names.map((n) => `${prefix}${n}`).join('\n') + '\n'
    const { stdout } = await runGit(root, ['check-ignore', '--stdin'], { stdin: input, allowAnyExitCode: true, noOptionalLocks: true })
    const out = new Set<string>()
    for (const line of stdout.split('\n')) {
      const rel = line.trim().replace(/\/$/, '')
      if (!rel) continue
      out.add(rel.slice(prefix.length))
    }
    return out
  } catch {
    return new Set()
  }
}

export async function listWorkspaceDir(cwd: string, rel: string): Promise<WorkspaceListResult> {
  const { root, target } = await resolveInside(cwd, rel)
  const dirRel = rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  let dirents
  try {
    dirents = await readdir(target, { withFileTypes: true })
  } catch {
    throw new HttpError(404, 'directory not found')
  }
  const visible = dirents.filter((d) => !HIDDEN_NAMES.has(d.name))
  const truncated = visible.length > WORKSPACE_LIST_MAX_ENTRIES
  const entries: WorkspaceListEntry[] = []
  for (const d of visible) {
    let type: WorkspaceListEntry['type'] = d.isDirectory() ? 'dir' : 'file'
    let size: number | undefined
    if (d.isSymbolicLink() || d.isFile()) {
      try {
        const st = await stat(join(target, d.name))
        type = st.isDirectory() ? 'dir' : 'file'
        if (!st.isDirectory()) size = st.size
      } catch {
        // Dangling link: list it as a file the preview will fail to read.
      }
    }
    entries.push({ name: d.name, type, ...(size === undefined ? {} : { size }) })
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1))
  const kept = entries.slice(0, WORKSPACE_LIST_MAX_ENTRIES)
  const ignored = await ignoredNames(root, dirRel, kept.map((e) => e.name))
  for (const entry of kept) if (ignored.has(entry.name)) entry.ignored = true
  return { path: dirRel, root, entries: kept, truncated }
}
