# Content-Addressed Upload Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move non-image uploads from timestamped files in `claude-web-uploads/` to a content-addressed, immutable object store with hard-link aliases, verified reads, and durable publication, without changing the message/handle format or existing upload ids.

**Architecture:** The registry keeps a per-upload UUID as the reference id (so `FileBlock`, handle text, URLs, and old messages stay valid). Bytes are stored once under `objects/<sha256>`; each upload gets a read-only hard-link alias at `files/<sha256>/<name>`. The registry gains a digest index, and `getById` gains a future `sha256:<digest>` fallback. Writes stage, hash, fsync, hard-link, and fsync ancestor directories; reads verify length + digest. Legacy `claude-web-uploads/` entries stay readable and only get a lazy digest backfill.

**Tech Stack:** Node 20 `node:fs/promises`, `node:crypto`, Hono, vitest. No new dependencies.

**Spec:** This plan inlines the agreed design (compare "UUID vs sha256 id" in the session); the durable decision note is written in Task 7.

## Global Constraints

- Keep `FileBlock` and `shared/upload-handle.ts` formats unchanged; existing messages must keep resolving.
- New uploads keep a UUID `id`; `digest` is the storage key, never the reference id in this phase.
- Legacy `<stateDir>/claude-web-uploads/` entries remain readable; do not rewrite old message paths.
- Never buffer an entire upload in memory; `maxUploadBytes` is 500 MiB by default.
- Windows: skip directory `fsync`; hard links and `chmod` still apply. POSIX assertions must be guarded with `process.platform !== 'win32'`.
- Windows tests: published aliases/objects are `0o400`; `rmSync` cannot delete a read-only file. Test cleanup must `chmod` them back to `0o600` first (a `cleanup(dir)` helper that walks the tree).
- Every test command runs from the repo root.
- Commit after each task.

## Review Focus

- Two concurrent uploads of identical bytes (hard-link `EEXIST`) must yield one object and no corruption.
- Same bytes + different names must share one object but have distinct aliases/entries; same bytes + same name from different sessions must stay referenceable by each session's own id.
- A file deleted or modified after upload must fail closed on the verified content route.
- Legacy entries without `digest` must still list, preview, and delete.
- The model's `Read` tool bypasses the store; verification covers the HTTP content route and store APIs only (documented, not silently assumed).
- Deleting one alias must not break another entry sharing the same object or path.
- Streaming must stay bounded for large files (no `readFile` of a 500 MiB upload).

---

### Task 1: Content-addressed object store

**Files:**
- Create: `server/attachment-paths.ts`
- Create: `server/attachment-object-store.ts`
- Create: `server/attachment-object-store.test.ts`
- Create: `server/attachment-paths.test.ts`

**Interfaces:**
- `ATTACHMENT_STORE_SUBDIR = 'claude-web-attachments'`
- `ATTACHMENT_STORE_VERSION = 'v1'`
- `attachmentRoot(stateDir: string): string` → `<stateDir>/claude-web-attachments/v1`
- `sanitizeStoredName(name: string | undefined): string` → leaf name, separators/control chars removed, max 200 chars, fallback `'upload'`
- `objectPathOf(root: string, digest: string): string` → `<root>/objects/<digest[0..2]>/<digest>`
- `aliasPathOf(root: string, digest: string, name: string): string` → `<root>/files/<digest>/<name>`
- `class AttachmentObjectStore`:
  - `constructor(stateDir: string)`
  - `publishStream(input: { chunks: AsyncIterable<Uint8Array>; name?: string; maxBytes: number; signal?: AbortSignal }): Promise<{ digest: string; objectPath: string; aliasPath: string; name: string; size: number }>`
  - `verifyFile(input: { path: string; digest: string; size: number; signal?: AbortSignal }): Promise<void>`
  - `readVerified(input: { path: string; digest: string; size: number; signal?: AbortSignal }): AsyncIterable<Uint8Array>`
  - `removeAlias(path: string): Promise<void>`
  - `removeObject(digest: string): Promise<void>`
- `class AttachmentStoreError extends Error { code: 'too-large' | 'write-failed' | 'corrupt' | 'missing' }`

- [ ] **Step 1: Write failing path/store tests**

