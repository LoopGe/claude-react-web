import { HttpError } from '../../errors.js'
import { AttachmentStoreError } from '../../../shared/attachment-store-error.js'
import type { NativeFileAttachment, ResolvedFileAttachment } from '../../../shared/attachment-types.js'
import type { NativeAttachmentPort } from './ports.js'
import type { NativeSessionEvent } from './vocabulary/session-event.js'
import { neutralFileOccurrences, neutralImageOccurrences } from './session-log/neutral-read.js'
import { offloadedIndexesByMessage } from './media-offload.js'

export const PDF_MAX_BYTES = 20 * 1024 * 1024
export const PDF_MAX_BASE64_CHARS = 28_000_000

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii')

export interface PdfDocumentBlock {
  type: 'document'
  source: {
    type: 'base64'
    media_type: 'application/pdf'
    data: string
  }
  title: string
  context: string
}

export function pdfBase64Length(size: number): number {
  return 4 * Math.ceil(size / 3)
}

type ReservationState = 'pending' | 'confirmed' | 'released'

/** One synchronous budget hold. The ledger owns all state transitions; callers
 * choose confirm at persistence or release on failure/interrupt. */
export class PdfBudgetReservation {
  /** @internal */ _state: ReservationState = 'pending'

  constructor(
    readonly historyKey: string,
    readonly size: number,
    readonly digest: string,
    readonly base64Chars: number,
  ) {}
}

export type PdfBudgetAttempt =
  | { ok: true; reservation: PdfBudgetReservation }
  | { ok: false; reason: 'duplicate' }

interface PdfPartition {
  /** Diagnostic total of active (non-offloaded) media base64 characters in
   *  this history partition. Ingest never refuses on this counter: the request
   *  path offloads oldest media with a `session/media-offload` event instead. */
  usedBase64Chars: number
  documentDigests: Set<string>
  imageDigests: Set<string>
}

function isNativeFileBlock(value: unknown): value is { type: 'file'; attachment: NativeFileAttachment } {
  return typeof value === 'object' && value !== null
    && (value as { type?: unknown }).type === 'file'
    && typeof (value as { attachment?: unknown }).attachment === 'object'
    && (value as { attachment?: unknown }).attachment !== null
}

/** Per-model-history ACTIVE media digest index. Ingest never refuses on the
 *  request-media ceiling: a new digest is always accepted and recorded, and
 *  only a digest already active in the partition reports `duplicate`. Pending
 *  holds count exactly like confirmed occurrences. */
export class PdfBudgetLedger {
  private readonly partitions = new Map<string, PdfPartition>()

  private partitionOf(historyKey: string): PdfPartition {
    const existing = this.partitions.get(historyKey)
    if (existing) return existing
    const created: PdfPartition = {
      usedBase64Chars: 0,
      documentDigests: new Set<string>(),
      imageDigests: new Set<string>(),
    }
    this.partitions.set(historyKey, created)
    return created
  }

  reservePdfBudget(historyKey: string, size: number, digest: string): PdfBudgetAttempt {
    const partition = this.partitionOf(historyKey)
    if (partition.documentDigests.has(digest)) return { ok: false, reason: 'duplicate' }
    const base64Chars = pdfBase64Length(size)
    partition.usedBase64Chars += base64Chars
    partition.documentDigests.add(digest)
    return { ok: true, reservation: new PdfBudgetReservation(historyKey, size, digest, base64Chars) }
  }

  /** Inline-image allocation over the same per-history partition: PDF document
   *  and image digests are indexed together so diagnostics can price one
   *  request's media. */
  reserveImageBudget(historyKey: string, size: number, digest: string): PdfBudgetAttempt {
    const partition = this.partitionOf(historyKey)
    if (partition.imageDigests.has(digest)) return { ok: false, reason: 'duplicate' }
    const base64Chars = pdfBase64Length(size)
    partition.usedBase64Chars += base64Chars
    partition.imageDigests.add(digest)
    return { ok: true, reservation: new PdfBudgetReservation(historyKey, size, digest, base64Chars) }
  }

