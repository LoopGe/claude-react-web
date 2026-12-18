// Per-activation session outbound subscriptions for in-process plugins.
//
// `ctx.session.subscribe(sessionId, onEvent)` attaches a plugin handler to a
// live session's `pluginSubscribers` fan-out
// (SessionManager.subscribePluginFrames). Frames are the same pump-filtered
// SDK frames browser subscribers see, plus the ordered-rebase reset envelope;
// the handler runs in-process, so every callback is isolated — a throwing or
// rejecting plugin handler never breaks the session broadcast.

import type { SessionManager } from '../../session-manager.js'
import type { SessionLiveFrame } from '../../session-types.js'
import type {
  PluginSessionEvent,
  PluginSessionMessage,
  PluginSessionSubscribeResult,
} from './types.js'

/** Translate one host live frame into the plugin-facing event shape. Returns
 *  null for host-only control frames (`rebuild-waiting`). */
export function toPluginSessionEvent(
  sessionId: string,
  frame: SessionLiveFrame,
): PluginSessionEvent | null {
  const kind = (frame as { kind?: unknown }).kind
  if (kind === 'transcript-rebased') {
    const env = frame as Extract<SessionLiveFrame, { kind: 'transcript-rebased' }>
    return {
      kind: 'transcript-rebased',
      sessionId,
      reason: env.reason,
      generation: env.generation,
      headSeq: env.headSeq,
      ...(env.lastFullResetGeneration !== undefined
        ? { lastFullResetGeneration: env.lastFullResetGeneration }
        : {}),
      ...(env.rebaseEpoch !== undefined ? { rebaseEpoch: env.rebaseEpoch } : {}),
      ...(env.clearEpoch !== undefined ? { clearEpoch: env.clearEpoch } : {}),
    }
  }
  if (kind === 'rebuild-waiting') return null
  return { kind: 'message', sessionId, message: frame as unknown as PluginSessionMessage }
}

/** Owns one plugin activation's session subscriptions. `dispose()` releases
 *  anything the plugin has not unsubscribed itself (also run on teardown when
 *  an effect cleanup hangs, mirroring the other host registration leases). */
export class PluginSessionSubscriptions {
  private readonly releases = new Set<() => void>()

  constructor(
    private readonly sm: Pick<SessionManager, 'subscribePluginFrames'>,
    private readonly onError: (message: string) => void = () => {},
  ) {}

  private reportError(sessionId: string, err: unknown): void {
    this.onError(
      `session event handler for '${sessionId}' threw: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  private deliver(
    sessionId: string,
    onEvent: (event: PluginSessionEvent) => void,
    event: PluginSessionEvent,
  ): void {
    try {
      const result = onEvent(event) as unknown
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch((err: unknown) => this.reportError(sessionId, err))
      }
    } catch (err) {
      this.reportError(sessionId, err)
    }
  }

  subscribe(
    sessionId: string,
    onEvent: (event: PluginSessionEvent) => void,
  ): PluginSessionSubscribeResult {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('sessionId is required')
    }
    if (typeof onEvent !== 'function') throw new Error('onEvent must be a function')
    let live: { unsubscribe(): void } | null = null
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.releases.delete(release)
      live?.unsubscribe()
    }
    live = this.sm.subscribePluginFrames(
      sessionId,
      (frame) => {
        const event = toPluginSessionEvent(sessionId, frame)
        if (event) this.deliver(sessionId, onEvent, event)
      },
      () => {
        // Session teardown ended the subscription (not an explicit release).
        release()
        this.deliver(sessionId, onEvent, { kind: 'session-ended', sessionId })
      },
    )
    if (!live) {
      released = true
      return { ok: false, error: `session not found or not live: ${sessionId}` }
    }
    this.releases.add(release)
    return { ok: true, unsubscribe: release }
  }

  dispose(): void {
    for (const release of [...this.releases]) {
      try {
        release()
      } catch {
        /* best-effort teardown */
      }
    }
    this.releases.clear()
  }
}