`server/attachment-paths.test.ts`:
```ts
import { describe, expect, it } from 'vitest'
import { aliasPathOf, ATTACHMENT_STORE_SUBDIR, attachmentRoot, objectPathOf, sanitizeStoredName } from './attachment-paths.js'

const norm = (p: string) => p.replaceAll('\\', '/')

describe('attachment paths', () => {
  it('roots the store below the state dir', () => {
    expect(norm(attachmentRoot('C:/state'))).toBe('C:/state/claude-web-attachments/v1')
    expect(ATTACHMENT_STORE_SUBDIR).toBe('claude-web-attachments')
  })
  it('derives object and alias paths from the digest', () => {
    const digest = 'ab'.repeat(32)
    expect(norm(objectPathOf('root', digest))).toBe(`root/objects/ab/${digest}`)
    expect(norm(aliasPathOf('root', digest, 'a.txt'))).toBe(`root/files/${digest}/a.txt`)
  })
  it('sanitizes path-like and empty names', () => {
    expect(sanitizeStoredName('C:\\tmp\\a.txt')).toBe('a.txt')
    expect(sanitizeStoredName('../../x')).toBe('x')
    expect(sanitizeStoredName('')).toBe('upload')
  })
})
```
`server/attachment-object-store.test.ts`:
```ts
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttachmentObjectStore } from './attachment-object-store.js'

async function* chunks(...values: string[]) { for (const v of values) yield new TextEncoder().encode(v) }

describe('AttachmentObjectStore', () => {
  it('publishes one object and a read-only alias, and dedupes equal bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crw-store-'))
    try {
      const store = new AttachmentObjectStore(dir)
      const first = await store.publishStream({ chunks: chunks('hello '), name: 'a.txt', maxBytes: 100 })
      const second = await store.publishStream({ chunks: chunks('hel', 'lo '), name: 'a.txt', maxBytes: 100 })
      const third = await store.publishStream({ chunks: chunks('hello '), name: 'b.txt', maxBytes: 100 })
      expect(first.digest).toBe(second.digest)
      expect(second.aliasPath).toBe(first.aliasPath)
      expect(third.aliasPath).not.toBe(first.aliasPath)
      expect(readFileSync(first.aliasPath, 'utf8')).toBe('hello ')
      expect(readFileSync(third.aliasPath, 'utf8')).toBe('hello ')
      if (process.platform !== 'win32') {
        expect(statSync(first.aliasPath).mode & 0o777).toBe(0o400)
        expect(statSync(first.objectPath).ino).toBe(statSync(first.aliasPath).ino)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('rejects over-limit streams and leaves no object', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crw-store-'))
    try {
      const store = new AttachmentObjectStore(dir)
      await expect(store.publishStream({ chunks: chunks('12345'), name: 'a', maxBytes: 3 }))
        .rejects.toMatchObject({ code: 'too-large' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('dedupes concurrent identical publications without corruption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crw-store-'))
    try {
      const store = new AttachmentObjectStore(dir)
      const [a, b] = await Promise.all([
        store.publishStream({ chunks: chunks('same'), name: 'a1.txt', maxBytes: 100 }),
        store.publishStream({ chunks: chunks('same'), name: 'a2.txt', maxBytes: 100 }),
      ])
      expect(a.digest).toBe(b.digest)
      expect(a.objectPath).toBe(b.objectPath)
      expect(readFileSync(a.aliasPath, 'utf8')).toBe('same')
      expect(readFileSync(b.aliasPath, 'utf8')).toBe('same')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('verifies reads and fails closed on tampering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crw-store-'))
    try {
      const store = new AttachmentObjectStore(dir)
      const published = await store.publishStream({ chunks: chunks('hello'), name: 'a.txt', maxBytes: 100 })
      await store.verifyFile({ path: published.aliasPath, digest: published.digest, size: 5 })
      const out: Uint8Array[] = []
      for await (const chunk of store.readVerified({ path: published.aliasPath, digest: published.digest, size: 5 })) out.push(chunk)
      expect(Buffer.concat(out).toString()).toBe('hello')
      rmSync(published.aliasPath)
      await expect(store.verifyFile({ path: published.aliasPath, digest: published.digest, size: 5 }))
        .rejects.toMatchObject({ code: 'missing' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run server/attachment-paths.test.ts server/attachment-object-store.test.ts`
Expected: FAIL with "Cannot find module './attachment-paths'" / "'./attachment-object-store'".

- [ ] **Step 3: Implement the path helpers**

