import { describe, expect, it } from 'vitest'
import { projectSdkInputToNative } from './providers/native-host-frame-adapter.js'
import { eventRequiresV3, projectNeutralEventToLegacy } from './providers/native/session-log/format.js'
import { normalize } from './history-reader.js'
import type { NativeSessionEvent } from './providers/native/vocabulary/session-event.js'
import type { MessageId } from './providers/native/vocabulary/brand.js'

const origin = { kind: 'automation' as const, automationId: 'aut_1', name: 'Daily check', run: 3 }

describe('automation turn origin propagation', () => {
  it('maps the host origin to the neutral v3 source and back to the wire origin', () => {
    const hostMsg = {
      type: 'user',
      uuid: 'u-auto',
      session_id: 's1',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'Run the checks' },
      origin,
    } as never
    const neutral = projectSdkInputToNative(hostMsg)
    expect(neutral.source).toEqual(origin)

    const event = {
      type: 'user/message',
      seq: 1,
      time: 0,
      parentToolUseId: null,
      data: {
        role: 'user',
        id: 'u-auto' as unknown as MessageId,
        content: [{ type: 'text', text: 'Run the checks' }],
        source: origin,
      },
    } as unknown as NativeSessionEvent
    expect(eventRequiresV3(event)).toBe(true)
    const legacy = projectNeutralEventToLegacy(event, 's1')
    expect(legacy).toMatchObject({ type: 'user', uuid: 'u-auto', origin })
    // And the disk normalization path keeps the complete origin for replay.
    const normalized = normalize(legacy as never, 's1', true) as { origin?: unknown }
    expect(normalized.origin).toEqual(origin)
  })

  it('drops an incomplete automation origin on disk normalization', () => {
    const normalized = normalize(
      { type: 'user', uuid: 'u', message: { role: 'user', content: 'x' }, origin: { kind: 'automation', name: 'x' } } as never,
      's1',
      true,
    ) as { origin?: unknown }
    expect(normalized.origin).toBeUndefined()
  })
})
