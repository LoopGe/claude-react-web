# Attachment P0 Alignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the four P0 attachment gaps between this project and DSH: server-side image admission limits, image byte/dimension verification, filename byte-length safety, and durable ancestor-directory fsync.

**Architecture:** Image admission stays in the shared `validateSendBody` path so `POST /messages` and scheduled sends enforce identical rules. A new dependency-free header inspector in `shared/image-inspect.ts` verifies the actual raster type and dimensions before the SDK sees the turn; no full decode and no native image dependency. Filename and fsync fixes are local to the existing attachment store modules.

**Tech Stack:** TypeScript, Hono, Node 20 `node:fs/promises`, Vitest, React 19 hooks.

**Spec:** The “Background — DSH comparison and chosen values” section of this plan is self-contained. External reference: `D:\codes\deepseek-harness\docs\subsystems\attachment.md` and `packages/attachment/attachment-local/src/{store,file-store,image}.ts` in the DSH repository.

## Global Constraints

- No new runtime dependency. No `sharp`, no native image decoder, no WASM image library. Verification is header-only.
- Image limits live in `shared/upload-limits.ts`; the browser composer and the server import the same constants.
- Exact error strings in this plan are part of the contract and are pinned by tests.
- All diagnostics use `createLogger`; no bare `console.*`.
- Directory fsync is skipped on `win32` (Windows metadata journaling owns entry durability). POSIX tests must skip on Windows.
- Run both typechecks (`npm run typecheck`) and the targeted Vitest files before each commit.
- Work on `main` unless the user chooses a branch/worktree at execution time.

## Review Focus

These are the input classes most likely to bite a real user. Each line has a test in the task that owns the code.

1. A non-UI client sends 21 images, an 11 MiB image, or a 100 MP image — the server must reject the turn before the SDK/API sees it (Tasks 1 and 2).
2. A file declares `image/png` but contains JPEG/text/truncated bytes, or has a valid header with absurd dimensions — the server must return 400 without decoding pixels (Task 2).
3. A 300-character CJK filename must publish successfully on ext4/APFS instead of failing with `ENAMETOOLONG` (Task 3).
4. A crash immediately after the first upload must not lose the `claude-web-attachments` or `v1` directory entry (Task 4).
5. Two stores for the same state dir must not re-walk the filesystem root on every upload; the once-per-process ancestor proof is reused (Task 4).

## Background — DSH comparison and chosen values

| Concern | DSH | This project today | P0 decision |
|---|---|---|---|
| Image count | 20 per message | none server-side | 20 per message, client + server |
| Per-image bytes | 50 MiB source | client 10 MiB, server unchecked | 10 MiB, shared constant |
| Aggregate bytes | 200 MiB source | 20 MiB raw / 28 MB base64 | keep existing 20 MiB raw + 28 MB base64 |
| Pixel / side caps | 64,000,000 px, 65,535 per side | none | same values |
| Type verification | full decode + declared-type match | trusts `media_type` | header magic + declared-type match |
| Filename leaf | 255 UTF-8 bytes | 200 characters | 255 UTF-8 bytes |
| Durability boundary | fsync home → root once per process, then publication dirs | fsync excludes store root and its parents | same as DSH, once per process |

Why not copy DSH's 50 MiB / 200 MiB image values: our images travel as base64 inside the message JSON, under a 32 MB global body limit. A 50 MiB image is not representable today. P0 makes the existing 10 MiB client cap authoritative on both sides. The separate image upload endpoint and normalization (which lift this cap) are P1, not part of this plan.

## File Structure