`sanitizeStoredName` mirrors the route's current sanitization: take the last `/` or `\` segment, remove `\0` and control chars, replace `/\\` and `<>:"|?*` with `_`, trim trailing dots/spaces, cap at 200 chars, fallback `'upload'`.

- [ ] **Step 4: Implement `AttachmentObjectStore.publishStream`**

Algorithm:
1. `ensureDurableDirectory(root/tmp)` then `ensureDurableDirectory(dirs)` for `objects`/`files` as needed.
2. Open `tmp/<randomUUID>` with `O_CREAT | O_EXCL | O_WRONLY`, mode `0o600`; write each chunk with `handle.writeFile`; update sha256 and byte count; throw `AttachmentStoreError('too-large')` when the count exceeds `maxBytes`; `handle.sync()`; close.
3. `objectPath` from the digest; ensure its parent durable; `link(tmp, objectPath)`.
   - `EEXIST`: read the existing object, hash it, and require digest + size match; otherwise `corrupt`.
4. `unlink(tmp)` **before** any `chmod` (Windows shares the read-only attribute across hard links and refuses to unlink either name once it is set).
5. `chmod(objectPath, 0o400)`.
6. `aliasPath` from the sanitized name; ensure parent; `link(objectPath, aliasPath)`; on `EEXIST` verify the alias digest; `chmod(aliasPath, 0o400)`.
7. `syncDirectory` each parent from the alias/object parent up to (excluding) `root`; skip on win32.
8. On any failure, unlink tmp and rethrow `AttachmentStoreError('write-failed', { cause })` unless already an `AttachmentStoreError`.

- [ ] **Step 5: Implement `verifyFile` / `readVerified` / removal**

- `readVerified` streams `createReadStream(path, { highWaterMark: 1 << 16, signal })`, hashes and counts, yields chunks, and after the loop throws `corrupt` if length/digest mismatch; map `ENOENT` to `missing`.
- `verifyFile` drains `readVerified`.
- `removeAlias`/`removeObject` unlink, tolerating `ENOENT`.

- [ ] **Step 6: Run tests to verify they pass**

Run: `npx vitest run server/attachment-paths.test.ts server/attachment-object-store.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add server/attachment-paths.ts server/attachment-object-store.ts server/attachment-paths.test.ts server/attachment-object-store.test.ts
git commit -m "feat(uploads): add content-addressed attachment object store"
```

---

### Task 2: Streaming sink for multipart uploads

**Files:**
- Modify: `server/stream-upload.ts`
- Test: `server/stream-upload.test.ts`

**Interfaces:**
- Extend `StreamUploadOptions` with:
  - `place?: (args: PlaceArgs) => { tmp: string; final: string; name: string }` (existing behavior)
  - `sink?: (part: { filename: string; mimeType: string; index: number; data: AsyncIterable<Uint8Array> }) => Promise<SavedUpload>`
- Exactly one of `place` / `sink` must be provided; throw `TypeError('streamUploads requires exactly one of place or sink')` otherwise.
- In sink mode, busboy's `fileSize` is `maxFileBytes + 1`; a counting wrapper throws `UploadError({ kind: 'too-large', filename, limit: maxFileBytes })` before the sink can publish beyond the limit.

- [ ] **Step 1: Write the failing test**

Append to `server/stream-upload.test.ts`:
```ts
it('hands streamed chunks to a sink and returns its SavedUpload', async () => {
  const { body, contentType } = form([{ body: 'hello', filename: 'a.txt', type: 'text/plain' }])
  const chunks: string[] = []
  const saved = await streamUploads({
    body, contentType, maxFileBytes: 1024,
    sink: async (part) => {
      for await (const chunk of part.data) chunks.push(Buffer.from(chunk).toString())
      return { path: '/alias/a.txt', name: part.filename, filename: part.filename, mimeType: part.mimeType, size: 5, digest: 'a'.repeat(64) }
    },
  })
  expect(chunks.join('')).toBe('hello')
  expect(saved).toEqual([{ path: '/alias/a.txt', name: 'a.txt', filename: 'a.txt', mimeType: 'text/plain', size: 5, digest: 'a'.repeat(64) }])
})

it('rejects an over-limit sink stream before the sink resolves', async () => {
  const { body, contentType } = form([{ body: '12345', filename: 'a.txt', type: 'text/plain' }])
  await expect(streamUploads({
    body, contentType, maxFileBytes: 3,
    sink: async (part) => { let bytes = 0; for await (const chunk of part.data) bytes += chunk.byteLength; return { path: 'x', name: 'a', filename: 'a', mimeType: 'text/plain', size: bytes, digest: 'a'.repeat(64) } },
  })).rejects.toMatchObject({ failure: { kind: 'too-large' } })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run server/stream-upload.test.ts`