  confirm(reservation: PdfBudgetReservation): void {
    if (reservation._state === 'confirmed') return
    if (reservation._state !== 'pending' || !this.partitions.has(reservation.historyKey)) {
      throw new Error('PDF budget reservation is no longer active')
    }
    reservation._state = 'confirmed'
  }

  release(reservation: PdfBudgetReservation): void {
    if (reservation._state !== 'pending') return
    const partition = this.partitions.get(reservation.historyKey)
    if (!partition) throw new Error('budget reservation partition is no longer active')
    partition.usedBase64Chars -= reservation.base64Chars
    partition.documentDigests.delete(reservation.digest)
    partition.imageDigests.delete(reservation.digest)
    reservation._state = 'released'
  }

  /** Rebuild from the same compact floor as model replay. Hidden authorization
   * catalogs do not count; sidechains use their spawning agent tool-use id.
   * Occurrences listed in a `session/media-offload` event are offloaded — they
   * hold no active digest and no usage, so re-reading the same bytes is a fresh
   * occurrence, not a duplicate. Reads the canonical NEUTRAL events (callers
   * pass `neutralEventsOf(log)`); the flat tool/result scan covers the legacy
   * tool_result inner blocks. */
  rebuildFromEvents(events: readonly NativeSessionEvent[]): void {
    this.partitions.clear()
    let floor = 0
    for (let index = events.length - 1; index >= 0; index--) {
      if (events[index].type === 'session/compact') {
        floor = index + 1
        break
      }
    }
    const scoped = events.slice(floor)
    const offloaded = offloadedIndexesByMessage(scoped)
    const isOffloaded = (messageUuid: string, contentIndex: number): boolean =>
      offloaded.get(messageUuid)?.has(contentIndex) === true
    for (const occurrence of neutralFileOccurrences(scoped)) {
      // Catalog entries (messageUuid '') authorize reads but never entered
      // model history, so they hold no budget.
      if (occurrence.messageUuid === '') continue
      if (isOffloaded(occurrence.messageUuid, occurrence.contentIndex)) continue
      this.recordAttachment(occurrence.parentToolUseId ?? 'main', occurrence.attachment)
    }
    for (const occurrence of neutralImageOccurrences(scoped)) {
      if (occurrence.messageUuid === '') continue
      if (isOffloaded(occurrence.messageUuid, occurrence.contentIndex)) continue
      this.recordImage(occurrence.parentToolUseId ?? 'main', occurrence.attachment)
    }
  }

  private recordAttachment(historyKey: string, attachment: NativeFileAttachment): void {
    if (attachment.modelForm !== 'pdf-document') return
    const partition = this.partitionOf(historyKey)
    if (partition.documentDigests.has(attachment.digest)) return
    partition.usedBase64Chars += pdfBase64Length(attachment.size)
    partition.documentDigests.add(attachment.digest)
  }

  /** Rebuild-side accounting for a persisted inline image occurrence. */
  private recordImage(historyKey: string, image: { bytes: number; id: string }): void {
    const partition = this.partitionOf(historyKey)
    const digest = image.id.startsWith('sha256:') ? image.id.slice('sha256:'.length) : image.id
    if (partition.imageDigests.has(digest)) return
    partition.usedBase64Chars += pdfBase64Length(image.bytes)
    partition.imageDigests.add(digest)
  }
}

export interface AssignedPdfModelForms {
  content: unknown[]
  reservations: PdfBudgetReservation[]
}

/** Assign once, before a new raw user occurrence is persisted. Existing
 * modelForm values are history and are never re-selected. Every eligible PDF
 * (document reading enabled, observed PDF media type, within the 20 MiB
 * document limit) becomes `pdf-document` regardless of the history media
 * total; the ledger only records the new active digest (a digest already
 * active in the partition yields no reservation). */