- Modify `shared/upload-limits.ts` — image admission constants.
- Create `shared/image-inspect.ts` — dependency-free raster header inspector.
- Create `shared/image-inspect.test.ts` — inspector unit tests.
- Modify `server/send-body.ts` — image count, per-image bytes, type/dimension checks.
- Modify `server/send-body.test.ts` — admission tests; replace the fake `AAAA` acceptance fixture with a real 1×1 PNG.
- Modify `src/hooks/usePastedImages.ts` — shared per-image cap and image-count reservation.
- Modify `src/hooks/usePastedImages.test.ts` / `.test.tsx` — client cap tests.
- Modify `server/attachment-paths.ts` — UTF-8 byte cap for stored leaf names.
- Modify `server/attachment-paths.test.ts` — byte-cap tests.
- Modify `server/attachment-object-store.ts` — ancestor durability proof.
- Modify `server/attachment-object-store.test.ts` — POSIX fsync-path tests.
- Modify `CLAUDE.md` — document the image admission policy and header inspection.
- Modify `.agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md` — filename byte cap and ancestor durability decision.

---

### Task 1: Image count and per-image byte limits

**Files:**
- Modify: `shared/upload-limits.ts`
- Modify: `server/send-body.ts`
- Modify: `server/send-body.test.ts`
- Modify: `src/hooks/usePastedImages.ts`
- Modify: `src/hooks/usePastedImages.test.ts`
- Modify: `src/hooks/usePastedImages.test.tsx`

**Interfaces:**
- Consumes: existing `MAX_PASTED_IMAGE_BYTES`, `MAX_MESSAGE_BASE64`, `MAX_FILES_PER_MESSAGE`.
- Produces:
  - `export const MAX_IMAGE_BYTES = 10 * 1024 * 1024` in `shared/upload-limits.ts`
  - `export const MAX_IMAGES_PER_MESSAGE = 20` in `shared/upload-limits.ts`
  - `validateSendBody` rejects a 21st image with `{ ok: false, status: 400, error: 'at most 20 images per message' }`
  - `validateSendBody` rejects an over-limit image with `{ ok: false, status: 413, error: 'image #<n> exceeds 10485760 bytes' }`

- [ ] **Step 1: Write the failing server tests**

Add to `server/send-body.test.ts` (use literal `10 * 1024 * 1024 + 1`; do not import the new constant yet, so the test compiles and fails behaviorally):

```ts
it('rejects more than 20 images in one message', () => {
  const content = Array.from({ length: 21 }, () => ({
    type: 'image',
    source: { type: 'base64', data: 'AAAA', media_type: 'image/png' },
  }))
  expect(validateSendBody({ content })).toEqual({
    ok: false,
    status: 400,
    error: 'at most 20 images per message',
  })
})

it('rejects one image above the per-image byte limit', () => {
  const data = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64')
  expect(validateSendBody({
    content: [{ type: 'image', source: { type: 'base64', data, media_type: 'image/png' } }],
  })).toEqual({
    ok: false,
    status: 413,
    error: 'image #1 exceeds 10485760 bytes',
  })
})
```

- [ ] **Step 2: Run the server tests and confirm they fail**

Run: `npx vitest run server/send-body.test.ts`
Expected: FAIL — the count test gets `ok: true`; the per-image test gets `ok: true`.

- [ ] **Step 3: Write the failing client tests**

In `src/hooks/usePastedImages.test.ts`:

```ts
it('rejects a single image above the per-image limit', async () => {
  const { result } = renderHook(() => usePastedImages())
  const file = { type: 'image/png', size: 10 * 1024 * 1024 + 1, name: 'big.png' } as unknown as File
  await act(async () => { await result.current.addImages([file]) })
  expect(result.current.error).toMatch(/image too large/i)
  expect(result.current.images).toHaveLength(0)
})
```

In `src/hooks/usePastedImages.test.tsx`:

```ts
it('caps images per message', async () => {
  const { result } = renderHook(() => usePastedImages())
  stubDecodeGlobals()
  try {
    const files = Array.from({ length: 21 }, (_, i) => new File(['x'], `${i}.png`, { type: 'image/png' }))
    await act(async () => { await result.current.addImages(files) })
    expect(result.current.error).toMatch(/too many images/i)
    expect(result.current.images).toHaveLength(20)
  } finally {
    unstubDecodeGlobals()
  }
})
```

- [ ] **Step 4: Run the client tests and confirm they fail**