Expected: FAIL — sink is not a known option / no publishing.

- [ ] **Step 3: Implement sink mode**

In `bb.on('file')`, when `sink` is set:
- Wrap the part stream in an async generator that counts bytes and throws `UploadError({ kind: 'too-large', ... })` past `maxFileBytes`.
- Call `sink({ filename, mimeType, index, data: wrapped })`; push the promise into `writes`.
- On rejection: set `failure ??= { kind: 'parse', message }` unless it is an `UploadError`, in which case set `failure = error.failure`.
- Do not create tmp/final files. Keep the existing `place` branch unchanged.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run server/stream-upload.test.ts`
Expected: PASS (existing `place` tests unchanged).

```bash
git add server/stream-upload.ts server/stream-upload.test.ts
git commit -m "feat(uploads): add a streaming sink to multipart intake"
```

---

### Task 3: Registry keyed by id + digest index + legacy digest backfill

**Files:**
- Modify: `server/upload-store.ts`
- Test: `server/upload-store.test.ts`

**Interfaces:**
- `getKey(entry)` returns `entry.id` (was `entry.path`). `getByPath(path)` becomes a linear scan and returns the first match.
- `getById(id)` is an id-index lookup; when the id matches `^sha256:([a-f0-9]{64})$`, fall back to `getByDigest(digest)[0]` (future SHA hook).
- `getByDigest(digest: string): readonly UploadEntry[]` returns every entry with that digest.
- `async backfillDigests(): Promise<number>` hashes legacy entries that lack `digest` and exist on disk (concurrency 4); updates them via `upsert({ ...entry, digest })`; skips missing files; returns the count.
- `backfillFromSessions` / `backfillCommonDir` use `getByPath(path)` instead of `has(path)` for idempotence.

- [ ] **Step 1: Write failing tests**

Add to `server/upload-store.test.ts`:
```ts
it('indexes entries by digest and resolves digest ids', () => {
  const store = new UploadStore({ stateDir: tempDir('us') })
  const digest = 'a'.repeat(64)
  store.record([
    { id: 'u1', path: '/tmp/a.txt', cwd: '/tmp', name: 'a.txt', size: 3, uploadedAt: 1, sessionTitle: '', digest },
    { id: 'u2', path: '/tmp/b.txt', cwd: '/tmp', name: 'b.txt', size: 3, uploadedAt: 1, sessionTitle: '', digest },
  ])
  expect(store.getByDigest(digest).map((e) => e.id)).toEqual(['u1', 'u2'])
  expect(store.getById('u1')?.path).toBe('/tmp/a.txt')
  expect(store.getById(`sha256:${digest}`)?.id).toBe('u1')
})

it('backfills a digest for a legacy entry', async () => {
  const dir = tempDir('us')
  mkdirSync(join(dir, 'claude-web-uploads'), { recursive: true })
  writeFileSync(join(dir, 'claude-web-uploads', 'a.txt'), 'hello')
  const store = new UploadStore({ stateDir: dir })
  store.record([{ id: 'u1', path: join(dir, 'claude-web-uploads', 'a.txt'), cwd: dir, name: 'a.txt', size: 5, uploadedAt: 1, sessionTitle: '' }])
  await expect(store.backfillDigests()).resolves.toBe(1)
  expect(store.getById('u1')?.digest).toBe(createHash('sha256').update('hello').digest('hex'))
})
```

- [ ] **Step 2: Run to fail**

Run: `npx vitest run server/upload-store.test.ts`
Expected: FAIL — `getByDigest`/`backfillDigests` missing; id-keyed behavior not present.

(Add `createHash` from `node:crypto`, `mkdirSync`/`writeFileSync` from `node:fs`, and `join` from `node:path` to the test imports.)

- [ ] **Step 3: Implement the key/index/backfill**

- Add private `byId` and `byDigest` maps; rebuild them in `load`, `record`, `backfill*`, and an overridden `remove(key)`.
- `record` upserts by id; `removeById` uses `this.remove(id)`; `removeByPath` removes every entry whose `path` matches.
- `backfillDigests` streams each file with `createReadStream` and `createHash('sha256')`; bound concurrency at 4.
- Update `coerceStoredUpload` (already accepts `digest`) and the `getKey` doc comment.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run server/upload-store.test.ts`
Expected: PASS.