export function assignPdfModelForms(
  content: readonly unknown[],
  ledger: PdfBudgetLedger,
  nativePdfDocuments: boolean,
): AssignedPdfModelForms {
  const reservations: PdfBudgetReservation[] = []
  const projected = content.map((value) => {
    if (!isNativeFileBlock(value)) return value
    const attachment = value.attachment
    if (attachment.modelForm === 'handle' || attachment.modelForm === 'pdf-document') return value
    const eligible = nativePdfDocuments
      && attachment.mediaType === 'application/pdf'
      && attachment.size <= PDF_MAX_BYTES
    if (!eligible) return { ...value, attachment: { ...attachment, modelForm: 'handle' } }
    const attempt = ledger.reservePdfBudget('main', attachment.size, attachment.digest)
    // A digest already active in the partition is deduped to a handle so the
    // same bytes are not sent twice in one history (not a budget fallback).
    if (!attempt.ok) return { ...value, attachment: { ...attachment, modelForm: 'handle' } }
    reservations.push(attempt.reservation)
    return { ...value, attachment: { ...attachment, modelForm: 'pdf-document' } }
  })
  return { content: projected, reservations }
}

interface PreparedSlot {
  readonly toolUseId: string
  readonly attachment: ResolvedFileAttachment
  readonly budget: PdfBudgetReservation
  readonly base64Chars: number
  document?: PdfDocumentBlock
  persisted: boolean
}

/** Opaque handle for one in-flight AttachmentRead preparation. */
export class PreparedPdfReservation {
  constructor(/** @internal */ readonly _slot: PreparedSlot) {}
}

/** Session-wide backpressure for verified bytes held between AttachmentRead and
 * the immediately following projection. It caps the bytes in flight and owns
 * the reservation release lifecycle for unpersisted slots (confirm, release,
 * retained-drop, clearHistory). */
export class PreparedPdfStore {
  private readonly slots = new Map<string, PreparedSlot>()
  private rawBytes = 0
  private base64Chars = 0

  constructor(private readonly ledger: PdfBudgetLedger) {}

  reserve(
    toolUseId: string,
    attachment: ResolvedFileAttachment,
    budget: PdfBudgetReservation,
  ): PreparedPdfReservation {
    if (!toolUseId) throw new Error('PreparedPdf requires a tool_use id')
    if (this.slots.has(toolUseId)) throw new Error(`PreparedPdf already exists for tool_use: ${toolUseId}`)
    const encodedChars = pdfBase64Length(attachment.size)
    if (this.rawBytes + attachment.size > PDF_MAX_BYTES
      || this.base64Chars + encodedChars > PDF_MAX_BASE64_CHARS) {
      throw new Error('PreparedPdf session budget exceeded: 20 MiB raw bytes or 28,000,000 base64 characters')
    }
    const slot: PreparedSlot = {
      toolUseId,
      attachment: { ...attachment },
      budget,
      base64Chars: encodedChars,
      persisted: false,
    }
    this.slots.set(toolUseId, slot)
    this.rawBytes += attachment.size
    this.base64Chars += encodedChars
    return new PreparedPdfReservation(slot)
  }

  complete(reservation: PreparedPdfReservation, document: PdfDocumentBlock): void {
    const slot = reservation._slot
    if (this.slots.get(slot.toolUseId) !== slot) throw new Error('PreparedPdf reservation is no longer active')
    if (slot.document) throw new Error(`PreparedPdf is already complete for tool_use: ${slot.toolUseId}`)
    if (document.source.data.length !== slot.base64Chars) {
      throw new Error(`PreparedPdf base64 length mismatch for tool_use: ${slot.toolUseId}`)
    }
    slot.document = document
  }

  confirmPersisted(toolUseId: string): void {
    const slot = this.slots.get(toolUseId)
    if (!slot || slot.persisted) return
    this.ledger.confirm(slot.budget)
    slot.persisted = true
  }

