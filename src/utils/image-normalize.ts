// Browser-side image normalization.
//
// The composer decodes the source through an <img> element (modern browsers
// apply EXIF orientation and report oriented natural dimensions), draws it to
// a canvas, scans the alpha channel, and re-encodes through the shared quality
// ladder. The encoded output is verified with the header inspector and handed
// back as the BLOB the intake queue uploads — no base64 string is produced on
// this path (the durable payload is the store ref the upload returns).

import { inspectImageBytes } from '../../shared/image-inspect'
import { isSupportedImageMediaType, type SupportedImageMediaType } from '../../shared/image-media'
import {
  NORMALIZED_IMAGE_MAX_BYTES,
  NORMALIZED_IMAGE_QUALITIES,
  normalizedImageDimensions,
} from '../../shared/image-normalize'
import { MAX_IMAGE_BYTES, MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS } from '../../shared/upload-limits'
import type { PastedImageOriginal } from '../types'
import type { TFunction } from '../i18n/useT'
import { formatBytes } from './format'

export class ImageNormalizeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImageNormalizeError'
  }
}

export interface LoadedImage {
  readonly image: CanvasImageSource
  readonly width: number
  readonly height: number
  close(): void
}

interface Canvas2DLike {
  imageSmoothingQuality: 'low' | 'medium' | 'high'
  drawImage(image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number): void
  getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray }
}

export interface CanvasLike {
  readonly width: number
  readonly height: number
  getContext(contextId: '2d', options?: { willReadFrequently?: boolean }): Canvas2DLike | null
  toBlob(callback: (blob: Blob | null) => void, type?: string, quality?: number): void
}

export interface ImageNormalizeDeps {
  readFile?: (file: Blob) => Promise<ArrayBuffer>
  loadImage?: (file: Blob) => Promise<LoadedImage>
  createCanvas?: (width: number, height: number) => CanvasLike
}

export interface NormalizedImage {
  /** The verified normalized encoding — the exact bytes the upload publishes. */
  blob: Blob
  mediaType: SupportedImageMediaType
  width: number
  height: number
  size: number
  original: PastedImageOriginal
}

export interface PreparePastedImageOptions {
  /** Encoded-byte target; defaults to the shared 4 MiB policy. */
  maxBytes?: number
  /** Injectable browser seams (tests). */
  deps?: ImageNormalizeDeps
  /** Runtime translator for the user-facing failure messages. */
  t: TFunction<'runtime'>
}

async function defaultLoadImage(file: Blob, t: TFunction<'runtime'>): Promise<LoadedImage> {
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    if (img.naturalWidth === 0 || img.naturalHeight === 0) {
      throw new ImageNormalizeError(t('image.decodeFailed'))
    }
    return {
      image: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    }
  } catch (err) {
    URL.revokeObjectURL(url)
    throw err instanceof ImageNormalizeError
      ? err
      : new ImageNormalizeError(t('image.decodeFailed'))
  }
}

function defaultCreateCanvas(width: number, height: number): CanvasLike {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

/** True when any pixel is not fully opaque. A read failure is treated as
 *  potentially transparent so WebP (the alpha-capable codec) is chosen. */
function scanAlpha(ctx: Canvas2DLike, width: number, height: number): boolean {
  try {
    const { data } = ctx.getImageData(0, 0, width, height)
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true
    }
    return false
  } catch {
    return true
  }
}

function canvasToBlob(
  canvas: CanvasLike,
  type: string,
  quality: number,
  t: TFunction<'runtime'>,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new ImageNormalizeError(t('image.encodeFailed')))
      else resolve(blob)
    }, type, quality)
  })
}

/**
 * Normalize one composer image: verify the source, decode with EXIF
 * orientation, downscale under the shared pixel budget, walk the quality
 * ladder, and return the verified output plus the source facts.
 * @param file - source image blob.
 * @param options - encoded-byte target and injectable browser seams.
 * @returns verified normalized bytes and metadata.
 */
export async function preparePastedImage(
  file: Blob,
  options: PreparePastedImageOptions,
): Promise<NormalizedImage> {
  const t = options.t
  const maxBytes = options.maxBytes ?? NORMALIZED_IMAGE_MAX_BYTES
  const deps = options.deps ?? {}
  const readFile = deps.readFile ?? ((value: Blob) => value.arrayBuffer())
  const loadImage = deps.loadImage ?? ((value: Blob) => defaultLoadImage(value, t))
  const createCanvas = deps.createCanvas ?? defaultCreateCanvas

  const bytes = new Uint8Array(await readFile(file))
  const inspected = inspectImageBytes(bytes)
  if (!inspected.ok) {
    throw new ImageNormalizeError(t('image.invalidFile'))
  }
  const source = inspected.image
  if (source.width * source.height > MAX_IMAGE_PIXELS) {
    throw new ImageNormalizeError(t('image.tooManyPixels', { max: MAX_IMAGE_PIXELS }))
  }
  if (Math.max(source.width, source.height) > MAX_IMAGE_DIMENSION) {
    throw new ImageNormalizeError(t('image.dimensionTooLarge', { max: MAX_IMAGE_DIMENSION }))
  }

  const loaded = await loadImage(file)
  try {
    const normalized = normalizedImageDimensions(loaded.width, loaded.height)
    const canvas = createCanvas(normalized.width, normalized.height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (ctx === null) throw new ImageNormalizeError(t('image.noCanvas'))
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(loaded.image, 0, 0, normalized.width, normalized.height)

    const hasAlpha = source.mediaType === 'image/jpeg'
      ? false
      : scanAlpha(ctx, normalized.width, normalized.height)
    const requestedType = hasAlpha ? 'image/webp' : 'image/jpeg'

    let smallest: Blob | undefined
    for (const quality of NORMALIZED_IMAGE_QUALITIES) {
      const blob = await canvasToBlob(canvas, requestedType, quality, t)
      if (smallest === undefined || blob.size < smallest.size) smallest = blob
      if (blob.size <= maxBytes) break
      // The browser ignored the requested codec (for example WebP fell back
      // to PNG); lower qualities cannot shrink that output.
      if (blob.type !== requestedType) break
    }
    if (smallest === undefined) throw new ImageNormalizeError(t('image.encodeFailed'))
    // A browser that fell back to PNG can still exceed the server's per-image
    // cap; surfacing it at paste time beats a 413 on Send.
    if (smallest.size > MAX_IMAGE_BYTES) {
      throw new ImageNormalizeError(
        t('image.normalizedTooLarge', { size: formatBytes(MAX_IMAGE_BYTES) }),
      )
    }

    const outBytes = new Uint8Array(await smallest.arrayBuffer())
    const verified = inspectImageBytes(outBytes)
    if (!verified.ok || !isSupportedImageMediaType(verified.image.mediaType)) {
      throw new ImageNormalizeError(t('image.verifyFailed'))
    }

    return {
      blob: smallest,
      mediaType: verified.image.mediaType,
      width: verified.image.width,
      height: verified.image.height,
      size: smallest.size,
      original: {
        mediaType: source.mediaType,
        width: loaded.width,
        height: loaded.height,
        size: file.size,
      },
    }
  } finally {
    loaded.close()
  }
}