```bash
git add server/upload-store.ts server/upload-store.test.ts
git commit -m "feat(uploads): key the registry by id and index digests"
```

---

### Task 4: Upload route publishes into the object store and dedupes

**Files:**
- Modify: `server/routes/uploads.ts`
- Modify: `server/upload-path.ts`
- Create: `server/upload-policy.ts`
- Test: `server/routes/uploads.test.ts`
- Test: `server/upload-policy.test.ts`
- Test: `server/upload-path.test.ts`

**Interfaces:**
- `canReferenceUpload(entry: UploadEntry, sessionId: string): boolean` → `entry.sessionId === undefined || entry.sessionId === sessionId || entry.origin === 'common'`. This is the single place the later SHA phase relaxes to content-global access.
- `uploadEntryPathContained` must accept `<stateDir>/claude-web-attachments/` in this task (v1 entries are written below), in addition to the legacy roots.
- Build `const objects = uploadStore ? new AttachmentObjectStore(uploadStore.getDir()) : undefined` inside `buildUploadRouter`; accept an optional `objects` third parameter so tests can inject a fake.
- POST uses `sink`:
  ```ts
  const published: PublishedObject[] = []
  const saved = await streamUploads({
    ...,
    sink: async ({ filename, mimeType, data }) => {
      const object = await objects.publishStream({ chunks: data, name: filename, maxBytes: serverConfig.maxUploadBytes })
      published.push(object)
      return { path: object.aliasPath, name: object.name, filename, mimeType, size: object.size, digest: object.digest }
    },
  })
  ```
  On any `streamUploads` failure, before returning the error, remove each `published` alias that no registry entry references and each object whose digest no registry entry references. This mirrors `removeUploadEntry`'s reference checks; it prevents a later-part failure from leaving an orphaned object/alias.
- Entry selection:
  ```ts
  const existing = uploadStore.getByDigest(published.digest)
    .find((e) => e.path === published.aliasPath && (sessionId === undefined || canReferenceUpload(e, sessionId)))
  const entry = existing ?? { id: randomUUID(), path: published.aliasPath, ...provenance, digest: published.digest, name: published.name, size: published.size }
  if (!existing) uploadStore.record([entry])
  ```
  Returning `existing` preserves the id and provenance; a different session that shares bytes/name creates its own entry (path is no longer the registry key).

- [ ] **Step 1: Write failing tests**

