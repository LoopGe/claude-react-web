// The plugin store: where an installed plugin's FILES live.
//
// Until now an install record pointed at the directory the plugin came from
// (a local folder, or a subdir of a cloned marketplace). That made the source
// directory load-bearing: deleting the clone or the author's folder broke an
// installed plugin. The store fixes the ownership: install copies the files it
// needs into `<stateDir>/plugin-store/<id>/<version>/`, and the record points
// there. The source directory becomes provenance only (`sourceDir`), never a
// runtime dependency.
//
// Layout (one directory per id, one per version, so a rollback is a pointer
// flip rather than a reinstall):
//
//   <stateDir>/plugin-store/<id>/<version>/<plugin files>
//   <stateDir>/plugin-store/<id>/active.json   { version, updatedAt }
//
// WHAT IS COPIED
//
// A whitelist, not the whole tree. A plugin directory is arbitrary content
// from an arbitrary author; copying it wholesale would drag in `src/`,
// `node_modules/` (hundreds of MB), `.git/` and whatever else happened to sit
// there. Only the manifest, its declared runtime entries' build output, the
// assets and the licence/readme are installed:
//
//   crw-plugin.json, package.json, LICENSE*, README*   (top level)
//   dist/**, assets/**                                  (build output)
//
// Everything else is skipped — including any directory named `node_modules` or
// starting with `.`. Symlinks are REFUSED rather than followed: a marketplace
// clone is untrusted input and git happily stores symlinks, so following one
// is how a copy escapes the plugin dir.
//
// The copy is staged into a temp directory and renamed into place, so a
// half-copied version is never visible under its real name.

import { promises as fs } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

/** Directory name under the state dir. */
export const PLUGIN_STORE_DIR = 'plugin-store'
const ACTIVE_FILE = 'active.json'

/** Copy budget. Generous for a real plugin (system-stats ships a 700 KB
 *  bundle; a plugin with images lands in the low MBs), tight enough that a
 *  malicious or broken source cannot fill the disk during install. */
export const STORE_LIMITS = {
  files: 4000,
  fileBytes: 32 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
}

export interface StagedVersion {
  id: string
  version: string
  /** Absolute path of the version directory. */
  dir: string
  /** Relative (POSIX) paths copied, sorted — diagnostics + tests. */
  files: string[]
  bytes: number
}

export interface StageInput {
  id: string
  version: string
  /** Directory the plugin was installed from. */
  sourceDir: string
  /** sha256 of the source `crw-plugin.json` the caller validated. When set,
   *  the copy is verified BEFORE it replaces the existing version dir, so a
   *  source that changed between inspect and install cannot clobber a good
   *  copy with an unvalidated manifest. */
  expectManifestHash?: string
}

/** Reverse-DNS id: lowercase, dot/hyphen separated, no separators, no `..`. */
export function isStoreId(id: string): boolean {
  return (
    /^[a-z0-9][a-z0-9.-]*$/.test(id) &&
    id.length <= 214 &&
    !id.includes('..') &&
    !id.includes('/') &&
    !id.includes('\\')
  )
}

/** A semver-ish version, safe as a directory name. */
export function isStoreVersion(version: string): boolean {
  return (
    /^[0-9][0-9A-Za-z.+-]*$/.test(version) &&
    version.length <= 64 &&
    !version.includes('..')
  )
}

/** Is this relative (POSIX) path part of the install? `..` segments are
 *  rejected outright so a whitelisted prefix cannot be used to step out. */
export function isStoredPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\\')) return false
  if (rel.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) return false
  if (rel === 'crw-plugin.json' || rel === 'package.json') return true
  if (/^(LICENSE|README)(\.\w+)?$/.test(rel)) return true
  return rel.startsWith('dist/') || rel.startsWith('assets/')
}

/** Directories never walked, at any depth. */
function isSkippedDir(name: string): boolean {
  return name === 'node_modules' || name.startsWith('.')
}

export class PluginStore {
  /** Absolute store root. */
  readonly root: string

  constructor(stateDir: string) {
    this.root = resolve(stateDir, PLUGIN_STORE_DIR)
  }

  /** Debug helper: publish the resolved version dir (no I/O). */
  versionDir(id: string, version: string): string {
    this.assertNames(id, version)
    return join(this.root, id, version)
  }

  /** Copy a plugin's whitelisted files into `<id>/<version>/`, replacing any
   *  previous content for that exact version. The source is only ever read. */
  async stage(input: StageInput): Promise<StagedVersion> {
    this.assertNames(input.id, input.version)
    const pluginDir = join(this.root, input.id)
    const finalDir = join(pluginDir, input.version)
    await fs.mkdir(pluginDir, { recursive: true })

    const tmpDir = join(pluginDir, `.tmp-${input.version}-${randomUUID().slice(0, 8)}`)
    const copied = await copyWhitelisted(input.sourceDir, tmpDir)
    if (!copied.files.includes('crw-plugin.json')) {
      await removeTree(tmpDir)
      throw new Error(`plugin store: ${input.sourceDir} has no crw-plugin.json`)
    }
    if (input.expectManifestHash) {
      const raw = await fs.readFile(join(tmpDir, 'crw-plugin.json'), 'utf8')
      const hash = createHash('sha256').update(raw).digest('hex')
      if (hash !== input.expectManifestHash) {
        await removeTree(tmpDir)
        throw new Error('plugin store: the source changed since it was validated')
      }
    }
    // Swap: stage a `.old` copy aside, put the new tree in place atomically,
    // then drop the old. Rename-over-existing fails on Windows, and a failed
    // rename must not leave the plugin without any version dir at all.
    const backup = join(pluginDir, `.old-${input.version}-${randomUUID().slice(0, 8)}`)
    const hadOld = await exists(finalDir)
    if (hadOld) await fs.rename(finalDir, backup)
    try {
      await fs.rename(tmpDir, finalDir)
    } catch (err) {
      if (hadOld) await fs.rename(backup, finalDir).catch(() => {})
      await removeTree(tmpDir)
      throw err
    }
    if (hadOld) await removeTree(backup)
    return { id: input.id, version: input.version, dir: finalDir, files: copied.files, bytes: copied.bytes }
  }

