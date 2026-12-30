import type { ScheduledSendBody, ScheduledSendContentBlock } from '../shared/scheduled-send.js'
import { isSupportedImageMediaType } from '../shared/image-media.js'
import { inspectImageBytes } from '../shared/image-inspect.js'
import { isFileBlock } from '../shared/attachments.js'
import { isImageRefBlock } from '../shared/image-attachment.js'
import { normalizePromptCommentMetadata } from '../shared/prompt-comments.js'
import {
  MAX_FILES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGES_PER_MESSAGE,
  MAX_MESSAGE_BASE64,
} from '../shared/upload-limits.js'

export { MAX_FILES_PER_MESSAGE, MAX_MESSAGE_BASE64 }

export type SendBodyValidation =
  | { ok: true; body: ScheduledSendBody; clientOperationId?: string }
  | { ok: false; status: 400 | 413; error: string }

/** Upper bound on a clientOperationId (the browser's optimistic uuid, ~36
 *  chars). Bounded so a malicious client cannot bloat the idempotency sidecar. */
const MAX_CLIENT_OPERATION_ID = 128

/** Validate a user-turn body shared by `POST /sessions/:id/messages` and
 *  `POST /sessions/:id/schedules`. The two routes must stay byte-identical
 *  in accepted shapes and error strings. `clientOperationId` (spec §8.3) is
 *  optional send idempotency keying; schedules ignore it. */
export function validateSendBody(raw: {
  text?: unknown
  content?: unknown
  clientOperationId?: unknown
  metadata?: unknown
}): SendBodyValidation {
  const clientOperationId =
    typeof raw.clientOperationId === 'string'
    && raw.clientOperationId.length > 0
    && raw.clientOperationId.length <= MAX_CLIENT_OPERATION_ID
      ? raw.clientOperationId
      : undefined
  // Structured prompt-comment metadata (untrusted): normalized + bounded here;
  // absent when nothing usable remains, so ordinary sends keep the old shape.
  const metadata = normalizePromptCommentMetadata(raw.metadata)
  if (Array.isArray(raw.content) && raw.content.length > 0) {
    let totalBase64 = 0
    let fileCount = 0
    let imageCount = 0
    const images: Array<{ data: string; mediaType: string }> = []
    for (const block of raw.content) {
      const b = block as Record<string, unknown>
      if (b.type === 'image') {
        if ('attachment' in b) {
          // Durable ref shape (Task 4): the bytes live in the object store and
          // are verified at dispatch (resolveImageBlocks), so admission only
          // checks structure + the shared count/byte policy. No base64 rides
          // the body, so refs add nothing to totalBase64.
          if (!isImageRefBlock(block)) {
            return { ok: false, status: 400, error: 'invalid image reference block' }
          }
          imageCount += 1
          if (imageCount > MAX_IMAGES_PER_MESSAGE) {
            return { ok: false, status: 400, error: `at most ${MAX_IMAGES_PER_MESSAGE} images per message` }
          }
          if (block.attachment.bytes > MAX_IMAGE_BYTES) {
            return { ok: false, status: 413, error: `image #${imageCount} exceeds ${MAX_IMAGE_BYTES} bytes` }
          }
          continue
        }
        const source = b.source as Record<string, unknown> | undefined
        if (!source || source.type !== 'base64' || typeof source.data !== 'string' || typeof source.media_type !== 'string') {
          return { ok: false, status: 400, error: 'invalid image block: missing base64 source' }
        }
        if (!isSupportedImageMediaType(source.media_type as string)) {
          return { ok: false, status: 400, error: `unsupported image type: ${source.media_type}` }
        }
        imageCount += 1
        if (imageCount > MAX_IMAGES_PER_MESSAGE) {
          return { ok: false, status: 400, error: `at most ${MAX_IMAGES_PER_MESSAGE} images per message` }
        }
        images.push({ data: source.data as string, mediaType: source.media_type as string })
        totalBase64 += (source.data as string).length
      } else if (b.type === 'file') {
        if (!isFileBlock(block)) {
          return { ok: false, status: 400, error: 'invalid file block' }
        }
        fileCount += 1
        if (fileCount > MAX_FILES_PER_MESSAGE) {
          return { ok: false, status: 400, error: `at most ${MAX_FILES_PER_MESSAGE} file attachments per message` }
        }
      } else if (b.type !== 'text') {
        return { ok: false, status: 400, error: `unsupported content block type: ${b.type}` }
      }
    }
    if (totalBase64 > MAX_MESSAGE_BASE64) {
      return { ok: false, status: 413, error: 'total image payload too large' }
    }
    for (const [index, image] of images.entries()) {
      if (Buffer.byteLength(image.data, 'base64') > MAX_IMAGE_BYTES) {
        return { ok: false, status: 413, error: `image #${index + 1} exceeds ${MAX_IMAGE_BYTES} bytes` }
      }
      const inspected = inspectImageBytes(Buffer.from(image.data, 'base64'))
      if (!inspected.ok) {
        return { ok: false, status: 400, error: `image #${index + 1} is not a valid PNG, JPEG, GIF, or WebP image` }
      }
      if (inspected.image.mediaType !== image.mediaType) {
        return { ok: false, status: 400, error: `image #${index + 1} bytes do not match declared type ${image.mediaType}` }
      }
      if (inspected.image.width * inspected.image.height > MAX_IMAGE_PIXELS) {
        return { ok: false, status: 400, error: `image #${index + 1} exceeds ${MAX_IMAGE_PIXELS} pixels` }
      }
      if (Math.max(inspected.image.width, inspected.image.height) > MAX_IMAGE_DIMENSION) {
        return { ok: false, status: 400, error: `image #${index + 1} exceeds ${MAX_IMAGE_DIMENSION} pixels per side` }
      }
    }
    return {
      ok: true,
      body: {
        content: raw.content as ScheduledSendContentBlock[],
        ...(metadata !== undefined ? { metadata } : {}),
      },
      clientOperationId,
    }
  }
  const text = typeof raw.text === 'string' ? raw.text : ''
  if (!text.trim()) return { ok: false, status: 400, error: 'text is required' }
  return {
    ok: true,
    body: { text, ...(metadata !== undefined ? { metadata } : {}) },
    clientOperationId,
  }
}
