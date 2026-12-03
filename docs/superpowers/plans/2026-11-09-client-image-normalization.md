# Client-side Image Normalization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Normalize every composer image before it enters the draft: apply EXIF orientation, strip metadata, downscale under the DSH pixel budget, re-encode to JPEG/WebP under a 4 MiB target, and keep the original facts for the UI and source-size accounting.

**Architecture:** A pure, browser-safe policy module (`shared/image-normalize.ts`) mirrors DSH's geometry and limits. A browser-only encoder (`src/utils/image-normalize.ts`) decodes the `File` through an `<img>` element (which applies EXIF orientation), draws it to a canvas, scans alpha, runs the 85/75/60 quality ladder, verifies the encoded output with the existing header inspector, and returns base64 + normalized metadata. `usePastedImages` calls it once per accepted file; the wire format and server admission are unchanged.

**Tech Stack:** TypeScript, React 19, browser canvas (`HTMLImageElement`, `canvas.toBlob`), Vitest.

**Spec:** The “Background — DSH policy and chosen deviations” section of this plan is self-contained. External reference: `D:\codes\deepseek-harness\packages\attachment\attachment-local\src\normalization.ts`, `encoding.ts`, and `image.ts`.

## Global Constraints

- No new runtime dependency. No `sharp`, no WASM image codec. Browser canvas only.
- Source admission limits stay unchanged: 10 MiB per image, 20 images per message, 20 MiB source aggregate, 28 MB base64 wire cap. Normalization shrinks the wire; it does **not** lift these limits. Lifting them requires the separate image-upload endpoint (P1-2).
- Always re-encode. No clean-source pass-through (unlike DSH); the browser cannot cheaply prove 8-bit sRGB/sRGBA with no metadata, and canvas re-encoding is what applies orientation and strips metadata.
- The encoded output’s actual type and dimensions are verified with `inspectImageBytes` before use; the encoder’s requested type is not trusted.
- `shared/image-normalize.ts` must stay browser-safe (no DOM, no Node imports).
- CSS uses theme variables only; no hardcoded colors.
- Run `npm run typecheck`, the targeted Vitest files, and `npm run lint` before each commit.

## Review Focus

1. A 4000×3000 image downscales within the 2048×2048 total-pixel budget and keeps its aspect ratio, while a 4000×500 panorama under the budget stays 4000×500 because the 8192 long-edge cap applies only after the pixel budget.
2. A transparent PNG/GIF/WebP outputs WebP and preserves alpha; an opaque PNG or a JPEG outputs JPEG.
3. A source that misses the 4 MiB target at quality 0.85 steps down to 0.75 and 0.60, and keeps the smallest output when every quality misses.
4. The decoded (EXIF-oriented) image dimensions drive normalization and `original.width/height`, not the un-oriented header dimensions.
5. A corrupt/truncated image is refused before dispatch without dropping the rest of the batch; overlapping batches and a clear during normalization cannot commit stale images.

## Background — DSH policy and chosen deviations

DSH’s local attachment backend stores one normalized image per source, then derives provider-request variants later:

| Policy | DSH value |
|---|---|
| Total-pixel budget | `2048 × 2048` (4,194,304 px) |
| Long-edge cap after the budget | 8192 px |
| Encoded-byte target | 4 MiB |
| Quality ladder | 85 / 75 / 60 |
| Codec | WebP when the source has alpha, JPEG otherwise |
| Source admission | 50 MiB per image, 20 images, 200 MiB aggregate, 64 MP, 65,535 per side |

Our P0 work already enforces 20 images, 10 MiB per image, 20 MiB source aggregate, 64 MP and 65,535 per side. This plan keeps those source limits and adds the normalization stage DSH uses before a model request.

Chosen deviations and why:

- **Canvas, not sharp.** The host ships as a single `npx` file and marks only the Agent SDK external; a native image dependency would require platform binaries. The browser already decodes the image for the composer preview.
- **`<img>` + canvas, not `createImageBitmap`.** Modern browsers apply EXIF orientation to an `<img>` and report oriented `naturalWidth`/`naturalHeight`; drawing that element applies the same orientation. `createImageBitmap`’s `imageOrientation` support varies by browser.
- **Always re-encode.** DSH passes through already-clean images byte-identically. The browser cannot cheaply prove 8-bit sRGB/sRGBA, no metadata, and no orientation tag; always drawing through canvas normalizes all of them. The cost is a slight quality loss on small images.
- **Alpha by pixel scan.** DSH reads sharp’s `hasAlpha`. We draw the normalized raster and scan the alpha channel (`getImageData`); JPEG sources skip the scan and use JPEG. If `getImageData` throws, WebP is the safe fallback.
- **Output verification.** The encoded blob is inspected with `inspectImageBytes`; the returned `mediaType`/`width`/`height` come from the actual output bytes, so a browser that silently falls back to PNG is handled correctly.
- **Not deterministic across browsers.** Canvas encoders differ by browser/version, unlike DSH’s pinned sharp build. Within one draft the bytes are computed once and reused.

## File Structure