`server/upload-policy.test.ts`:
```ts
import { describe, expect, it } from 'vitest'
import { canReferenceUpload } from './upload-policy.js'
const base = { id: 'u', path: '/p', cwd: '/c', name: 'a', size: 1, uploadedAt: 1, sessionTitle: '' }

describe('canReferenceUpload', () => {
  it('allows the owning session, common uploads, and legacy entries', () => {
    expect(canReferenceUpload({ ...base, sessionId: 's1' }, 's1')).toBe(true)
    expect(canReferenceUpload({ ...base, sessionId: 's2' }, 's1')).toBe(false)
    expect(canReferenceUpload({ ...base, origin: 'common' }, 's1')).toBe(true)
    expect(canReferenceUpload(base, 's1')).toBe(true)
  })
})
```
`server/upload-path.test.ts` (add `join` from `node:path`):
```ts
it('accepts the legacy and v1 roots and rejects outside paths', () => {
  const stateDir = resolve('C:/state')
  const legacy = { id: 'u', path: join(stateDir, 'claude-web-uploads', 'a.txt'), cwd: stateDir, name: 'a.txt', size: 1, uploadedAt: 1, sessionTitle: '' }
  const v1 = { ...legacy, path: join(stateDir, 'claude-web-attachments', 'v1', 'files', 'ab', 'a.txt') }
  expect(uploadEntryPathContained(legacy, stateDir)).toBe(true)
  expect(uploadEntryPathContained(v1, stateDir)).toBe(true)
  expect(uploadEntryPathContained({ ...legacy, path: 'C:/elsewhere/a.txt' }, stateDir)).toBe(false)
})
```
In `server/routes/uploads.test.ts`, add:
```ts
it('returns a v1 alias path and digest, and dedupes same-bytes/same-name uploads', async () => {
  const form = new FormData()
  form.append('file', new File(['hello'], 'a.txt', { type: 'text/plain' }))
  const first = await (await app.request('/uploads?sessionId=s1', { method: 'POST', body: form })).json() as { uploads: Array<{ id: string; path: string; digest: string }> }
  const form2 = new FormData()
  form2.append('file', new File(['hello'], 'a.txt', { type: 'text/plain' }))
  const second = await (await app.request('/uploads?sessionId=s1', { method: 'POST', body: form2 })).json() as { uploads: Array<{ id: string; path: string; digest: string }> }
  expect(first.uploads[0].path).toContain('claude-web-attachments')
  expect(first.uploads[0].digest).toMatch(/^[a-f0-9]{64}$/)
  expect(second.uploads[0].id).toBe(first.uploads[0].id)
  expect(second.uploads[0].path).toBe(first.uploads[0].path)
})

it('gives a different session its own id for the same bytes and name', async () => {
  const make = () => {
    const form = new FormData()
    form.append('file', new File(['hello'], 'a.txt', { type: 'text/plain' }))
    return form
  }
  const a = await (await app.request('/uploads?sessionId=s1', { method: 'POST', body: make() })).json() as { uploads: Array<{ id: string; path: string; digest: string }> }
  const b = await (await app.request('/uploads?sessionId=s2', { method: 'POST', body: make() })).json() as { uploads: Array<{ id: string; path: string; digest: string }> }
  expect(a.uploads[0].id).not.toBe(b.uploads[0].id)
  expect(a.uploads[0].path).toBe(b.uploads[0].path)
  expect(a.uploads[0].digest).toBe(b.uploads[0].digest)
})

it('cleans up files published before a later part fails', async () => {
  const alias = join(stateDir, 'claude-web-attachments', 'v1', 'files', 'a.txt')
  const objects = {
    publishStream: vi.fn()
      .mockResolvedValueOnce({ digest: 'a'.repeat(64), objectPath: 'o1', aliasPath: alias, name: 'a.txt', size: 1 })
      .mockRejectedValueOnce(new Error('boom')),
    removeAlias: vi.fn(),
    removeObject: vi.fn(),
  }
  const app2 = buildUploadRouter(makeSm(sessionCwd), store, objects as never)
  const form = new FormData()
  form.append('file', new File(['a'], 'a.txt'))
  form.append('file', new File(['b'], 'b.txt'))
  const res = await app2.request('/uploads', { method: 'POST', body: form })
  expect(res.status).toBe(500)
  expect(objects.removeAlias).toHaveBeenCalledWith(alias)
  expect(objects.removeObject).toHaveBeenCalledWith('a'.repeat(64))
})
```

- [ ] **Step 2: Run to fail**

Run: `npx vitest run server/routes/uploads.test.ts server/upload-policy.test.ts server/upload-path.test.ts`
Expected: FAIL — v1 paths are still under `claude-web-uploads`; policy/path modules do not exist.

- [ ] **Step 3: Wire the sink, dedupe, and v1 containment**

Replace the `place` callback with `sink`; keep the multipart validation, `maxFiles: 20`, and error mapping (`UploadError` → 413/400, `AttachmentStoreError('write-failed'|'corrupt')` → 500). Record a new entry only when no same-alias entry is referenceable by this session; keep the response shape `{ uploads: [{ id, path, name, size, digest }] }`. Remove the now-unused `mkdir`/`UPLOAD_SUBDIR`/`join` imports. Add the `claude-web-attachments` root to `uploadEntryPathContained` now — Tasks 5/6 use it.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run server/routes/uploads.test.ts server/stream-upload.test.ts server/upload-policy.test.ts server/upload-path.test.ts`
Expected: PASS.

```bash
git add server/routes/uploads.ts server/upload-path.ts server/upload-policy.ts server/routes/uploads.test.ts server/upload-policy.test.ts server/upload-path.test.ts
git commit -m "feat(uploads): publish uploads into the content-addressed store"
```

---

### Task 5: Verified content reads

**Files:**
- Modify: `server/routes/uploads.ts`
- Test: `server/routes/uploads.test.ts`

**Interfaces:**
- `const VERIFY_BEFORE_SERVE_MAX_BYTES = 8 * 1024 * 1024`.
- Content route behavior:
  - `entry.digest === undefined` (legacy not yet backfilled): serve as today.
  - `entry.size <= VERIFY_BEFORE_SERVE_MAX_BYTES`: `await objects.verifyFile(...)`; on `corrupt` return `500 { error: 'uploaded file failed integrity verification' }`; on `missing` return 404.
  - Larger: stream `objects.readVerified(...)`; a failure aborts the response (documented).
- `Content-Length` is set to `entry.size` only after verification for small files; chunked otherwise.

- [ ] **Step 1: Write failing tests**

(Add `mkdirSync`/`writeFileSync`/`rmSync` from `node:fs` and `join` from `node:path`; reuse the existing `stateDir`/`store`/`app` harness.)

```ts
it('500s a corrupted small upload instead of serving wrong bytes', async () => {
  // upload a.txt, then tamper the alias file
  const entry = store.list()[0]
  writeFileSync(entry.path, 'tampered')
  const res = await app.request(`/uploads/${entry.id}/content`)
  expect(res.status).toBe(500)
  expect(await res.json()).toEqual({ error: 'uploaded file failed integrity verification' })
})

