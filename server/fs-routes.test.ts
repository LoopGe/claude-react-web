import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { buildFsRouter, validateFolderName } from './fs-routes.js'
import { setServerDefaultCwd } from './default-cwd.js'
import { tempDir, json } from './__test-utils__/index.js'

describe('fs-routes', () => {
  let dir: string

  beforeEach(() => {
    dir = tempDir('fs')
  })
  afterEach(() => {
    // maxRetries tolerates the transient EBUSY/EPERM Windows throws when AV
    // briefly locks a file in the temp dir — without it, an afterEach throw
    // here would spuriously fail the test under parallel fs load.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  describe('validateFolderName', () => {
    it('accepts a simple valid name', () => {
      expect(validateFolderName('newdir')).toBeNull()
      expect(validateFolderName('my project 2')).toBeNull()
      expect(validateFolderName('  newdir')).toBeNull()
    })

    it('rejects empty or whitespace-only', () => {
      expect(validateFolderName('')).toMatch(/required/i)
      expect(validateFolderName('   ')).toMatch(/required/i)
    })

    it('rejects . and ..', () => {
      expect(validateFolderName('.')).toMatch(/not allowed/i)
      expect(validateFolderName('..')).toMatch(/not allowed/i)
      expect(validateFolderName('  ..  ')).toMatch(/not allowed/i)
    })

    it('rejects path separators / and \\', () => {
      expect(validateFolderName('a/b')).toMatch(/separator/i)
      expect(validateFolderName('a\\b')).toMatch(/separator/i)
    })

    it('rejects Windows-illegal chars and control chars', () => {
      expect(validateFolderName('a:b')).toMatch(/illegal/i)
      expect(validateFolderName('a<b')).toMatch(/illegal/i)
      expect(validateFolderName('a*b')).toMatch(/illegal/i)
      expect(validateFolderName('a"b')).toMatch(/illegal/i)
      expect(validateFolderName('a\x00b')).toMatch(/illegal/i)
      expect(validateFolderName('a\tb')).toMatch(/illegal/i)
      expect(validateFolderName('a|b')).toMatch(/illegal/i)
      expect(validateFolderName('a?b')).toMatch(/illegal/i)
    })

    it('rejects trailing space or dot', () => {
      expect(validateFolderName('a ')).toMatch(/end with/i)
      expect(validateFolderName('a.')).toMatch(/end with/i)
    })
  })

  describe('GET /home', () => {
    it('returns home, cwd, and sep', async () => {
      const app = buildFsRouter()
      const res = await app.request('/home')
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body).toHaveProperty('home')
      expect(body).toHaveProperty('cwd')
      expect(body).toHaveProperty('sep')
      expect(typeof body.home).toBe('string')
      expect(typeof body.cwd).toBe('string')
    })

    it('returns the host resolved default workspace as the picker start point', async () => {
      // Not a fresh process.cwd(): the picker's start point and the
      // new-session prefill must agree, so both read the one authority.
      setServerDefaultCwd('/resolved/by/boot')
      const app = buildFsRouter()
      const res = await app.request('/home')
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.cwd).toBe('/resolved/by/boot')
    })
  })

  describe('GET /list', () => {
    it('returns 400 when path param is missing', async () => {
      const app = buildFsRouter()
      const res = await app.request('/list')
      expect(res.status).toBe(400)
      const body = await json(res)
      expect(body.error).toContain('path')
    })

    it('returns 400 for relative path', async () => {
      const app = buildFsRouter()
      const res = await app.request('/list?path=relative/path')
      expect(res.status).toBe(400)
      const body = await json(res)
      expect(body.error).toContain('absolute')
    })

    it('returns 404 for non-existent directory', async () => {
      const app = buildFsRouter()
      const res = await app.request(`/list?path=${join(dir, 'nope')}`)
      expect(res.status).toBe(404)
    })

    it('returns 400 when path is a file, not a directory', async () => {
      writeFileSync(join(dir, 'file.txt'), 'hi')
      const app = buildFsRouter()
      const res = await app.request(`/list?path=${join(dir, 'file.txt')}`)
      expect(res.status).toBe(400)
      const body = await json(res)
      expect(body.error).toContain('directory')
    })

    it('lists subdirectories', async () => {
      mkdirSync(join(dir, 'alpha'))
      mkdirSync(join(dir, 'beta'))
      writeFileSync(join(dir, 'ignored.txt'), 'file')
      const app = buildFsRouter()
      const res = await app.request(`/list?path=${dir}`)
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.path).toBe(dir)
      const entries = body.entries as Array<{ name: string; isDir: boolean }>
      expect(entries).toHaveLength(2)
      expect(entries.map((e) => e.name).sort()).toEqual(['alpha', 'beta'])
      expect(entries.every((e) => e.isDir === true)).toBe(true)
    })

    it('hides hidden dirs by default', async () => {
      mkdirSync(join(dir, '.hidden'))
      mkdirSync(join(dir, 'visible'))
      const app = buildFsRouter()
      const res = await app.request(`/list?path=${dir}`)
      const body = await json(res)
      const entries = body.entries as Array<{ name: string }>
      expect(entries).toHaveLength(1)
      expect(entries[0].name).toBe('visible')
    })

    it('shows hidden dirs when ?hidden=1', async () => {
      mkdirSync(join(dir, '.hidden'))
      mkdirSync(join(dir, 'visible'))
      const app = buildFsRouter()
      const res = await app.request(`/list?path=${dir}&hidden=1`)
      const body = await json(res)
      const entries = body.entries as unknown[]
      expect(entries).toHaveLength(2)
    })

    it('includes parent path for non-root directories', async () => {
      const app = buildFsRouter()
      const res = await app.request(`/list?path=${dir}`)
      const body = await json(res)
      expect(body.parent).toBeTruthy()
    })

    it('returns null parent for filesystem root', async () => {
      const app = buildFsRouter()
      const res = await app.request('/list?path=/')
      const body = await json(res)
      expect(body.parent).toBeNull()
    })
  })

  // The virtual drives view only exists on Windows; skip elsewhere.
  const describeWin = process.platform === 'win32' ? describe : describe.skip
  describeWin('GET /list (windows drives view)', () => {
    const cwdDrive = `${process.cwd().slice(0, 2)}\\`

    it('lists drive roots at the virtual "/" path', async () => {
      const app = buildFsRouter()
      const res = await app.request('/list?path=/')
      const body = await json(res)
      expect(body.path).toBe('/')
      expect(body.parent).toBeNull()
      const entries = body.entries as { name: string; path: string }[]
      expect(entries.length).toBeGreaterThan(0)
      expect(entries.every((e) => /^[A-Za-z]:\\$/.test(e.name) && e.path === e.name)).toBe(true)
      expect(entries.map((e) => e.name)).toContain(cwdDrive)
    })

    it('gives a drive root the drives view as parent', async () => {
      const app = buildFsRouter()
      const res = await app.request(`/list?path=${encodeURIComponent(cwdDrive)}`)
      const body = await json(res)
      expect(body.parent).toBe('/')
    })

    it('refuses mkdir inside the drives view', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: '/', name: 'nope' }),
      })
      expect(res.status).toBe(400)
    })
  })

  describe('GET /resolve-cwd', () => {
    it('returns 400 when path param is missing', async () => {
      const app = buildFsRouter()
      const res = await app.request('/resolve-cwd')
      expect(res.status).toBe(400)
    })

    it('returns 400 for relative path', async () => {
      const app = buildFsRouter()
      const res = await app.request('/resolve-cwd?path=relative')
      expect(res.status).toBe(400)
    })

    it('resolves a directory path as-is', async () => {
      const app = buildFsRouter()
      const res = await app.request(`/resolve-cwd?path=${dir}`)
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.cwd).toBe(dir)
      expect(body.resolvedFromFile).toBe(false)
    })

    it('resolves a file path to its parent directory', async () => {
      const file = join(dir, 'file.txt')
      writeFileSync(file, 'content')
      const app = buildFsRouter()
      const res = await app.request(`/resolve-cwd?path=${file}`)
      expect(res.status).toBe(200)
      const body = await json(res)
      expect(body.cwd).toBe(dir)
      expect(body.resolvedFromFile).toBe(true)
    })

    it('returns 404 for non-existent path', async () => {
      const app = buildFsRouter()
      const res = await app.request(`/resolve-cwd?path=${join(dir, 'nope')}`)
      expect(res.status).toBe(404)
    })

    it('returns 404 (not 500) when an ancestor is a regular file', async () => {
      // stat('/file.txt/child') fails ENOTDIR — the path is unusable as a
      // directory just like ENOENT, so the picker treats it as missing too.
      writeFileSync(join(dir, 'file.txt'), 'content')
      const app = buildFsRouter()
      const res = await app.request(`/resolve-cwd?path=${join(dir, 'file.txt', 'child')}`)
      expect(res.status).toBe(404)
    })
  })

  describe('POST /mkdir', () => {
    it('creates a directory and returns 201 with the path', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: dir, name: 'newdir' }),
      })
      expect(res.status).toBe(201)
      const body = await json(res)
      expect(body.path).toBe(join(dir, 'newdir'))
      expect(existsSync(join(dir, 'newdir'))).toBe(true)
    })

    it('returns 400 when parent is missing', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 for relative parent', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: 'relative', name: 'x' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 404 when parent does not exist', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: join(dir, 'nope'), name: 'x' }),
      })
      expect(res.status).toBe(404)
    })

    it('returns 400 when parent is a file', async () => {
      writeFileSync(join(dir, 'file.txt'), 'hi')
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: join(dir, 'file.txt'), name: 'x' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 for empty name', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: dir, name: '   ' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 for name with a separator', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: dir, name: 'a/b' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 for name ".."', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: dir, name: '..' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 for name with Windows-illegal char', async () => {
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: dir, name: 'a:b' }),
      })
      expect(res.status).toBe(400)
    })

    it('returns 409 when target already exists', async () => {
      mkdirSync(join(dir, 'exists'))
      const app = buildFsRouter()
      const res = await app.request('/mkdir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parent: dir, name: 'exists' }),
      })
      expect(res.status).toBe(409)
    })
  })
})