- Create `shared/image-normalize.ts` — pure geometry policy and constants.
- Create `shared/image-normalize.test.ts` — pure policy tests.
- Create `src/utils/image-normalize.ts` — browser encoder with injectable seams.
- Create `src/utils/image-normalize.test.ts` — encoder tests with fake canvas/image deps.
- Modify `src/types.ts` — `PastedImageOriginal`; `PastedImage.original?`.
- Modify `src/utils/file-to-base64.ts` — accept `Blob` (File is a Blob).
- Modify `src/hooks/usePastedImages.ts` — replace FileReader/dimension intake with `preparePastedImage`.
- Modify `src/hooks/usePastedImages.test.ts` / `.test.tsx` — mock the normalizer; update the decode/pending seams.
- Modify `src/state/inputHistoryImages.ts` — persist `original`.
- Modify `src/utils/imageDecodeCache.ts` — carry `original` through recall.
- Modify `src/hooks/useDraftImages.ts` — compare `original` in `persistedEquals`.
- Modify `src/components/ComposerImagePreviews.tsx` — “Compressed” badge.
- Modify `src/components/ComposerImagePreviews.test.tsx` — badge tests.
- Modify `src/styles/chat.css` — badge styles.
- Modify `CLAUDE.md` — document the normalization policy.
- Create `.agents/notes/implemented/feature/2026-11-09-client-image-normalization.md` — decision record.

---

### Task 1: Shared normalization policy

**Files:**
- Create: `shared/image-normalize.ts`
- Create: `shared/image-normalize.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `export const NORMALIZED_IMAGE_MAX_PIXELS = 2048 * 2048`
  - `export const NORMALIZED_IMAGE_MAX_DIMENSION = 8192`
  - `export const NORMALIZED_IMAGE_MAX_BYTES = 4 * 1024 * 1024`
  - `export const NORMALIZED_IMAGE_QUALITIES = [0.85, 0.75, 0.6] as const`
  - `export function requestImageDimensions(width: number, height: number, maxPixels: number): { width: number; height: number }`
  - `export function normalizedImageDimensions(width: number, height: number): { width: number; height: number }`

- [ ] **Step 1: Write the failing tests**

Create `shared/image-normalize.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import {
  NORMALIZED_IMAGE_MAX_BYTES,
  NORMALIZED_IMAGE_MAX_DIMENSION,
  NORMALIZED_IMAGE_MAX_PIXELS,
  NORMALIZED_IMAGE_QUALITIES,
  normalizedImageDimensions,
  requestImageDimensions,
} from './image-normalize'

describe('normalization constants', () => {
  it('matches the DSH policy', () => {
    expect(NORMALIZED_IMAGE_MAX_PIXELS).toBe(4_194_304)
    expect(NORMALIZED_IMAGE_MAX_DIMENSION).toBe(8192)
    expect(NORMALIZED_IMAGE_MAX_BYTES).toBe(4 * 1024 * 1024)
    expect(NORMALIZED_IMAGE_QUALITIES).toEqual([0.85, 0.75, 0.6])
  })
})

describe('requestImageDimensions', () => {
  it('leaves images inside the pixel budget unchanged', () => {
    expect(requestImageDimensions(1000, 1000, 4_194_304)).toEqual({ width: 1000, height: 1000 })
  })

  it('downscales proportionally and never exceeds the budget', () => {
    expect(requestImageDimensions(4000, 3000, 4_194_304)).toEqual({ width: 2364, height: 1773 })
  })

  it('rejects non-positive dimensions', () => {
    expect(() => requestImageDimensions(0, 10, 4_194_304)).toThrow(RangeError)
    expect(() => requestImageDimensions(10, 0, 4_194_304)).toThrow(RangeError)
  })
})