Run: `npx vitest run src/hooks/usePastedImages.test.ts src/hooks/usePastedImages.test.tsx`
Expected: FAIL — the 21st image is accepted; the oversized single image only hits the total cap if the configured total is lower.

- [ ] **Step 5: Add the shared constants**

In `shared/upload-limits.ts`, after `MAX_PASTED_IMAGE_BYTES`:

```ts
/** Raw encoded bytes accepted for one image. Shared by the composer and the
 *  server message route; the wire carries base64. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** Image blocks accepted in one message. Mirrors MAX_FILES_PER_MESSAGE so a
 *  turn cannot attach an unbounded number of tiny images. */
export const MAX_IMAGES_PER_MESSAGE = 20
```

- [ ] **Step 6: Enforce both limits in `validateSendBody`**

In `server/send-body.ts`, import `MAX_IMAGE_BYTES` and `MAX_IMAGES_PER_MESSAGE` from `../shared/upload-limits.js`. Track `imageCount` and collect each image as `{ data: string; mediaType: string }`. Order the checks exactly:

1. During the block loop: after the base64-shape check, increment `imageCount` and reject `imageCount > MAX_IMAGES_PER_MESSAGE` with status 400 and `at most ${MAX_IMAGES_PER_MESSAGE} images per message`.
2. After the loop: keep the existing `totalBase64 > MAX_MESSAGE_BASE64` → status 413 `total image payload too large`.
3. After the aggregate check: for each collected image, compute `Buffer.byteLength(data, 'base64')`; reject `> MAX_IMAGE_BYTES` with status 413 and `image #${index} exceeds ${MAX_IMAGE_BYTES} bytes` (index is 1-based among image blocks).

Do not decode the bytes in this task; Task 2 adds inspection after these checks.

- [ ] **Step 7: Enforce both limits in `usePastedImages`**

Import `MAX_IMAGE_BYTES` and `MAX_IMAGES_PER_MESSAGE`. Delete the local `MAX_PER_IMAGE`. Use `MAX_IMAGE_BYTES` in the per-file check and the message.

Add a count reservation that mirrors the existing byte reservation:

```ts
const reservedCountRef = useRef(0)
const pendingReleaseCountRef = useRef(0)
```

In the `[images]` sync effect, after the byte release:

```ts
if (pendingReleaseCountRef.current !== 0) {
  reservedCountRef.current -= pendingReleaseCountRef.current
  pendingReleaseCountRef.current = 0
}
```

In `addImages`, initialize `let totalCount = imagesRef.current.length + reservedCountRef.current`. In the per-file loop, before the size checks:

```ts
if (totalCount >= MAX_IMAGES_PER_MESSAGE) {
  refuse(`Too many images. Max ${MAX_IMAGES_PER_MESSAGE} per message.`)
  continue
}
```

Increment `totalCount` only when the file is accepted. After the loop, `reservedCountRef.current += accepted.length`. When a decoded image commits, increment `pendingReleaseCountRef.current` and track `committedCount`. In the `finally` block, release `accepted.length - committedCount` from `reservedCountRef`.

Change the per-image message to use `MAX_IMAGE_BYTES`:

```ts
refuse(`Image too large (${formatBytes(file.size)}). Max ${formatBytes(MAX_IMAGE_BYTES)} per image.`)
```

- [ ] **Step 8: Run the targeted tests**

Run: `npx vitest run server/send-body.test.ts src/hooks/usePastedImages.test.ts src/hooks/usePastedImages.test.tsx`
Expected: PASS.

- [ ] **Step 9: Typecheck, lint, commit**

Run: `npm run typecheck && npm run lint`
Expected: both exit 0.

```bash
git add shared/upload-limits.ts server/send-body.ts server/send-body.test.ts src/hooks/usePastedImages.ts src/hooks/usePastedImages.test.ts src/hooks/usePastedImages.test.tsx
git commit -m "feat(uploads): enforce image count and per-image size limits"
```

---

### Task 2: Image byte and dimension verification

