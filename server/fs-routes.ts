// Directory browsing + folder creation for the "pick a working directory" UI.
//
// This is not a general file-browser API — we only list sub-directories,
// refuse to return file contents, and apply minimal hardening:
//   - path is normalized (resolves .., removes ./)
//   - hidden dirs (starting with .) hidden by default, toggle via ?hidden=1
//   - no symlink following beyond the immediate read (Node's readdir follows
//     the outer path naturally; we check each entry's Dirent.isDirectory())
//
// Since the server is intended to run locally as the same user as the person
// driving the browser, this is treated as an authorization-free "show me my
// own home" tool, not a sandboxed file API.
//
// The single write operation is POST /mkdir (create one sub-directory); it
// follows the same local-same-user trust model as the read paths.

import { Hono, type Context } from 'hono'
import { HttpError, createErrorHandler } from './errors.js'
import { safeJson } from './routes/index.js'
import { serverDefaultCwd } from './default-cwd.js'
import { readdir, stat, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve as resolvePath, sep } from 'node:path'

interface DirEntry {
  name: string
  path: string
  isDir: boolean
}

/** Validate that a `path` query param is present and absolute.
 *  Returns the resolved path or an error Response. */
function requireAbsPath(raw: string | undefined, c: Context): { path: string } | { error: Response } {
  if (!raw) return { error: c.json({ error: 'path query param is required' }, 400) }
  if (!isAbsolute(raw)) return { error: c.json({ error: 'path must be absolute' }, 400) }
  return { path: resolvePath(raw) }
}

/** Map a filesystem errno to the appropriate JSON error response. */
function fsError(c: Context, err: unknown, notFoundMsg: string) {
  const code = (err as NodeJS.ErrnoException).code
  // ENOTDIR (an ancestor is a regular file) is as unusable as ENOENT for
  // directory purposes — both mean "no such path", not a server fault.
  if (code === 'ENOENT' || code === 'ENOTDIR') return c.json({ error: notFoundMsg }, 404)
  if (code === 'EACCES' || code === 'EPERM') return c.json({ error: 'permission denied' }, 403)
  return c.json({ error: (err as Error).message }, 500)
}

/** Validate a single folder name for /mkdir. Returns an error message, or null when valid.
 *  Single-level only: no separators, no traversal, no Windows-illegal chars. */