describe('normalizedImageDimensions', () => {
  it('applies the long-edge cap after the pixel budget', () => {
    // 10,000×500 is 5 MP: budgeting leaves 9157×458, then the 8192 cap applies.
    expect(normalizedImageDimensions(10_000, 500)).toEqual({ width: 8192, height: 409 })
  })

  it('keeps a panorama whose pixel count is inside the budget', () => {
    expect(normalizedImageDimensions(4000, 500)).toEqual({ width: 4000, height: 500 })
  })

  it('caps an extremely wide image at the long edge', () => {
    expect(normalizedImageDimensions(10_000, 1)).toEqual({ width: 8192, height: 1 })
  })
})
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx vitest run shared/image-normalize.test.ts`
Expected: FAIL — `Cannot find module './image-normalize'`.

- [ ] **Step 3: Implement the policy**

Create `shared/image-normalize.ts`. Its header comment must say the policy is copied from DSH and is browser-safe.

Copy DSH’s `requestImageDimensions` algorithm exactly:

- `scale = Math.min(1, Math.sqrt(maxPixels / (width * height)))`.
- If `scale === 1`, return the source dimensions.
- For `width >= height`: `projectedWidth = max(1, floor(width * scale))`, `projectedHeight = max(1, round(projectedWidth * height / width))`; while the product exceeds `maxPixels`, decrement width and recompute height.
- For `height > width`: the symmetric version (decrement height, recompute width).
- Throw `RangeError('image dimensions must be positive')` for non-positive inputs.

Implement `normalizedImageDimensions(width, height)`:

```ts
const budgeted = requestImageDimensions(width, height, NORMALIZED_IMAGE_MAX_PIXELS)
const longEdge = Math.max(budgeted.width, budgeted.height)
if (longEdge <= NORMALIZED_IMAGE_MAX_DIMENSION) return budgeted
const scale = NORMALIZED_IMAGE_MAX_DIMENSION / longEdge
return {
  width: Math.max(1, Math.floor(budgeted.width * scale)),
  height: Math.max(1, Math.floor(budgeted.height * scale)),
}
```

Export the constants and both functions.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx vitest run shared/image-normalize.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck, lint, commit**

Run: `npm run typecheck && npm run lint`
Expected: both exit 0.

```bash
git add shared/image-normalize.ts shared/image-normalize.test.ts
git commit -m "feat(uploads): add shared image normalization policy"
```

---

### Task 2: Browser image encoder

**Files:**
- Create: `src/utils/image-normalize.ts`
- Create: `src/utils/image-normalize.test.ts`
- Modify: `src/types.ts`
- Modify: `src/utils/file-to-base64.ts`

**Interfaces:**
- Consumes: `inspectImageBytes`, `InspectedImage` from `shared/image-inspect.ts`; `MAX_IMAGE_BYTES`, `MAX_IMAGE_PIXELS`, `MAX_IMAGE_DIMENSION` from `shared/upload-limits.ts`; `normalizedImageDimensions`, `NORMALIZED_IMAGE_MAX_BYTES`, `NORMALIZED_IMAGE_QUALITIES` from `shared/image-normalize.ts`.
- Produces:
  - `export interface PastedImageOriginal { mediaType: SupportedImageMediaType; width: number; height: number; size: number }` in `src/types.ts`
  - `export interface PastedImage { …; original?: PastedImageOriginal }` in `src/types.ts`
  - `export interface NormalizedImage { data: string; mediaType: SupportedImageMediaType; width: number; height: number; size: number; original: PastedImageOriginal }`
  - `export class ImageNormalizeError extends Error`
  - `export interface ImageNormalizeDeps { readFile?: (file: Blob) => Promise<ArrayBuffer>; loadImage?: (file: Blob) => Promise<LoadedImage>; createCanvas?: (width: number, height: number) => CanvasLike; toBase64?: (blob: Blob) => Promise<string> }`
  - `export function preparePastedImage(file: Blob, options?: { maxBytes?: number; deps?: ImageNormalizeDeps }): Promise<NormalizedImage>`

- [ ] **Step 1: Add the types**

In `src/types.ts`, add `PastedImageOriginal` and the optional `original` field to `PastedImage`. `size` remains the **normalized** encoded byte length; `original.size` is the source file length.

In `src/utils/file-to-base64.ts`, change the parameter from `File` to `Blob` and update the comment (“Blob/File”). No behavior change.

- [ ] **Step 2: Write the failing encoder tests**

Create `src/utils/image-normalize.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest'
import { ImageNormalizeError, preparePastedImage, type ImageNormalizeDeps } from './image-normalize'
```

This module has no React. Define test helpers:

```ts
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

function sourcePng(width: number, height: number): ArrayBuffer {
  const b = new Uint8Array(24)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  b.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8)
  new DataView(b.buffer).setUint32(16, width)
  new DataView(b.buffer).setUint32(20, height)
  return b.buffer
}
```

`sourceJpeg(width, height)` uses the JPEG SOF layout below without padding.

For encoded output blobs, build a valid header with the canvas dimensions plus padding:

- JPEG: `FF D8`, APP0 segment (`FF E0`, `00 10`, 14 bytes), SOF0 (`FF C0`, `00 0B`, `08`, height BE, width BE, `01 01 11 00`), padding zeros, `FF D9`.
- WebP: `RIFF` + LE size + `WEBP` + `VP8X` + LE chunk size 10 + flags/reserved + `width-1` u24 LE + `height-1` u24 LE + padding zeros.
- PNG fallback: the `sourcePng` header + padding.

The output sizes in the ladder tests (80–120 bytes) are above every header length, so padding controls the final size.

Return `new Blob([bytes], { type })` from the fake `toBlob`.

A fake normalizer deps harness:

```ts
function fakeDeps(opts: {
  source: ArrayBuffer
  imageWidth: number
  imageHeight: number
  alpha?: number
  outputs: Array<{ type: string; size: number }>
  draw?: (image: unknown, dx: number, dy: number, dw: number, dh: number) => void
  /** Override the encoded blob, e.g. to return malformed bytes. */
  outputBytes?: (type: string, width: number, height: number) => Blob
}): { deps: ImageNormalizeDeps; qualities: Array<{ type: string; quality: number }>; close: ReturnType<typeof vi.fn> } {
  const qualities: Array<{ type: string; quality: number }> = []
  let next = 0
  const close = vi.fn()
  return {
    qualities,
    close,
    deps: {
      readFile: async () => opts.source,
      loadImage: async () => ({
        image: {} as CanvasImageSource,
        width: opts.imageWidth,
        height: opts.imageHeight,
        close,
      }),
      createCanvas: (width: number, height: number) => ({
        width,
        height,
        getContext: () => ({
          drawImage: opts.draw ?? (() => {}),
          getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, opts.alpha ?? 255]) }),
        }),
        toBlob: (cb: (blob: Blob | null) => void, type?: string, quality?: number) => {
          qualities.push({ type: type ?? '', quality: quality ?? 0 })
          const spec = opts.outputs[next++] ?? opts.outputs[opts.outputs.length - 1]
          cb(opts.outputBytes?.(spec.type, width, height) ?? outputBlob(spec.type, width, height, spec.size))
        },
      }),
    },
  }
}
```

`outputBlob(type, width, height, size)` builds the header + padding to exactly `size` bytes. If `size < header.length`, pad to `header.length`; tests choose sizes above the header.

Tests:

```ts
it('decodes, normalizes, and returns normalized dimensions', async () => {
  const { deps, qualities, close } = fakeDeps({
    source: sourcePng(4000, 3000),
    imageWidth: 4000,
    imageHeight: 3000,
    alpha: 255,
    outputs: [{ type: 'image/jpeg', size: 1000 }],
  })
  const out = await preparePastedImage(new Blob(['source']), { maxBytes: 10_000, deps })
  expect(out.width).toBe(2364)
  expect(out.height).toBe(1773)
  expect(out.mediaType).toBe('image/jpeg')
  expect(out.original).toEqual({ mediaType: 'image/png', width: 4000, height: 3000, size: 6 })
  expect(qualities).toEqual([{ type: 'image/jpeg', quality: 0.85 }])
  expect(close).toHaveBeenCalled()
})