**Files:**
- Create: `shared/image-inspect.ts`
- Create: `shared/image-inspect.test.ts`
- Modify: `server/send-body.ts`
- Modify: `server/send-body.test.ts`
- Modify: `shared/upload-limits.ts`
- Modify: `CLAUDE.md`

**Interfaces:**
- Consumes: `MAX_IMAGE_PIXELS` and `MAX_IMAGE_DIMENSION` added in this task; `SupportedImageMediaType` from `shared/image-media.ts`.
- Produces:
  - `export interface InspectedImage { readonly mediaType: SupportedImageMediaType; readonly width: number; readonly height: number }`
  - `export type ImageInspectResult = { readonly ok: true; readonly image: InspectedImage } | { readonly ok: false; readonly reason: 'unsupported' | 'malformed' }`
  - `export function inspectImageBytes(bytes: Uint8Array): ImageInspectResult`
  - `validateSendBody` rejects a declared-type mismatch with `image #<n> bytes do not match declared type <mediaType>`
  - `validateSendBody` rejects malformed bytes with `image #<n> is not a valid PNG, JPEG, GIF, or WebP image`
  - `validateSendBody` rejects over-limit rasters with `image #<n> exceeds 64000000 pixels` and `image #<n> exceeds 65535 pixels per side`

- [ ] **Step 1: Write the failing inspector tests**

Create `shared/image-inspect.test.ts` with these cases. Use `Uint8Array.from(Buffer.from(base64, 'base64'))` for the real fixtures and small header builders for the synthetic ones.

```ts
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

function pngHeader(width: number, height: number): Uint8Array {
  const b = new Uint8Array(24)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  b.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8) // length 13, 'IHDR'
  new DataView(b.buffer).setUint32(16, width)
  new DataView(b.buffer).setUint32(20, height)
  return b
}

it('reads a real 1x1 PNG', () => {
  expect(inspectImageBytes(Uint8Array.from(Buffer.from(PNG_1X1, 'base64')))).toEqual({
    ok: true,
    image: { mediaType: 'image/png', width: 1, height: 1 },
  })
})

it('reads PNG dimensions from the IHDR header', () => {
  expect(inspectImageBytes(pngHeader(2, 3))).toEqual({
    ok: true,
    image: { mediaType: 'image/png', width: 2, height: 3 },
  })
})

it('rejects unknown bytes as unsupported', () => {
  expect(inspectImageBytes(new TextEncoder().encode('not an image'))).toEqual({
    ok: false,
    reason: 'unsupported',
  })
})

it('rejects a truncated PNG header as malformed', () => {
  expect(inspectImageBytes(pngHeader(2, 3).slice(0, 16))).toEqual({
    ok: false,
    reason: 'malformed',
  })
})
```

Add header cases for the remaining three formats. Build the bytes directly in the test; the inspector reads only headers, so CRC/frame payloads are irrelevant.

- GIF: `'GIF89a'` + width LE at 6 + height LE at 8.
- JPEG: `FF D8`, an APP0 segment (`FF E0`, length `00 10`, 14 data bytes), then SOF0 (`FF C0`, length `00 0B`, precision `08`, height BE, width BE, one component, one component descriptor of 3 bytes, `FF D9`). Assert the parsed dimensions.
- WebP VP8X: `RIFF` + 4-byte LE size + `WEBP` + `VP8X` + 4-byte LE chunk size `0A 00 00 00` + 10 data bytes where `data[4..6]` is `width - 1` LE and `data[7..9]` is `height - 1` LE. Assert the parsed dimensions.
- WebP VP8L: same RIFF/WEBP wrapper, `VP8L`, chunk size, `0x2F`, then the packed `width - 1` (14 bits) and `height - 1` (14 bits) starting at data offset 1.
- WebP lossy `VP8 `: same wrapper, `VP8 `, chunk size, 3-byte frame tag, `9D 01 2A`, then width LE at data offset 6 and height LE at data offset 8, both masked with `0x3FFF`.

- [ ] **Step 2: Run the inspector tests and confirm they fail**

