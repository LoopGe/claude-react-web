import type { SDKMessage, SDKUserMessage } from '../shared/sdk-shapes/index.js'
import { fileHandleText } from '../shared/upload-handle.js'
import type { FileBlock } from '../shared/attachments.js'
import type { ResolvedFileAttachment } from '../shared/attachment-types.js'

export type AgentMessage = SDKMessage

// ResolvedFileAttachment lives in shared/attachment-types.ts (neutral,
// host-free); this module re-exports it so consumers can keep importing
// from here.
export type { ResolvedFileAttachment } from '../shared/attachment-types.js'

export interface ResolvedFileBlock {
  type: 'file'
  attachment: ResolvedFileAttachment
}

type SdkContentBlock = Exclude<SDKUserMessage['message']['content'], string>[number]
export type ProviderContentBlock = SdkContentBlock | ResolvedFileBlock | {
  type: 'image'
  source: { type: 'base64'; data: string; media_type: string }
}
/** HTTP validation checks the broad string media_type before the SDK boundary. */
export type ProviderInputContentBlock = ProviderContentBlock | FileBlock

/** Provider-neutral user input. SDK-specific content remains accepted, while
 *  resolved file blocks travel without pretending to be SDK MessageParams. */
export type AgentUserMessage = Omit<SDKUserMessage, 'message'> & {
  message: Omit<SDKUserMessage['message'], 'content'> & {
    content: string | ProviderContentBlock[]
  }
} & {
  /** Host-only annotation (phase 7.4): the skill a `$skill` mention named for
   *  THIS prompt. The native adapter keys it to the prompt's durable id, so the
   *  turn that consumes this exact prompt renders the body after it; the field
   *  is never projected into the provider-neutral message and never becomes
   *  model input on its own (the body lives in the `session/skill` event, and
   *  the annotation itself is persisted only as transcript metadata, like
   *  `receivedAt`). Absent for every other send. */
  skillMention?: string
}

/** Public input/history form: a FileBlock has no registry path until the
 *  manager resolves it into the provider form above. */
export type PublicAgentUserMessage = Omit<AgentUserMessage, 'message'> & {
  message: Omit<AgentUserMessage['message'], 'content'> & {
    content: string | ProviderInputContentBlock[]
  }
}

export type AnyAgentUserMessage = AgentUserMessage | PublicAgentUserMessage

/** Preserve the host's direct-hand-off consumption stamp across a provider's
 *  content-projection clone. Later asynchronous consumption needs no copy:
 *  the manager's ring scan handles it by uuid. */
export function copyConsumedAt(source: AgentUserMessage, target: AgentUserMessage): void {
  const consumedAt = (source as { consumedAt?: unknown }).consumedAt
  if (typeof consumedAt === 'number') {
    ;(target as { consumedAt?: number }).consumedAt = consumedAt
  }
}

/** Project provider-neutral files for a legacy text-only provider boundary.
 *  Clones only when a file needs projection; the public copy is never mutated. */
export function projectFileBlocksForProvider(message: AgentUserMessage): AgentUserMessage {
  const content = message.message.content
  if (!Array.isArray(content) || !content.some((block) => block.type === 'file')) return message
  return {
    ...message,
    message: {
      ...message.message,
      content: content.map((block) => block.type === 'file'
        ? {
            type: 'text' as const,
            text: fileHandleText(block.attachment, block.attachment.path),
          }
        : block),
    },
  }
}