it('uses the decoded (oriented) dimensions, not the header dimensions', async () => {
  const draw = vi.fn()
  const { deps } = fakeDeps({
    source: sourcePng(4000, 3000),
    imageWidth: 3000,
    imageHeight: 4000,
    alpha: 255,
    draw,
    outputs: [{ type: 'image/jpeg', size: 1000 }],
  })
  const out = await preparePastedImage(new Blob(['source']), { maxBytes: 10_000, deps })
  expect(out.original.width).toBe(3000)
  expect(out.original.height).toBe(4000)
  expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 1773, 2364)
})

it('skips the alpha scan for a JPEG source', async () => {
  const { deps, qualities } = fakeDeps({
    source: sourceJpeg(10, 10),
    imageWidth: 10,
    imageHeight: 10,
    alpha: 0,
    outputs: [{ type: 'image/jpeg', size: 100 }],
  })
  const out = await preparePastedImage(new Blob(['source']), { maxBytes: 10_000, deps })
  expect(out.mediaType).toBe('image/jpeg')
  expect(qualities[0]?.type).toBe('image/jpeg')
})

it('routes alpha sources to WebP and opaque PNG sources to JPEG', async () => {
  const alpha = fakeDeps({
    source: sourcePng(10, 10),
    imageWidth: 10,
    imageHeight: 10,
    alpha: 0,
    outputs: [{ type: 'image/webp', size: 100 }],
  })
  const webp = await preparePastedImage(new Blob(['source']), { maxBytes: 10_000, deps: alpha.deps })
  expect(webp.mediaType).toBe('image/webp')
  expect(alpha.qualities[0]?.type).toBe('image/webp')

  const opaque = fakeDeps({
    source: sourcePng(10, 10),
    imageWidth: 10,
    imageHeight: 10,
    alpha: 255,
    outputs: [{ type: 'image/jpeg', size: 100 }],
  })
  const jpeg = await preparePastedImage(new Blob(['source']), { maxBytes: 10_000, deps: opaque.deps })
  expect(jpeg.mediaType).toBe('image/jpeg')
  expect(opaque.qualities[0]?.type).toBe('image/jpeg')
})

it('walks the quality ladder and stops at the first fitting output', async () => {
  const { deps, qualities } = fakeDeps({
    source: sourcePng(10, 10),
    imageWidth: 10,
    imageHeight: 10,
    alpha: 255,
    outputs: [
      { type: 'image/jpeg', size: 120 },
      { type: 'image/jpeg', size: 80 },
      { type: 'image/jpeg', size: 50 },
    ],
  })
  const out = await preparePastedImage(new Blob(['source']), { maxBytes: 100, deps })
  expect(out.size).toBe(80)
  expect(qualities.map((q) => q.quality)).toEqual([0.85, 0.75])
})

it('keeps the smallest output when every quality misses', async () => {
  const { deps, qualities } = fakeDeps({
    source: sourcePng(10, 10),
    imageWidth: 10,
    imageHeight: 10,
    alpha: 255,
    outputs: [
      { type: 'image/jpeg', size: 120 },
      { type: 'image/jpeg', size: 110 },
      { type: 'image/jpeg', size: 90 },
    ],
  })
  const out = await preparePastedImage(new Blob(['source']), { maxBytes: 100, deps })
  expect(out.size).toBe(90)
  expect(qualities).toHaveLength(3)
})

