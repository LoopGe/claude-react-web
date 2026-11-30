// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { SdkMessage } from '../../types'
import { resolveForkAnchor } from './fork-anchor'

const msg = (type: string, uuid: string, extra: Record<string, unknown> = {}): SdkMessage =>
  ({ type, uuid, ...extra }) as unknown as SdkMessage

describe('resolveForkAnchor', () => {
  const history = [
    msg('user', 'u0'),
    msg('assistant', 'a0'),
    msg('result', 'r0', { subtype: 'success' }),
    msg('user', 'u1'),
    msg('assistant', 'a1'),
    msg('result', 'r1', { subtype: 'success' }),
  ]
  const safe = new Set(['a0', 'a1'])

  it('a success turn forks at its own last assistant', () => {
    expect(resolveForkAnchor(history, history[5]!, 'a1', safe)).toEqual({ anchorUuid: 'a1', isTurnEnd: true })
  })

  it('an interrupted turn with a dangling tool_use forks at the previous safe anchor, never the dangling one', () => {
    const interrupted = [
      ...history,
      msg('user', 'u2'),
      msg('assistant', 'a2'), // dangles a tool_use — NOT in safeAnchors
      msg('result', 'r2', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' }),
    ]
    expect(resolveForkAnchor(interrupted, interrupted[8]!, 'a2', safe)).toEqual({ anchorUuid: 'a1', isTurnEnd: false })
  })

  it('no prior safe anchor → no fork', () => {
    const interrupted = [
      msg('user', 'u0'),
      msg('assistant', 'a0'),
      msg('result', 'r0', { subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' }),
    ]
    expect(resolveForkAnchor(interrupted, interrupted[2]!, 'a0', new Set())).toEqual({ anchorUuid: null, isTurnEnd: false })
  })

  it('a success turn whose assistant anchor is unseen walks back to the newest safe anchor', () => {
    expect(resolveForkAnchor(history, history[5]!, null, safe)).toEqual({ anchorUuid: 'a1', isTurnEnd: false })
  })

  it('a result absent from the window scans the whole loaded list', () => {
    const foreign = msg('result', 'rX', { subtype: 'error_during_execution', is_error: true })
    expect(resolveForkAnchor(history, foreign, null, safe)).toEqual({ anchorUuid: 'a1', isTurnEnd: false })
  })
})