export function validateFolderName(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return 'name is required'
  if (trimmed === '.' || trimmed === '..') return '"." and ".." are not allowed'
  if (/[. ]$/.test(name)) return 'name must not end with a space or dot'
  if (/[\\/]/.test(trimmed)) return 'name must not contain path separators'
  // eslint-disable-next-line no-control-regex -- control chars are intentionally rejected per spec
  if (/[<>:"|?*\x00-\x1f]/.test(trimmed)) return 'name contains illegal characters'
  return null
}

export function buildFsRouter(): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[fs]'))

  // Default starting points for the picker.
  app.get('/home', (c) => {
    return c.json({
      home: homedir(),
      // The host's resolved default workspace, not a fresh process.cwd() — the
      // picker's start point and the new-session prefill must agree.
      cwd: serverDefaultCwd(),
      sep,
    })
  })

  // List a directory's sub-directories.
  app.get('/list', async (c) => {
    const showHidden = c.req.query('hidden') === '1'
    const raw = c.req.query('path')
    // On Windows `/` is the virtual "This PC" view (the drive list), not a
    // real directory: path.resolve('/') would collapse it to the cwd drive.
    if (process.platform === 'win32' && raw === WIN_DRIVES_PATH) {
      return c.json({ path: WIN_DRIVES_PATH, parent: null, entries: await listWindowsDrives() })
    }
    const check = requireAbsPath(raw, c)
    if ('error' in check) return check.error
    const { path } = check

    let entries: DirEntry[]
    try {
      const st = await stat(path)
      if (!st.isDirectory()) return c.json({ error: 'not a directory' }, 400)
      const dirents = await readdir(path, { withFileTypes: true })
      entries = dirents
        .filter((d) => (showHidden || !d.name.startsWith('.')) && d.isDirectory())
        .map<DirEntry>((d) => ({
          name: d.name,
          path: resolvePath(path, d.name),
          isDir: true,
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
    } catch (err) {
      return fsError(c, err, 'no such directory')
    }

    return c.json({
      path,
      parent: parentOf(path),
      entries,
    })
  })

  // Resolve a path to its containing directory. Useful for the
  // drag-to-new-session UX: the browser's file drop gives us a path
  // that might be either a directory or a file; the frontend sends
  // it here and gets back a valid cwd (the file's dirname, if the
  // path points at a file). Also returns isDirectory so the caller
  // can tell us if it's already a directory.
  app.get('/resolve-cwd', async (c) => {
    const check = requireAbsPath(c.req.query('path'), c)
    if ('error' in check) return check.error
    const { path } = check

    try {
      const st = await stat(path)
      if (st.isDirectory()) {
        return c.json({ cwd: path, resolvedFromFile: false })
      }
      // It's a regular file / symlink / etc. — walk one level up.
      return c.json({ cwd: dirname(path), resolvedFromFile: true })
    } catch (err) {
      return fsError(c, err, 'no such path')
    }
  })

  // Create a single sub-directory under `parent`. Single-level only: the
  // name is validated (no separators, no traversal, no Windows-illegal
  // chars). Existence is pre-checked so we return 409 rather than relying
  // on EEXIST errno. Same local-same-user trust model as the read routes.
  app.post('/mkdir', async (c) => {
    // safeJson enforces the JSON Content-Type (415). Any other parse failure
    // keeps this route's historical 400 'parent and name are required'.
    const body = await safeJson<{ parent?: unknown; name?: unknown }>(c.req).catch((err: unknown) => {
      if (err instanceof HttpError && err.status === 415) throw err
      return null
    })
    if (!body || typeof body.parent !== 'string' || typeof body.name !== 'string') {
      return c.json({ error: 'parent and name are required' }, 400)
    }
    // The Windows drives view is virtual — there is no directory to create
    // a folder in (resolvePath('/') would silently target the cwd drive).
    if (process.platform === 'win32' && body.parent === WIN_DRIVES_PATH) {
      return c.json({ error: 'cannot create a folder in the drives view' }, 400)
    }
    const parentCheck = requireAbsPath(body.parent, c)
    if ('error' in parentCheck) return parentCheck.error
    const { path: parent } = parentCheck

    const nameErr = validateFolderName(body.name)
    if (nameErr) return c.json({ error: nameErr }, 400)

    const target = resolvePath(parent, body.name.trim())

    try {
      const parentStat = await stat(parent)
      if (!parentStat.isDirectory()) return c.json({ error: 'parent is not a directory' }, 400)
      // Pre-check existence so we can return a clean 409.
      try {
        await stat(target)
        return c.json({ error: 'already exists' }, 409)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      await mkdir(target, { recursive: false })
      return c.json({ path: target }, 201)
    } catch (err) {
      return fsError(c, err, 'parent directory not found')
    }
  })

  return app
}

/** Sentinel path for the Windows "This PC" view: a virtual directory whose
 *  entries are the machine's drive roots. `/` is not a real Windows
 *  directory (it resolves to the cwd drive), so it is free to carry this
 *  meaning and reads naturally in the path input. */
const WIN_DRIVES_PATH = '/'

/** Enumerate available drive roots (C:\, D:\, …). Empty optical/floppy bays
 *  and stale network mounts throw on stat and are skipped. */
async function listWindowsDrives(): Promise<DirEntry[]> {
  const letters = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ')
  const found = await Promise.all(letters.map(async (letter) => {
    const root = `${letter}:\\`
    try {
      const st = await stat(root)
      return st.isDirectory() ? { name: root, path: root, isDir: true } : null
    } catch {
      return null
    }
  }))
  return found.filter((e): e is DirEntry => e !== null)
}

function parentOf(p: string): string | null {
  // A drive root's parent is the virtual drives view, not itself — without
  // this the picker dead-ends at D:\ and can never reach the other drives.
  if (process.platform === 'win32' && /^[A-Za-z]:\\$/.test(p)) return WIN_DRIVES_PATH
  const parent = resolvePath(p, '..')
  return parent === p ? null : parent
}