  consume(toolUseId: string, attachment: ResolvedFileAttachment): PdfDocumentBlock | undefined {
    const slot = this.slots.get(toolUseId)
    if (!slot) return undefined
    if (!slot.persisted || !slot.document) throw new Error(`PreparedPdf is not ready for tool_use: ${toolUseId}`)
    if (slot.attachment.id !== attachment.id || slot.attachment.digest !== attachment.digest) {
      throw new Error(`PreparedPdf attachment mismatch for tool_use: ${toolUseId}`)
    }
    const document = slot.document
    this.remove(slot)
    return document
  }

  release(toolUseId: string): void {
    const slot = this.slots.get(toolUseId)
    if (!slot) return
    if (!slot.persisted) this.ledger.release(slot.budget)
    this.remove(slot)
  }

  clearHistory(historyKey: string): void {
    for (const slot of [...this.slots.values()]) {
      if (slot.budget.historyKey === historyKey) this.release(slot.toolUseId)
    }
  }

  private remove(slot: PreparedSlot): void {
    this.slots.delete(slot.toolUseId)
    this.rawBytes -= slot.attachment.size
    this.base64Chars -= slot.base64Chars
  }
}

export class PdfReadError extends Error {
  constructor(readonly reason: 'size' | 'magic', message: string) {
    super(message)
    this.name = 'PdfReadError'
  }
}

/** Build the API document block for already-verified bytes. `context` is the
 *  provenance line the model sees: the upload id for registry occurrences,
 *  the file name for working-directory ones. */
export function pdfDocumentBlockOf(
  attachment: ResolvedFileAttachment,
  bytes: Buffer,
  context = `Upload id: ${attachment.id}`,
): PdfDocumentBlock {
  return {
    type: 'document',
    source: {
      type: 'base64',
      media_type: 'application/pdf',
      data: bytes.toString('base64'),
    },
    title: attachment.name,
    context,
  }
}

/** Read an already authorized registry path once. Bytes are bounded before
 * buffering, and neither magic success nor base64 is exposed before EOF digest
 * verification has succeeded. */
export async function readAuthorizedPdfDocument(
  attachment: ResolvedFileAttachment,
  attachmentPort: NativeAttachmentPort,
  signal: AbortSignal,
): Promise<PdfDocumentBlock> {
  if (attachment.size > PDF_MAX_BYTES) {
    throw new PdfReadError('size', 'PDF exceeds the 20 MiB document limit')
  }
  const chunks: Buffer[] = []
  let retained = 0
  for await (const chunk of attachmentPort.readVerified({
    path: attachment.path,
    digest: attachment.digest,
    size: attachment.size,
    signal,
  })) {
    if (retained + chunk.byteLength > PDF_MAX_BYTES) {
      throw new PdfReadError('size', 'PDF exceeds the 20 MiB document limit')
    }
    chunks.push(chunk as Buffer)
    retained += chunk.byteLength
  }
  const bytes = Buffer.concat(chunks, retained)
  if (bytes.length < PDF_MAGIC.length || !bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    throw new PdfReadError('magic', 'attachment bytes do not have PDF magic')
  }
  return pdfDocumentBlockOf(attachment, bytes)
}

export async function loadPdfDocument(
  attachment: ResolvedFileAttachment,
  attachmentPort: NativeAttachmentPort,
  signal: AbortSignal,
): Promise<PdfDocumentBlock> {
  const resolved = await attachmentPort.resolveAuthorized(attachment)
  return readAuthorizedPdfDocument(resolved, attachmentPort, signal)
}

/** Model-safe failure text. Raw filesystem errors stay with the caller's
 * scoped logger; neither absolute paths nor base64 enter model history. */
export function safePdfReadReason(err: unknown): string {
  if (err instanceof PdfReadError) {
    return err.reason === 'size' ? 'PDF exceeds the 20 MiB document limit' : 'attachment bytes do not have PDF magic'
  }
  if (err instanceof AttachmentStoreError) {
    if (err.code === 'corrupt') return 'attachment failed integrity verification'
    if (err.code === 'missing') return 'uploaded file is missing'
    if (err.code === 'too-large') return 'PDF exceeds the 20 MiB document limit'
  }
  if (err instanceof HttpError) return err.message
  return 'the uploaded PDF could not be read'
}