  /** Point `<id>` at `version`. The pointer is the store's own truth; the
   *  registry's installedVersion mirrors it (and is what the manager re-reads). */
  async setActive(id: string, version: string): Promise<void> {
    this.assertNames(id, version)
    const pluginDir = join(this.root, id)
    const target = join(pluginDir, version)
    if (!(await exists(target))) throw new Error(`plugin store: no version ${version} for ${id}`)
    await fs.mkdir(pluginDir, { recursive: true })
    const tmp = join(pluginDir, `.active-${randomUUID().slice(0, 8)}`)
    const body = JSON.stringify({ version, updatedAt: Date.now() }, null, 2)
    await fs.writeFile(tmp, body, 'utf8')
    await fs.rename(tmp, join(pluginDir, ACTIVE_FILE))
  }

  /** The active version, or null when this id was never stored. */
  async getActive(id: string): Promise<string | null> {
    this.assertNames(id, '0')
    try {
      const raw = await fs.readFile(join(this.root, id, ACTIVE_FILE), 'utf8')
      const parsed = JSON.parse(raw) as { version?: unknown }
      return typeof parsed.version === 'string' && isStoreVersion(parsed.version) ? parsed.version : null
    } catch {
      return null
    }
  }

  /** Absolute dir of the active version, or null. */
  async activeDir(id: string): Promise<string | null> {
    const version = await this.getActive(id)
    return version ? join(this.root, id, version) : null
  }

  /** Versions present on disk, sorted descending (newest first by string
   *  order — callers that need semver ordering do it themselves). */
  async listVersions(id: string): Promise<string[]> {
    this.assertNames(id, '0')
    let entries
    try {
      entries = await fs.readdir(join(this.root, id), { withFileTypes: true })
    } catch {
      return []
    }
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && isStoreVersion(e.name))
      .map((e) => e.name)
      .sort()
      .reverse()
  }

  /** Delete one version. Refuses to delete the active one — a rollback target
   *  that is live would leave the record pointing at nothing. */
  async removeVersion(id: string, version: string): Promise<void> {
    this.assertNames(id, version)
    if ((await this.getActive(id)) === version) {
      throw new Error(`plugin store: ${id}@${version} is active; roll back before removing it`)
    }
    await removeTree(join(this.root, id, version))
  }

  /** Delete every stored version of an id (uninstall === disable elsewhere,
   *  so this is only for explicit "remove files" actions). */
  async removePlugin(id: string): Promise<void> {
    this.assertNames(id, '0')
    await removeTree(join(this.root, id))
  }

  private assertNames(id: string, version: string): void {
    if (!isStoreId(id)) throw new Error(`plugin store: unsafe plugin id ${JSON.stringify(id)}`)
    if (!isStoreVersion(version)) throw new Error(`plugin store: unsafe version ${JSON.stringify(version)}`)
  }
}

/** Recursive whitelist copy. Returns the relative (POSIX) files written. */
async function copyWhitelisted(
  sourceDir: string,
  destDir: string,
): Promise<{ files: string[]; bytes: number }> {
  const files: string[] = []
  let bytes = 0

  async function walk(absDir: string, relDir: string): Promise<void> {
    const entries = await fs.readdir(absDir, { withFileTypes: true })
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        // Only refuse links on paths that would be copied or walked into; a
        // stray symlink in src/ (not copied anyway) must not fail the install.
        if (isWalkableDir(rel) || isStoredPath(rel)) {
          throw new Error(`plugin store: refusing symlink ${rel}`)
        }
        continue
      }
      if (entry.isDirectory()) {
        if (isSkippedDir(entry.name) || !isWalkableDir(rel)) continue
        await walk(join(absDir, entry.name), rel)
        continue
      }
      if (!entry.isFile() || !isStoredPath(rel)) continue
      const abs = join(absDir, entry.name)
      const stat = await fs.stat(abs)
      if (stat.size > STORE_LIMITS.fileBytes) {
        throw new Error(`plugin store: ${rel} exceeds ${STORE_LIMITS.fileBytes} bytes`)
      }
      bytes += stat.size
      if (bytes > STORE_LIMITS.totalBytes) {
        throw new Error(`plugin store: plugin exceeds ${STORE_LIMITS.totalBytes} bytes`)
      }
      if (files.length >= STORE_LIMITS.files) {
        throw new Error(`plugin store: plugin exceeds ${STORE_LIMITS.files} files`)
      }
      await fs.mkdir(join(destDir, ...relDir.split('/').filter(Boolean)), { recursive: true })
      await fs.copyFile(abs, join(destDir, ...rel.split('/')))
      files.push(rel)
    }
  }

  await fs.mkdir(destDir, { recursive: true })
  await walk(resolve(sourceDir), '')
  return { files: files.sort(), bytes }
}

/** Descend into `dist/` and `assets/` only — the two whitelisted directories.
 *  (Their subtrees are copied whole; only the entry directories matter.) */
function isWalkableDir(rel: string): boolean {
  return rel === 'dist' || rel === 'assets' || rel.startsWith('dist/') || rel.startsWith('assets/')
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

/** rm -rf that tolerates a missing path (and Windows EBUSY on a locked dir
 *  is surfaced: the caller wants to know the swap failed). */
async function removeTree(path: string): Promise<void> {
  await fs.rm(path, { recursive: true, force: true, maxRetries: 3 })
}
