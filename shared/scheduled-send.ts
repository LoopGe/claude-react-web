import type { FileBlock } from './attachments'
import type { ImageRefBlock } from './image-attachment'
import type { PromptCommentMetadata } from './prompt-comments'

/** `deferred`: the send came due while transcript-mutation admission was
 *  closed (REBUILD_REQUIRED, spec §8.1). It is NOT terminal — the ticker
 *  retries it in original order once admission restores. */
export type ScheduledSendStatus = 'pending' | 'deferred' | 'sent' | 'failed' | 'cancelled'

/** Content shared by the message and schedule routes. The message route
 *  resolves FileBlocks against the upload registry; the schedule route
 *  rejects them until its ticker can do the same. Image ref blocks ride both
 *  routes: the ticker's sendContent resolves and verifies them at fire time
 *  (a missing image fails the schedule), same as an immediate send. */
export type ScheduledSendContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; data: string; media_type: string } }
  | ImageRefBlock
  | FileBlock

/** Structured prompt-comment metadata rides alongside the body (never inside
 *  it): the message text stays the model input, the metadata is the display /
 *  replay record. Both variants carry it so a scheduled send keeps its cards. */
export type ScheduledSendBody =
  | { text: string; metadata?: PromptCommentMetadata }
  | { content: ScheduledSendContentBlock[]; metadata?: PromptCommentMetadata }

export interface ScheduledSend {
  id: string
  sessionId: string
  fireAt: number
  body: ScheduledSendBody
  status: ScheduledSendStatus
  createdAt: number
  error?: string
  sentUuid?: string
}