Run: `npx vitest run shared/image-inspect.test.ts`
Expected: FAIL — `Cannot find module './image-inspect'`.

- [ ] **Step 3: Implement `shared/image-inspect.ts`**

Export the interface, result union, and `inspectImageBytes`. Algorithm:

- `bytes.length < 12` → `{ ok: false, reason: 'malformed' }`.
- PNG: signature `89 50 4E 47 0D 0A 1A 0A`; require `bytes.length >= 24` and bytes 12..15 equal `IHDR`; `width = u32be(16)`, `height = u32be(20)`.
- GIF: bytes 0..5 equal `GIF87a` or `GIF89a`; `width = u16le(6)`, `height = u16le(8)`.
- JPEG: bytes 0..1 equal `FF D8`; scan from offset 2, skipping `FF` fill bytes and length-less markers (`D8`, `01`, `D0`–`D7`). Read each segment length as BE at the current offset; stop at `D9` or `DA`. SOF markers are `C0 C1 C2 C3 C5 C6 C7 C9 CA CB CD CE CF`; for the first one, `height = u16be(offset + 3)`, `width = u16be(offset + 5)`. No SOF → malformed.
- WebP: `RIFF` at 0 and `WEBP` at 8. Read the fourcc at 12 and chunk size at 16; data starts at 20. `VP8X`: data length ≥ 10; `width = u24le(24) + 1`, `height = u24le(27) + 1`. `VP8L`: `data[0] === 0x2F`; read `u32le(21)`; `width = (packed & 0x3FFF) + 1`, `height = ((packed >>> 14) & 0x3FFF) + 1`. `VP8 `: data length ≥ 10 and `data[3..5] === 9D 01 2A`; `width = u16le(26) & 0x3FFF`, `height = u16le(28) & 0x3FFF`. Unknown fourcc → unsupported or malformed.
- Any recognized signature with failed structure checks → `malformed`; no signature match → `unsupported`.
- Reject `width === 0 || height === 0` as malformed.

Keep the module free of Node imports so it stays browser-safe.

- [ ] **Step 4: Run the inspector tests and confirm they pass**

Run: `npx vitest run shared/image-inspect.test.ts`
Expected: PASS.

- [ ] **Step 5: Add the policy constants**

In `shared/upload-limits.ts`:

```ts
/** Decoded-pixel cap for one image (width × height). */
export const MAX_IMAGE_PIXELS = 64_000_000

/** Per-side pixel cap for one image. */
export const MAX_IMAGE_DIMENSION = 65_535
```

- [ ] **Step 6: Write the failing `validateSendBody` tests**

Update the existing `accepts text + image content blocks` test to use the real fixture:

```ts
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

it('accepts text + image content blocks', () => {
  const content = [
    { type: 'text', text: 'look' },
    { type: 'image', source: { type: 'base64', data: PNG_1X1, media_type: 'image/png' } },
  ]
  expect(validateSendBody({ content })).toEqual({ ok: true, body: { content } })
})
```

Add:

```ts
it('rejects bytes that do not match the declared image type', () => {
  const content = [{ type: 'image', source: { type: 'base64', data: PNG_1X1, media_type: 'image/jpeg' } }]
  expect(validateSendBody({ content })).toEqual({
    ok: false,
    status: 400,
    error: 'image #1 bytes do not match declared type image/jpeg',
  })
})

it('rejects non-image bytes declared as an image', () => {
  const content = [{ type: 'image', source: { type: 'base64', data: 'AAAA', media_type: 'image/png' } }]
  expect(validateSendBody({ content })).toEqual({
    ok: false,
    status: 400,
    error: 'image #1 is not a valid PNG, JPEG, GIF, or WebP image',
  })
})

it('rejects an image above the decoded-pixel limit', () => {
  const data = Buffer.from(pngHeader(10_000, 10_000)).toString('base64')
  const content = [{ type: 'image', source: { type: 'base64', data, media_type: 'image/png' } }]
  expect(validateSendBody({ content })).toEqual({
    ok: false,
    status: 400,
    error: 'image #1 exceeds 64000000 pixels',
  })
})

it('rejects an image above the per-side pixel limit', () => {
  const data = Buffer.from(pngHeader(70_000, 1)).toString('base64')
  const content = [{ type: 'image', source: { type: 'base64', data, media_type: 'image/png' } }]
  expect(validateSendBody({ content })).toEqual({
    ok: false,
    status: 400,
    error: 'image #1 exceeds 65535 pixels per side',
  })
})
```