it('404s a missing upload object', async () => {
  const entry = store.list()[0]
  rmSync(entry.path)
  const res = await app.request(`/uploads/${entry.id}/content`)
  expect(res.status).toBe(404)
})

it('still serves a legacy entry without a digest', async () => {
  const legacyPath = join(stateDir, 'claude-web-uploads', 'old.txt')
  mkdirSync(join(stateDir, 'claude-web-uploads'), { recursive: true })
  writeFileSync(legacyPath, 'old')
  store.record([{ id: 'legacy', path: legacyPath, cwd: stateDir, name: 'old.txt', size: 3, uploadedAt: 1, sessionTitle: '' }])
  const res = await app.request('/uploads/legacy/content')
  expect(res.status).toBe(200)
  expect(await res.text()).toBe('old')
})
```

- [ ] **Step 2: Run to fail** — the corrupted read currently returns 200 with tampered bytes.

- [ ] **Step 3: Implement verify/stream**

Use the small/large split above. Map `AttachmentStoreError.code` to 404/500. Keep the RFC 6266 headers and `nosniff`.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run server/routes/uploads.test.ts`
Expected: PASS.

```bash
git add server/routes/uploads.ts server/routes/uploads.test.ts
git commit -m "feat(uploads): verify stored bytes before serving"
```

---

### Task 6: Reference-safe deletion

**Files:**
- Modify: `server/routes/uploads.ts`
- Test: `server/routes/uploads.test.ts`

**Interfaces:**
- `async function removeUploadEntry(store: UploadStore, objects: AttachmentObjectStore, entry: UploadEntry): Promise<void>`:
  1. `store.removeById(entry.id)`.
  2. If no remaining entry has `path === entry.path`, `await objects.removeAlias(entry.path)` (tolerate ENOENT).
  3. If `entry.digest !== undefined` and no remaining entry has that digest, `await objects.removeObject(entry.digest)`.
  4. Legacy entries (`digest` undefined) unlink the old path directly.
- Both `DELETE /uploads/:id` and `DELETE /uploads/by-path` call it.

- [ ] **Step 1: Write failing tests**

(Add `existsSync`/`mkdirSync`/`writeFileSync` from `node:fs` and `join` from `node:path`.)

```ts
it('keeps the shared object while another entry still references it', async () => {
  // upload same bytes twice with different names (two entries, one object)
  const [a, b] = store.list()
  const res = await app.request(`/uploads/${a.id}`, { method: 'DELETE' })
  expect(res.status).toBe(200)
  expect(existsSync(b.path)).toBe(true)
  const content = await app.request(`/uploads/${b.id}/content`)
  expect(content.status).toBe(200)
})

it('removes the object when the last reference is deleted', async () => {
  const entry = store.list()[0]
  await app.request(`/uploads/${entry.id}`, { method: 'DELETE' })
  expect(existsSync(entry.path)).toBe(false)
  expect(existsSync(join(stateDir, 'claude-web-attachments', 'v1', 'objects', entry.digest!.slice(0, 2), entry.digest!))).toBe(false)
})

it('deletes a legacy entry and its file', async () => {
  const legacyPath = join(stateDir, 'claude-web-uploads', 'old.txt')
  mkdirSync(join(stateDir, 'claude-web-uploads'), { recursive: true })
  writeFileSync(legacyPath, 'old')
  store.record([{ id: 'legacy', path: legacyPath, cwd: stateDir, name: 'old.txt', size: 3, uploadedAt: 1, sessionTitle: '' }])
  const res = await app.request('/uploads/legacy', { method: 'DELETE' })
  expect(res.status).toBe(200)
  expect(existsSync(legacyPath)).toBe(false)
  expect(store.getById('legacy')).toBeUndefined()
})
```