it('refuses malformed source bytes and source pixel/side caps', async () => {
  await expect(preparePastedImage(new Blob(['source']), {
    deps: { readFile: async () => new TextEncoder().encode('not an image').buffer },
  })).rejects.toBeInstanceOf(ImageNormalizeError)

  await expect(preparePastedImage(new Blob(['source']), {
    deps: { readFile: async () => sourcePng(10_000, 10_000) },
  })).rejects.toThrow(/pixels/)

  await expect(preparePastedImage(new Blob(['source']), {
    deps: { readFile: async () => sourcePng(70_000, 1) },
  })).rejects.toThrow(/per side/)
})

it('rejects an output that is not a supported image', async () => {
  const { deps } = fakeDeps({
    source: sourcePng(10, 10),
    imageWidth: 10,
    imageHeight: 10,
    alpha: 255,
    outputs: [{ type: 'image/jpeg', size: 4 }],
    outputBytes: () => new Blob(['AAAA'], { type: 'image/jpeg' }),
  })
  await expect(preparePastedImage(new Blob(['source']), { maxBytes: 10_000, deps }))
    .rejects.toBeInstanceOf(ImageNormalizeError)
})
```

- [ ] **Step 3: Run the encoder tests and confirm they fail**

Run: `npx vitest run src/utils/image-normalize.test.ts`
Expected: FAIL — `Cannot find module './image-normalize'`.

- [ ] **Step 4: Implement `preparePastedImage`**

Create `src/utils/image-normalize.ts`.

Default deps:

- `readFile: (file) => file.arrayBuffer()`.
- `loadImage`: create a blob URL, `const img = new Image(); img.src = url; await img.decode()`; return `{ image: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) }`. On decode failure or zero dimensions, revoke and throw `ImageNormalizeError('This image could not be decoded.')`.
- `createCanvas`: `const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height; return canvas`.
- `toBase64: fileToBase64`.

Algorithm:

1. `const bytes = new Uint8Array(await deps.readFile(file))`.
2. `const inspected = inspectImageBytes(bytes)`; if `!inspected.ok`, throw `ImageNormalizeError('This file is not a valid PNG, JPEG, GIF, or WebP image.')`.
3. Source caps: `inspected.image.width * inspected.image.height > MAX_IMAGE_PIXELS` → `ImageNormalizeError('This image is too large to process. Max 64000000 pixels.')`; `Math.max(width, height) > MAX_IMAGE_DIMENSION` → `ImageNormalizeError('This image is too large to process. Max 65535 pixels per side.')`.
4. `const loaded = await deps.loadImage(file)`; use `loaded.width/height` (decoded/oriented) for `normalizedImageDimensions`.
5. `const normalized = normalizedImageDimensions(loaded.width, loaded.height)`.
6. `const canvas = deps.createCanvas(normalized.width, normalized.height)`; `const ctx = canvas.getContext('2d', { willReadFrequently: true })`; if null, close the image and throw.
7. `ctx.drawImage(loaded.image, 0, 0, normalized.width, normalized.height)`; `loaded.close()`.
8. Alpha: `const hasAlpha = inspected.image.mediaType === 'image/jpeg' ? false : scanAlpha(ctx, normalized.width, normalized.height)`. `scanAlpha` reads `getImageData(0, 0, width, height).data` and returns true on the first `data[i + 3] < 255`; on throw, return true.
9. Requested type: `hasAlpha ? 'image/webp' : 'image/jpeg'`.
10. Quality ladder: for each quality in `NORMALIZED_IMAGE_QUALITIES`, `const blob = await canvasToBlob(canvas, requestedType, quality)`; track the smallest; if `blob.size <= maxBytes`, break; if `blob.type !== requestedType`, break (the browser fell back to another codec, so lower qualities cannot help).
11. `const chosen = smallest` (must exist). `const outBytes = new Uint8Array(await chosen.arrayBuffer())`; `const verified = inspectImageBytes(outBytes)`; if `!verified.ok` or `!isSupportedImageMediaType(verified.image.mediaType)`, throw `ImageNormalizeError('The normalized image could not be verified.')`.
12. Return:
    ```ts
    {
      data: await deps.toBase64(chosen),
      mediaType: verified.image.mediaType,
      width: verified.image.width,
      height: verified.image.height,
      size: chosen.size,
      original: {
        mediaType: inspected.image.mediaType,
        width: loaded.width,
        height: loaded.height,
        size: file.size,
      },
    }
    ```
13. Ensure `loaded.close()` runs in a `finally` even when drawing/encoding throws; `chosen` output blobs need no cleanup.

`canvasToBlob` wraps `canvas.toBlob(cb, type, quality)` in a Promise and rejects with `ImageNormalizeError('Image encoding failed.')` on `null`.

- [ ] **Step 5: Run the encoder tests and confirm they pass**

Run: `npx vitest run src/utils/image-normalize.test.ts`
Expected: PASS.

- [ ] **Step 6: Typecheck, lint, commit**

Run: `npm run typecheck && npm run lint`
Expected: both exit 0.

```bash
git add shared/image-normalize.ts shared/image-normalize.test.ts src/utils/image-normalize.ts src/utils/image-normalize.test.ts src/types.ts src/utils/file-to-base64.ts
git commit -m "feat(uploads): normalize composer images in the browser"
```

---

### Task 3: Composer intake uses the normalizer

**Files:**
- Modify: `src/hooks/usePastedImages.ts`
- Modify: `src/hooks/usePastedImages.test.ts`
- Modify: `src/hooks/usePastedImages.test.tsx`

**Interfaces:**
- Consumes: `preparePastedImage`, `ImageNormalizeError` from `src/utils/image-normalize.ts`; `PastedImage.original` from `src/types.ts`.
- Produces: `addImages` stores normalized `data`/`mediaType`/`width`/`height`/`size` plus `original`; source-size accounting uses `original.size ?? size`.

- [ ] **Step 1: Update the hook tests to mock the normalizer**

At the top of `src/hooks/usePastedImages.test.tsx`:

```ts
import type { NormalizedImage } from '../utils/image-normalize'