Reuse the `pngHeader` builder from the inspector test (copy it into `server/send-body.test.ts`; test files do not share helpers).

- [ ] **Step 7: Run the server tests and confirm they fail**

Run: `npx vitest run server/send-body.test.ts`
Expected: FAIL — the mismatch and malformed cases are accepted; the pixel cases are accepted.

- [ ] **Step 8: Wire the inspector into `validateSendBody`**

After the per-image byte check from Task 1, decode `Buffer.from(data, 'base64')` and call `inspectImageBytes`:

1. `!result.ok` → status 400, `image #${index} is not a valid PNG, JPEG, GIF, or WebP image`.
2. `result.image.mediaType !== declared` → status 400, `image #${index} bytes do not match declared type ${declared}`.
3. `result.image.width * result.image.height > MAX_IMAGE_PIXELS` → status 400, `image #${index} exceeds ${MAX_IMAGE_PIXELS} pixels`.
4. `Math.max(width, height) > MAX_IMAGE_DIMENSION` → status 400, `image #${index} exceeds ${MAX_IMAGE_DIMENSION} pixels per side`.

Import `inspectImageBytes` from `../shared/image-inspect.js` and the two constants from `../shared/upload-limits.js`.

- [ ] **Step 9: Run the targeted tests**

Run: `npx vitest run shared/image-inspect.test.ts server/send-body.test.ts`
Expected: PASS.

- [ ] **Step 10: Update `CLAUDE.md`**

In the client section, replace the sentence that says the raw/base64 size pair and the 20-file cap live in `shared/upload-limits.ts` with a sentence naming the full image policy: 10 MiB per image, 20 images per message, 64,000,000 pixels, 65,535 pixels per side, and the server-side header inspection in `shared/image-inspect.ts` (`server/send-body.test.ts` pins the limits and the declared-type match).

- [ ] **Step 11: Typecheck, lint, commit**

Run: `npm run typecheck && npm run lint`
Expected: both exit 0.

```bash
git add shared/image-inspect.ts shared/image-inspect.test.ts shared/upload-limits.ts server/send-body.ts server/send-body.test.ts CLAUDE.md
git commit -m "feat(uploads): verify image bytes and dimensions before dispatch"
```

---

### Task 3: 255-byte stored filename cap

**Files:**
- Modify: `server/attachment-paths.ts`
- Modify: `server/attachment-paths.test.ts`
- Modify: `.agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md`

**Interfaces:**
- Consumes: nothing.
- Produces: `export const MAX_STORED_NAME_BYTES = 255`; `sanitizeStoredName` never returns a leaf whose UTF-8 encoding exceeds 255 bytes.

- [ ] **Step 1: Write the failing tests**

In `server/attachment-paths.test.ts`, replace the `re-trims trailing dots and spaces exposed by the 200-char cut` test with byte-cap cases:

```ts
it('caps stored names at 255 UTF-8 bytes', () => {
  expect(sanitizeStoredName('中'.repeat(300))).toBe('中'.repeat(85))
  expect(sanitizeStoredName('😀'.repeat(100))).toBe('😀'.repeat(63))
  expect(sanitizeStoredName('a'.repeat(254) + '.b')).toBe('a'.repeat(254))
  expect(sanitizeStoredName('a'.repeat(255) + '.b')).toBe('a'.repeat(255))
  expect(Buffer.byteLength(sanitizeStoredName('中'.repeat(300)), 'utf8')).toBeLessThanOrEqual(255)
})

it('keeps the reserved-name prefix after byte truncation', () => {
  expect(sanitizeStoredName('CON')).toBe('_CON')
  expect(sanitizeStoredName('CON.' + 'a'.repeat(300))).toBe('_CON.' + 'a'.repeat(250))
})
```