- [ ] **Step 2: Run to fail** — current delete unlinks the alias even when shared.

- [ ] **Step 3: Implement `removeUploadEntry` and use it in both routes**

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run server/routes/uploads.test.ts`
Expected: PASS.

```bash
git add server/routes/uploads.ts server/routes/uploads.test.ts
git commit -m "feat(uploads): delete aliases and objects by reference"
```

---

### Task 7: Wiring, SHA-readiness hooks, docs

**Files:**
- Modify: `server/bootstrap.ts`
- Modify: `server/routes/sessions.ts`
- Modify: `shared/uploads.ts`
- Test: `server/routes/sessions-messages.test.ts`
- Create: `.agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md`
- Modify: `CLAUDE.md`

**Interfaces:**
- Consumes `canReferenceUpload` from Task 4; no new definition here.
- Bootstrap: after the two backfills, `const digested = await uploadStore.backfillDigests()` and log the count.

- [ ] **Step 1: Add a characterization test for the session policy**

In `server/routes/sessions-messages.test.ts`, add a test that pins the behavior the extraction must preserve. It passes before and after the refactor:
```ts
it('rejects a file block owned by another session and allows a common upload', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'crw-files-'))
  try {
    const uploadDir = join(stateDir, UPLOAD_SUBDIR)
    mkdirSync(uploadDir, { recursive: true })
    const path = join(uploadDir, 'a.txt')
    writeFileSync(path, 'hi')
    const { app, sm } = makeFileApp({
      id: 'u1', path, cwd: stateDir, name: 'a.txt', size: 2,
      uploadedAt: 1, sessionTitle: '', sessionId: 's1',
    })
    const res = await app.request('/sessions/s2/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: [{ type: 'file', attachment: { id: 'u1', name: 'a.txt', size: 2 } }] }),
    })
    expect(res.status).toBe(400)
    expect(sm.sendContent).not.toHaveBeenCalled()
  } finally {
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
```

- [ ] **Step 2: Run the characterization test**

Run: `npx vitest run server/routes/sessions-messages.test.ts`
Expected: PASS on the current inline policy check.

- [ ] **Step 3: Wire bootstrap and the shared policy**

- Replace the inline session condition in `resolveFileBlocks` (`server/routes/sessions.ts`) with `canReferenceUpload` from Task 4.
- Call `backfillDigests` in bootstrap after `backfillCommonDir`.
- Write the Agent Note: the decision (UUID reference + content-addressed objects + handle/parser recovery), alternatives (sha id now, sidecar), consequences (no history rewrite, model Read bypasses verification, legacy paths retained).
- Correct `shared/uploads.ts`'s "`path` is the unique key" comment: the registry now keys by id and multiple entries may share one path.
- Update CLAUDE.md's uploads/attachment paragraph with the v1 root, digest backfill, verified reads, and the SHA hook.

- [ ] **Step 4: Run tests and commit**

Run: `npx vitest run server/upload-store.test.ts server/routes/uploads.test.ts server/routes/sessions-messages.test.ts`
Expected: PASS.

```bash
git add server/bootstrap.ts server/routes/sessions.ts server/routes/sessions-messages.test.ts .agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md CLAUDE.md
git commit -m "feat(uploads): wire the content-addressed store and document it"
```

---

## Verification

After all tasks:

```bash
npm run typecheck
npx vitest run server/attachment-object-store.test.ts server/attachment-paths.test.ts server/stream-upload.test.ts server/upload-store.test.ts server/routes/uploads.test.ts server/upload-policy.test.ts server/upload-path.test.ts server/routes/sessions-messages.test.ts
npm run verify:agent-notes
npm test
```

Expected: typecheck clean; targeted tests pass; full suite 635 files / 8911+ tests pass.

## Out of Scope (next plan)

- Switching reference ids to `sha256:<digest>` (hooks ready: `getByDigest`, `getById` fallback, `canReferenceUpload`, `removeUploadEntry`).
- Image upload-on-add, normalization (sharp), and request-variant cache.
- Reference-aware GC / retention.
- Tool-based `read_upload(attachmentId)` to remove path dependence.