const prepareMock = vi.hoisted(() => vi.fn())
vi.mock('../utils/image-normalize', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/image-normalize')>()
  return { ...actual, preparePastedImage: prepareMock }
})

function normalizedFor(file: File, overrides: Partial<NormalizedImage> = {}): NormalizedImage {
  return {
    data: 'NORMALIZED',
    mediaType: 'image/webp',
    width: 10,
    height: 20,
    size: 5,
    original: { mediaType: 'image/png', width: 10, height: 20, size: file.size },
    ...overrides,
  }
}

beforeEach(() => {
  prepareMock.mockReset()
  prepareMock.mockImplementation(async (file: File) => normalizedFor(file))
})
```

Remove `FakeFileReader`, `FakeImage`, `ManualFileReader`, `stubDecodeGlobals`, `unstubDecodeGlobals`, `stubManualDecode`, `flushOneReader`, `flushManualReaders`. Add:

```ts
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
```

Update the tests:

- `adds every supported image in source order` — assert `prepareMock` was called twice, each image’s `data` is `'NORMALIZED'`, and `original.size` equals the source file size.
- `counts the whole batch against the total limit` — the hook now sums `img.original?.size ?? img.size`; the fake normalizer returns `original.size = file.size`, so the same two-accepted/third-refused expectation holds.
- `skips an oversized image without dropping the rest` — assert `prepareMock` is not called for the oversized file and is called once for the valid file.
- `skips an unsupported image type` — `prepareMock` is not called.
- `does not stamp a mutation when every file is refused` — `prepareMock` is not called.
- `returns null when the whole batch lands` — unchanged.
- `returns the refusal message on every call` — `prepareMock` is not called.
- Overlapping-batch tests — unchanged behavior; prepare resolves immediately.
- `caps images per message` — assert `prepareMock` was called 20 times.
- `pending` tests — replace manual readers with deferred prepare promises:
  ```ts
  const pending = deferred<NormalizedImage>()
  prepareMock.mockReturnValueOnce(pending.promise)
  let adding!: Promise<string | null>
  act(() => { adding = result.current.addImages([new File(['a'], 'a.png', { type: 'image/png' })]) })
  expect(result.current.pending).toBe(true)
  await act(async () => { pending.resolve(normalizedFor(file)); await adding })
  expect(result.current.pending).toBe(false)
  ```
  For the overlapping test, use two deferred promises and resolve them in order.
- `discards the whole in-flight batch when cleared during decoding` — use a deferred prepare, call `clear()`, resolve, await; assert `images` empty.
- `mutationsRef` add test — prepare resolves immediately; the clear-mid case uses a deferred prepare.

`src/hooks/usePastedImages.test.ts` needs no mock: its oversized and aggregate-refusal cases reject before `preparePastedImage` is called.

- [ ] **Step 2: Run the hook tests and confirm they fail**

Run: `npx vitest run src/hooks/usePastedImages.test.ts src/hooks/usePastedImages.test.tsx`
Expected: FAIL — the hook still reads through `FileReader` and stores base64/dimensions from the old seam.

- [ ] **Step 3: Implement the hook changes**

In `src/hooks/usePastedImages.ts`:

- Remove the `fileToBase64` import and the local `getImageDimensions` function.
- Import `ImageNormalizeError`, `preparePastedImage` from `../utils/image-normalize`.
- In the aggregate computation, use `(img.original?.size ?? img.size)`:
  ```ts
  let total = imagesRef.current.reduce((sum, img) => sum + (img.original?.size ?? img.size), 0) + reservedBytesRef.current
  ```
- In the decode chunk, replace the FileReader/dimension work with:
  ```ts
  const processed = await Promise.all(chunk.map(async (file) => {
    let previewUrl: string | undefined
    try {
      const url = URL.createObjectURL(file)
      previewUrl = url
      allUrlsRef.current.add(url)
      const normalized = await preparePastedImage(file)
      return { file, url, normalized }
    } catch (err) {
      if (previewUrl !== undefined) revokeUrl(previewUrl)
      return {
        file,
        error: err instanceof ImageNormalizeError
          ? err.message
          : `Could not process image: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }))
  for (const entry of processed) {
    if ('error' in entry) {
      refuse(entry.error)
      continue
    }
    if (clearGenerationRef.current !== generation) {
      revokeUrl(entry.url)
      continue
    }
    pendingReleaseRef.current += entry.file.size
    pendingReleaseCountRef.current += 1
    committedBytes += entry.file.size
    committedCount += 1
    bumpMutations('add')
    setImages((prev) => [...prev, {
      id: randomId(),
      data: entry.normalized.data,
      mediaType: entry.normalized.mediaType,
      width: entry.normalized.width,
      height: entry.normalized.height,
      size: entry.normalized.size,
      original: entry.normalized.original,
      previewUrl: entry.url,
    }])
  }
  ```
- Keep the per-file `MAX_IMAGE_BYTES` check and `isSupportedImageMediaType(file.type)` routing.
- Keep the byte/count reservation release math unchanged: it accounts source bytes (`entry.file.size`) because the aggregate is a source-size cap.

- [ ] **Step 4: Run the hook tests and confirm they pass**

Run: `npx vitest run src/hooks/usePastedImages.test.ts src/hooks/usePastedImages.test.tsx`
Expected: PASS.

- [ ] **Step 5: Typecheck, lint, commit**

Run: `npm run typecheck && npm run lint`
Expected: both exit 0.

```bash
git add src/hooks/usePastedImages.ts src/hooks/usePastedImages.test.ts src/hooks/usePastedImages.test.tsx
git commit -m "feat(uploads): normalize images on composer intake"
```

---

### Task 4: Persist and recall original-image facts

**Files:**
- Modify: `src/state/inputHistoryImages.ts`
- Modify: `src/utils/imageDecodeCache.ts`
- Modify: `src/hooks/useDraftImages.ts`
- Modify: `src/state/inputHistoryImages.test.ts`
- Modify: `src/utils/imageDecodeCache.test.ts`
- Modify: `src/hooks/useDraftImages.test.tsx`

**Interfaces:**
- Consumes: `PastedImageOriginal` from `src/types.ts`.
- Produces: `PersistedImage.original?: PastedImageOriginal`; `toPersistedImage` preserves it; `buildPastedImages` restores it; `persistedEquals` compares it.

- [ ] **Step 1: Write the failing tests**

In `src/state/inputHistoryImages.test.ts`, add a round-trip case with `original`:

```ts
it('round-trips the original-image facts', async () => {
  const withOriginal = {
    ...img(),
    original: { mediaType: 'image/png' as const, width: 4000, height: 3000, size: 9_000_000 },
  }
  await putImages('e1', [withOriginal])
  expect(await getImages('e1')).toEqual([withOriginal])
})
```

In `src/utils/imageDecodeCache.test.ts`, add a case where the persisted image carries `original` and the built `PastedImage` exposes it.

In `src/hooks/useDraftImages.test.tsx`, add a case proving that an `original`-only change triggers a write (two puts), while an unchanged `original` does not.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npx vitest run src/state/inputHistoryImages.test.ts src/utils/imageDecodeCache.test.ts src/hooks/useDraftImages.test.tsx`
Expected: FAIL — `original` is dropped by `toPersistedImage`/`buildPastedImages`, and `persistedEquals` ignores it.

- [ ] **Step 3: Implement the carry-through**

- `src/state/inputHistoryImages.ts`: add `original?: PastedImageOriginal` to `PersistedImage`; include `original: img.original` in `toPersistedImage`.
- `src/utils/imageDecodeCache.ts`: include `original: p.original` in the `PastedImage` returned by `buildPastedImages`.
- `src/hooks/useDraftImages.ts`: extend `persistedEquals` with an `original` comparison:
  ```ts
  function sameOriginal(a?: PersistedImage['original'], b?: PersistedImage['original']): boolean {
    if (a === undefined || b === undefined) return a === b
    return a.mediaType === b.mediaType && a.width === b.width && a.height === b.height && a.size === b.size
  }
  ```
  Add `|| !sameOriginal(a[i].original, b[i].original)` to the per-image comparison.

Old IDB records have no `original`; the field is optional and needs no migration.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npx vitest run src/state/inputHistoryImages.test.ts src/utils/imageDecodeCache.test.ts src/hooks/useDraftImages.test.tsx`
Expected: PASS.

- [ ] **Step 5: Typecheck, lint, commit**

Run: `npm run typecheck && npm run lint`
Expected: both exit 0.

```bash
git add src/state/inputHistoryImages.ts src/utils/imageDecodeCache.ts src/hooks/useDraftImages.ts src/state/inputHistoryImages.test.ts src/utils/imageDecodeCache.test.ts src/hooks/useDraftImages.test.tsx
git commit -m "feat(uploads): persist normalized-image original facts"
```

---

### Task 5: Compressed badge, docs, and Agent Note

**Files:**
- Modify: `src/components/ComposerImagePreviews.tsx`
- Modify: `src/components/ComposerImagePreviews.test.tsx`
- Modify: `src/styles/chat.css`
- Modify: `CLAUDE.md`
- Create: `.agents/notes/implemented/feature/2026-11-09-client-image-normalization.md`

**Interfaces:**
- Consumes: `PastedImage.original`; `formatBytes` from `src/utils/format.ts`.
- Produces: a `.image-preview-compressed` badge when the original was downscaled or the normalized bytes are smaller.

- [ ] **Step 1: Write the failing badge test**

In `src/components/ComposerImagePreviews.test.tsx`, add:

```ts
it('shows a Compressed badge when the image was downscaled', () => {
  const downscaled: PastedImage = {
    ...pasted('p1', 'blob:mock-1'),
    original: { mediaType: 'image/png', width: 4000, height: 3000, size: 9_000_000 },
  }
  const { container } = setup([downscaled])
  const badge = container.querySelector('.image-preview-compressed')
  expect(badge).not.toBeNull()
  expect(badge?.getAttribute('title')).toContain('4000×3000')
})

it('omits the badge when the normalized image did not shrink', () => {
  const { container } = setup([pasted('p1', 'blob:mock-1')])
  expect(container.querySelector('.image-preview-compressed')).toBeNull()
})
```

`setup` already renders under `ImageViewerProvider`.

- [ ] **Step 2: Run the badge tests and confirm they fail**

Run: `npx vitest run src/components/ComposerImagePreviews.test.tsx`
Expected: FAIL — no badge markup exists.

- [ ] **Step 3: Implement the badge and styles**

In `ComposerImagePreviews.tsx`, import `formatBytes` and render inside `.image-preview-card`, as a sibling of the thumb and the remove button:

```tsx
const original = img.original !== undefined
  && (img.original.width !== img.width || img.original.height !== img.height || img.original.size > img.size)
  ? img.original
  : undefined
```

```tsx
{original && (
  <span
    className="image-preview-compressed"
    title={`Original ${original.width}×${original.height} (${formatBytes(original.size)})`}
  >
    Compressed
  </span>
)}
```

In `src/styles/chat.css`, after `.image-preview-card`:

```css
.image-preview-compressed {
  position: absolute;
  left: 2px;
  bottom: 2px;
  padding: 1px 4px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--bg) 76%, transparent);
  color: var(--fg);
  font-size: var(--fs-xs);
  line-height: 1.2;
  pointer-events: none;
}
```

No new color variables; both `--bg` and `--fg` already have dark/light definitions.

- [ ] **Step 4: Run the badge tests and confirm they pass**

Run: `npx vitest run src/components/ComposerImagePreviews.test.tsx`
Expected: PASS.

- [ ] **Step 5: Update `CLAUDE.md` and add the Agent Note**

In `CLAUDE.md`, extend the `usePastedImages` bullet after the sentence about the image policy: normalization happens client-side on intake, applies EXIF orientation through an `<img>` decode, downscales under the DSH 2048×2048 pixel budget / 8192 long-edge cap, re-encodes through the 85/75/60 ladder to a 4 MiB target (WebP when alpha, JPEG otherwise), verifies the output with `shared/image-inspect.ts`, and keeps `PastedImage.original` for the “Compressed” badge and source-size accounting. The shared policy is `shared/image-normalize.ts`; the browser encoder is `src/utils/image-normalize.ts`. Note that the source admission limits and base64 transport are unchanged.

Create `.agents/notes/implemented/feature/2026-11-09-client-image-normalization.md` with `Status: implemented` and sections:

- **Problem:** composer images were sent as original base64; large sources could exceed provider limits and inflated the wire/SDK transcript.
- **Decision:** browser canvas normalization with the DSH policy; always re-encode; output verified by the header inspector; original facts retained.
- **Alternatives considered:** sharp on the server (rejected: native dependency in a single-file `npx` package); `createImageBitmap` (rejected: orientation support varies; `<img>` applies EXIF consistently); clean-source pass-through (rejected: browser cannot cheaply prove metadata/bit-depth/color-space cleanliness).
- **Consequences:** normalized bytes are what the draft, transcript, and ring carry; the composer preview remains the original; canvas output is browser-dependent, not cross-browser deterministic; source limits stay at 10 MiB/20 images/20 MiB because lifting them needs the separate image-upload endpoint; a corrupt image is refused per image without dropping the batch.

- [ ] **Step 6: Verify notes, typecheck, lint, commit**

Run: `npm run verify:agent-notes && npm run typecheck && npm run lint`
Expected: all exit 0.

```bash
git add src/components/ComposerImagePreviews.tsx src/components/ComposerImagePreviews.test.tsx src/styles/chat.css CLAUDE.md .agents/notes/implemented/feature/2026-11-09-client-image-normalization.md
git commit -m "feat(uploads): show compressed-image badge and document normalization"
```

---

## Verification

Run the full targeted set:

```bash
npx vitest run shared/image-normalize.test.ts shared/image-inspect.test.ts src/utils/image-normalize.test.ts src/hooks/usePastedImages.test.ts src/hooks/usePastedImages.test.tsx src/state/inputHistoryImages.test.ts src/utils/imageDecodeCache.test.ts src/hooks/useDraftImages.test.tsx src/components/ComposerImagePreviews.test.tsx
npm run typecheck
npm run lint
npm run verify:agent-notes
```

Expected: all pass, both typechecks clean, lint clean, notes valid.

If the full `npm test` is run while another session has unrelated uncommitted changes, record those failures separately; they are not part of this plan’s gate.