`_CON.` is 5 bytes, so 250 `a` fills exactly 255. The stem check uses the segment before the first dot, so the dot is required for the reserved-name branch to fire.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx vitest run server/attachment-paths.test.ts`
Expected: FAIL — CJK names are cut at 200 characters and can exceed 255 bytes.

- [ ] **Step 3: Implement the byte truncation**

In `server/attachment-paths.ts`, add:

```ts
/** Stored leaf names are capped by UTF-8 byte length: ext4 and APFS limit a
 *  name to 255 bytes, while JavaScript string length counts UTF-16 units. */
export const MAX_STORED_NAME_BYTES = 255

function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0
  let out = ''
  for (const ch of value) {
    const n = Buffer.byteLength(ch, 'utf8')
    if (bytes + n > maxBytes) break
    out += ch
    bytes += n
  }
  return out
}
```

Change `sanitizeStoredName` to this order: strip directory components → remove control/reserved characters → trim trailing dots/spaces → fall back to `upload` if empty → prefix a Windows device stem → `truncateUtf8(..., MAX_STORED_NAME_BYTES)` → trim trailing dots/spaces again → fall back to `upload` if the result is empty.

Do not truncate before the Windows device check; the underscore prefix must survive.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx vitest run server/attachment-paths.test.ts`
Expected: PASS.

- [ ] **Step 5: Update the storage Agent Note**

In `.agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md`, extend the layout bullet: the alias leaf name is sanitized and capped at 255 UTF-8 bytes, so a long non-ASCII upload name cannot fail publication on ext4/APFS.

- [ ] **Step 6: Typecheck, lint, verify notes, commit**

Run: `npm run typecheck && npm run lint && npm run verify:agent-notes`
Expected: all exit 0.

```bash
git add server/attachment-paths.ts server/attachment-paths.test.ts .agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md
git commit -m "fix(uploads): cap stored filenames at 255 UTF-8 bytes"
```

---

### Task 4: Durable ancestor directories

**Files:**
- Modify: `server/attachment-object-store.ts`
- Modify: `server/attachment-object-store.test.ts`
- Modify: `.agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md`

**Interfaces:**
- Consumes: existing `attachmentRoot`, `objectPathOf`, `aliasPathOf`.
- Produces: no public API change. `AttachmentObjectStore.publishStream` establishes the state dir and every ancestor below the filesystem root as durable once per process, then makes each publication directory durable before returning.

- [ ] **Step 1: Write the failing tests**

In `server/attachment-object-store.test.ts`, import `vi`, `promises as fs`, and `constants` from `node:fs`. Add a POSIX-only test:

```ts
it.skipIf(process.platform === 'win32')('fsyncs the store root and its ancestors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crw-store-'))
  const openSpy = vi.spyOn(fs, 'open')
  try {
    const store = new AttachmentObjectStore(dir)
    await store.publishStream({ chunks: chunks('hello'), name: 'a.txt', maxBytes: 100 })
    const syncedDirs = openSpy.mock.calls
      .filter(([, flags]) => flags === constants.O_RDONLY)
      .map(([path]) => String(path))
    expect(syncedDirs).toContain(join(dir, 'claude-web-attachments', 'v1'))
    expect(syncedDirs).toContain(join(dir, 'claude-web-attachments'))
    expect(syncedDirs).toContain(dir)
  } finally {
    openSpy.mockRestore()
    cleanup(dir)
  }
})
```

Add a second POSIX-only test for the once-per-process proof:

```ts
it.skipIf(process.platform === 'win32')('does not re-walk above the state dir for a second store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crw-store-'))
  const openSpy = vi.spyOn(fs, 'open')
  try {
    await new AttachmentObjectStore(dir).publishStream({ chunks: chunks('one'), name: 'a.txt', maxBytes: 100 })
    openSpy.mockClear()
    await new AttachmentObjectStore(dir).publishStream({ chunks: chunks('two'), name: 'b.txt', maxBytes: 100 })
    const syncedDirs = openSpy.mock.calls
      .filter(([, flags]) => flags === constants.O_RDONLY)
      .map(([path]) => String(path))
    expect(syncedDirs).toContain(join(dir, 'claude-web-attachments'))
    expect(syncedDirs).not.toContain(dirname(dir))
  } finally {
    openSpy.mockRestore()
    cleanup(dir)
  }
})
```

Import `dirname` from `node:path`.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx vitest run server/attachment-object-store.test.ts`
Expected: FAIL on POSIX — the store root and `claude-web-attachments` are never opened for fsync.

- [ ] **Step 3: Implement the ancestor proof**

In `server/attachment-object-store.ts`:

```ts
const durableHomes = new Set<string>()
```

Add `private readonly stateDir: string`; the constructor stores `this.stateDir = resolvePath(stateDir)` and passes it to `attachmentRoot`.

Add two private methods:

```ts
private async ensureDurableHome(): Promise<string> {
  if (!durableHomes.has(this.stateDir)) {
    await this.ensureDurableDirectory(this.stateDir, parse(this.stateDir).root)
    durableHomes.add(this.stateDir)
  }
  return this.stateDir
}

private async ensureDurableDirectory(path: string, boundary: string): Promise<void> {
  const target = resolvePath(path)
  const stop = resolvePath(boundary)
  await this.ensureDirectory(target)
  let level = target
  while (level !== stop) {
    const parent = dirname(level)
    await this.syncDirectory(parent)
    if (parent === level) return
    level = parent
  }
}
```

In `publishStream`, before creating the temp file:

```ts
const boundary = await this.ensureDurableHome()
await this.ensureDurableDirectory(join(this.root, 'tmp'), boundary)
```

Replace the `ensureDirectory(dirname(objectPath))` and `ensureDirectory(dirname(aliasPath))` calls with `ensureDurableDirectory(dirname(...), boundary)`. Keep the existing post-link `syncDirectories([objectPath, aliasPath])` call: the pre-link call makes the directory entries durable, and the post-link call makes the new file entries durable.

`syncDirectory` is the single fsync point. The `win32` guard currently lives in its caller `syncDirectories`, but `ensureDurableDirectory` calls `syncDirectory` directly, so move the guard into `syncDirectory` (and keep the outer fast path). Otherwise every Windows publication fails with `EPERM`.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx vitest run server/attachment-object-store.test.ts`
Expected: PASS on POSIX; on Windows the two new tests are skipped and the existing tests pass.

- [ ] **Step 5: Update the storage Agent Note**

In `.agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md`, replace “fsync the ancestor directories (skipped on Windows)” with the precise decision: the store establishes the state dir and every ancestor below the filesystem root as durable once per process, then fsyncs each publication directory (skipped on Windows). Add a consequence: a filesystem that refuses directory fsync fails the upload rather than returning a reference whose directory entry is unproven.

- [ ] **Step 6: Typecheck, lint, verify notes, commit**

Run: `npm run typecheck && npm run lint && npm run verify:agent-notes`
Expected: all exit 0.

```bash
git add server/attachment-object-store.ts server/attachment-object-store.test.ts .agents/notes/implemented/architecture/2026-11-07-content-addressed-upload-storage.md
git commit -m "fix(uploads): make attachment store ancestors durable"
```

---

## Verification

Run all four targeted suites together:

```bash
npx vitest run shared/image-inspect.test.ts server/send-body.test.ts server/attachment-paths.test.ts server/attachment-object-store.test.ts src/hooks/usePastedImages.test.ts src/hooks/usePastedImages.test.tsx
npm run typecheck
npm run lint
```

Expected: all pass, both typechecks clean, lint clean.

If the full `npm test` is run while another session has uncommitted unrelated changes, record those failures separately; they are not part of this plan's gate.