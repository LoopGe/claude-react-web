// WebSocket hub — single long-lived connection shared across the app.
//
// Replaces the previous SSE-per-panel architecture. One connection per
// browser tab (regardless of how many Chat panels are open); consumers
// subscribe/unsubscribe per sessionId and receive an envelope stream
// filtered to what they care about.
//
// Design:
// - Exactly ONE <WsHubProvider> at the App root. It owns the WebSocket
//   instance and handles auto-reconnect with backoff.
// - Consumers (useSessionSynchronizer, usePermissionChannel, App-level
//   global listener) read from the hub via `useWsHubContext` and attach their
//   own handlers. Handlers are stored in a ref so adding/removing a
//   listener never churns the connection.
// - The hub keeps a local record of "which sessions are we subscribed
//   to" so that on reconnect we can replay the subscribe frames
//   automatically — consumers don't re-subscribe by themselves.
// - On the first frame from the server that ISN'T a sessions-snapshot
//   we consider the connection "fully up". That's when onReconnect
//   fires on post-initial opens, so banners can clear themselves.

import { createContext, createElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { WS_CAPABILITY_STREAM_EVENTS, type WsClientFrame, type WsServerFrame } from '../ws-types'
import { getTransport, type TransportConnection, type TransportFrameHandlers } from '../transport'
import { wsLog } from './ws-debug'

/** Ping cadence (ms) while the connection is open — below reverse proxies'
 *  typical 30-60s idle-WS timeout. */
const PING_INTERVAL_MS = 25_000

/** Per-subscribe options (see WsHubApi.subscribe). */
export interface SubscribeOpts {
  /** Force the subscribe frame to be sent even when the server has already
   *  confirmed a live channel here. Use when a new listener attaches — a
   *  panel mounting — because a confirmed-live channel alone does not mean
   *  THIS listener got the `attached` handshake / pending-request
   *  re-broadcast that a fresh subscribe answers with. */
  force?: boolean
}

/** Handler for any server frame. Receives the full envelope so
 *  consumers can narrow by `kind`. Returning false is ignored — this
 *  is a pure notification channel. */
export type WsHubListener = (frame: WsServerFrame) => void

/** Handler for a binary server message (App Plugin panel-media envelope).
 *  The payload is the raw ArrayBuffer from the transport; consumers decode it
 *  with `decodePluginPanelMediaFrame`. */
export type WsBinaryListener = (data: ArrayBuffer) => void

/** Lifecycle state exposed to the app, used to drive the reconnecting
 *  banner. Kept coarse (online / reconnecting) rather than mirroring
 *  every WS readyState transition — the UI doesn't need that detail. */
export type WsHubStatus = 'connecting' | 'online' | 'reconnecting'

interface WsHubApi {
  /** Register a global listener. Receives ALL frames (including
   *  session-scope ones). Returns an unregister fn. */
  addListener: (fn: WsHubListener) => () => void
  /** Register a session-scope listener. Only receives frames whose
   *  `sessionId` field matches. This is O(1) dispatch per frame
   *  (indexed by sessionId) instead of O(N) global fan-out — use it
   *  in the SessionSynchronizer for per-panel message handling. Returns an
   *  unregister fn. */
  addSessionListener: (sessionId: string, fn: WsHubListener) => () => void
  /** Register a binary-message listener (App Plugin panel-media envelopes).
   *  Receives every binary message on the connection; consumers filter by the
   *  decoded envelope's pluginId/panelId/sessionId. Returns an unregister fn. */
  addBinaryListener: (fn: WsBinaryListener) => () => void
  /** Hold a session's channel. Safe to call repeatedly: the hub ref-counts
   *  holders internally and releases the channel when the last one lets go.
   *  A subscribe frame is sent unless the server has already CONFIRMED a
   *  channel here (`subscribe-result`), so a refused subscribe cannot strand
   *  a later consumer on a dead channel.
   *
   *  `opts.force` sends the subscribe frame regardless: use it when a new
   *  listener attaches (a panel mounting), because a confirmed-live channel
   *  alone does not mean THIS listener received the `attached` handshake and
   *  the pending-request re-broadcast the server answers a subscribe with. */
  subscribe: (sessionId: string, opts?: SubscribeOpts) => () => void
  /** Hold one subagent's disk-transcript channel (TasksPanel dialog).
   *  Ref-counted like `subscribe`; the hub resends the subscribe frame on
   *  every (re)open for keys still held. The server answers with a full
   *  snapshot frame then increments — no `live` bookkeeping needed: a
   *  duplicate subscribe only re-pushes an idempotent snapshot. */
  subscribeSubagentTranscript: (sessionId: string, agentId: string) => () => void
  /** Hold the session's terminal channel (terminal overlay). Ref-counted
   *  like `subscribeSubagentTranscript` and resent on every (re)open. No
   *  `subscribe-result` bookkeeping: the server seeds a `terminal-snapshot`
   *  FIRST, and that seed IS the subscription ack — a duplicate subscribe
   *  only re-pushes an idempotent snapshot. */
  subscribeTerminal: (sessionId: string) => () => void
  /** Hold one background shell/monitor run's live output channel
   *  (TasksPanel tail). Ref-counted per `${sessionId}::${taskId}` and
   *  resent on every (re)open; the first holder sends one frame and the
   *  server answers with a `reset` snapshot. */
  subscribeTaskOutput: (sessionId: string, taskId: string) => () => void
  /** Hold one team's snapshot channel (`team-subscribe` / `team-snapshot`).
   *  Ref-counted per rootId and resent on every (re)open; the server seeds the
   *  current complete snapshot and pushes a fresh one on every mutation. */
  subscribeTeam: (rootId: string) => () => void
  /** Hold one declared panel's binary media channel for a session
   *  (`app-plugin-media-subscribe` / `app-plugin-media-unsubscribe`).
   *  Ref-counted per `pluginId\0panelId\0sessionId`: the first holder sends
   *  subscribe, the last release sends unsubscribe, and every held key is
   *  re-sent on (re)connect. Binary frames arrive through `addBinaryListener`. */
  subscribePanelMedia: (pluginId: string, panelId: string, sessionId: string) => () => void
  /** Send one client frame on the current connection. Silent no-op while
   *  the socket isn't open (same contract as the internal subscribe sends;
   *  held channels are re-subscribed on reopen). For consumer hooks that
   *  own a control surface — the terminal's create/input/resize/resync/close
   *  frames — while the hub remains the sole connection owner. */
  send: (frame: WsClientFrame) => void
}

const WsHubContext = createContext<WsHubApi | null>(null)

// Status lives in its own context so that status changes (connecting →
// online → reconnecting) don't change the hub object's identity.
// Components that read hub status use useWsHubStatus() instead of
// hub.status, keeping the hub referentially stable across flips.
const WsStatusContext = createContext<WsHubStatus>('connecting')

/** Per-session channel bookkeeping for ONE connection, keyed by sessionId.
 *  Deliberately ONE entry per session rather than parallel maps: the pieces
 *  describe the same channel, and the last release drops the whole entry so
 *  they cannot drift out of step.
 *
 *  `live` is the piece that has to come from the server: a ref-count is a
 *  count of interested consumers, NOT proof of a channel. Treating the count
 *  as proof is what produced the reported bug — a subscribe refused while the
 *  session was unservable still incremented it, so the panel's
 *  `useSessionSynchronizer` (which mounts only once the resume lands) had its
 *  subscribe suppressed as a duplicate and the server was never asked for a
 *  replay. `subscribe-result` now states the truth.
 *
 *  Deliberately NOT tracked: an in-flight ("sent, not yet answered") flag to
 *  suppress the extra frame a second consumer emits while the first is
 *  unanswered. It saves one duplicate per mount, and its stale direction —
 *  believing a frame is still in flight when its answer never came (a socket
 *  that flipped to CLOSING between the readyState check and the send, or a
 *  backend that predates this frame) — skips a frame a listener needs, which
 *  is the blank transcript again. A duplicate is cheap by comparison: the
 *  server answers it and re-serves the replay. */
interface ChannelState {
  /** Components holding this channel. */
  count: number
  /** Server-confirmed: a channel for this session is live on this connection. */
  live: boolean
}

function newChannelState(): ChannelState {
  return { count: 0, live: false }
}

interface ProviderProps {
  children: ReactNode
  /** Override the URL for tests. Default derives from window.location. */
  url?: string
}

export function WsHubProvider({ children, url }: ProviderProps) {
  // Listeners are stored in a ref so add/remove doesn't re-create the
  // connection. React state only holds the coarse `status` for banner
  // rendering.
  const listenersRef = useRef<Set<WsHubListener>>(new Set())
  const sessionListenersRef = useRef<Map<string, Set<WsHubListener>>>(new Map())
  const binaryListenersRef = useRef<Set<WsBinaryListener>>(new Set())
  /** Channel bookkeeping per session — holders, server-confirmed liveness, and
   *  the replay cursor. See ChannelState. */
  const channelsRef = useRef<Map<string, ChannelState>>(new Map())
  /** Ref-counted subagent-transcript channels, parallel to `channelsRef`.
   *  key = `${sessionId}::${agentId}`. Deliberately NO `live` bookkeeping:
   *  a duplicate subscribe's only cost is an idempotent snapshot re-push. */
  const subagentChannelsRef = useRef(new Map<string, number>())
  /** Ref-counted terminal channels, parallel to `subagentChannelsRef` —
   *  key = sessionId. Same snapshot-seed-is-the-ack semantics: no `live`
   *  bookkeeping, a duplicate subscribe only re-pushes the snapshot. */
  const terminalChannelsRef = useRef(new Map<string, number>())
  /** Ref-counted task-output channels, key = `${sessionId}::${taskId}`.
   *  Same snapshot-seed-is-the-ack semantics as the terminal channel. */
  const taskOutputChannelsRef = useRef(new Map<string, number>())
  /** Ref-counted team snapshot channels, key = team rootId. */
  const teamChannelsRef = useRef(new Map<string, number>())
  /** Ref-counted panel-media channels, key = `pluginId\0panelId\0sessionId`.
   *  Stores the parts so reconnect can re-send without re-parsing the key. */
  const panelMediaChannelsRef = useRef(new Map<string, {
    pluginId: string
    panelId: string
    sessionId: string
    count: number
  }>())
  const connRef = useRef<TransportConnection | null>(null)
  /** Monotonic id for the current connection: a later connect() bumps it, so
   *  a stale connection's late open/close events are ignored (the equivalent
   *  of the old `wsRef.current !== ws` guard). */
  const connSeqRef = useRef(0)
  const reconnectTimerRef = useRef<number | null>(null)
  const pingTimerRef = useRef<number | null>(null)
  const attemptsRef = useRef<number>(0)
  const unmountedRef = useRef(false)
  /** The outstanding heartbeat: the ping sent on the current tick, awaiting
   *  its pong. Cleared by ANY incoming pong (any pong proves the pipe passes
   *  server→client; the ping itself proves client→server) and by open/close.
   *  A ping still pending at the NEXT tick is the zombie verdict: the socket
   *  accepts writes (no send error) but nothing flows in either direction —
   *  TCP established, no close event, frames never arrive. Observed live:
   *  the app frozen with the hub 'online' while a freshly opened second
   *  connection to the same URL worked instantly. */
  const pendingPingRef = useRef<{ nonce: number; sentAt: number } | null>(null)
  // Ref to break the circular dependency between connect ↔ scheduleReconnect.
  // connect is declared first; scheduleReconnect calls connectRef.current().
  const connectRef = useRef<() => void>(() => {})
  const [status, setStatus] = useState<WsHubStatus>('connecting')

  /** Send a frame on a specific connection, if it is open. The transport
   *  drops silently otherwise — callers re-issue subscribes on (re)open, so a
   *  dropped frame during reconnect isn't fatal.
   *
   *  Takes the connection explicitly because a transport may fire `onOpen`
   *  SYNCHRONOUSLY from connect() (a WS to an already-up socket, or an IPC
   *  channel), i.e. before `connRef.current` has been assigned. Anything
   *  driven from onOpen must send through its captured handle, not the ref. */
  const sendOn = useCallback((conn: TransportConnection, frame: WsClientFrame) => {
    conn.send(frame)
  }, [])

  /** Send a frame on the current connection. For callers outside the
   *  connect() lifecycle (subscribe/unsubscribe), where connRef is settled. */
  const safeSend = useCallback((frame: WsClientFrame) => {
    connRef.current?.send(frame)
  }, [])

  // Reconnect scheduler — declared before `connect` so it can be
  // referenced without a forward-declaration lint error. The actual
  // connect fn is called through connectRef to break the cycle.
  const scheduleReconnect = useCallback(() => {
    if (unmountedRef.current) return
    setStatus('reconnecting')
    // Exponential backoff, capped. Jitter prevents the "thundering
    // herd" when the server comes back and 200 tabs all connect at
    // the same millisecond.
    const attempt = attemptsRef.current
    attemptsRef.current = attempt + 1
    const base = Math.min(500 * 2 ** attempt, 15_000)
    const jitter = Math.random() * 400
    const delay = base + jitter
    wsLog('reconnect-scheduled', { attempt, delayMs: Math.round(delay) })
    if (reconnectTimerRef.current != null) window.clearTimeout(reconnectTimerRef.current)
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null
      connectRef.current()
    }, delay)
  }, [])

  // Actual connect logic — separated from the main effect so the
  // reconnect path can reuse it.
  const connect = useCallback(() => {
    if (unmountedRef.current) return
    // Close any existing connection before creating a new one to prevent
    // orphaned connections accumulating during rapid reconnects. (The
    // transport treats an already-closed channel as a no-op.)
    connRef.current?.close(1000, 'replaced')

    // Identifies THIS connection. A later connect() bumps the sequence, so a
    // stale connection's late open/close events are ignored — the equivalent
    // of the old `wsRef.current !== ws` guard.
    const seq = ++connSeqRef.current

    // The connection handle is captured by the handlers rather than read from
    // connRef: a transport may fire onOpen synchronously from connect(),
    // before `connRef.current = conn` below runs, and sending through a null
    // ref would silently drop every re-subscribe. If a transport ever fires
    // before connect() returns, the open is deferred until the handle exists.
    let conn: TransportConnection | null = null
    let pendingOpen = false

    const handlers: TransportFrameHandlers = {
      onOpen: () => {
        if (unmountedRef.current || connSeqRef.current !== seq) return
        if (!conn) {
          // Connect() has not returned yet — re-run once the handle is set.
          pendingOpen = true
          return
        }
        attemptsRef.current = 0
        setStatus('online')
        pendingPingRef.current = null
        wsLog('open', { seq })
        // A fresh connection owns no channels: forget what the previous
        // connection confirmed, then re-ask for every session still held (the
        // server answers each frame, so liveness is re-learned rather than
        // assumed). The server answers each re-subscribe with the `attached`
        // handshake, which is the client's reconnect catch-up trigger.
        for (const state of channelsRef.current.values()) state.live = false
        sendOn(conn, { kind: 'hello', capabilities: ['taskOutputV1', WS_CAPABILITY_STREAM_EVENTS] })
        for (const sessionId of channelsRef.current.keys()) {
          sendOn(conn, { kind: 'subscribe', sessionId, orderedRebase: true })
        }
        for (const key of subagentChannelsRef.current.keys()) {
          // ids are server-minted uuid/hex — no '::' inside them.
          const sep = key.indexOf('::')
          sendOn(conn, { kind: 'subagent-transcript-subscribe', sessionId: key.slice(0, sep), agentId: key.slice(sep + 2) })
        }
        for (const sessionId of terminalChannelsRef.current.keys()) {
          sendOn(conn, { kind: 'terminal-subscribe', sessionId })
        }
        for (const key of taskOutputChannelsRef.current.keys()) {
          const sep = key.indexOf('::')
          sendOn(conn, { kind: 'task-output-subscribe', sessionId: key.slice(0, sep), taskId: key.slice(sep + 2) })
        }
        for (const rootId of teamChannelsRef.current.keys()) {
          sendOn(conn, { kind: 'team-subscribe', rootId })
        }
        for (const entry of panelMediaChannelsRef.current.values()) {
          sendOn(conn, {
            kind: 'app-plugin-media-subscribe',
            pluginId: entry.pluginId,
            panelId: entry.panelId,
            sessionId: entry.sessionId,
          })
        }
        // App-level heartbeat — some reverse proxies close idle WS
        // after 30-60s. A 25s app-level ping is safely below that, and
        // the server echoes a tiny pong so we also get a failure
        // signal if the pipe is half-closed. The signal is ENFORCED:
        // the check runs on the NEXT tick, so a ping that is still
        // unanswered a full interval later means the pipe is wedged
        // (writes succeed, nothing flows, no close event ever fires) —
        // abandon it and let the normal reconnect path build a fresh
        // connection. This is the refresh the user would otherwise
        // have to do by hand.
        //
        // Accepted trade-off: after laptop sleep / tab suspension a
        // coalesced timer can run before the buffered pong dispatches,
        // force-reconnecting a pipe that might still work. That is
        // harmless by design — the reconnect's `attached` handshake and
        // seq-window gap-fill re-sync anything missed while suspended
        // (the machinery exists for exactly that), and a connection that
        // genuinely survived sleep is the exception. Detection latency
        // (25-50s) stays low; a grace mechanism would double it to shield
        // the exception case.
        if (pingTimerRef.current != null) window.clearInterval(pingTimerRef.current)
        pingTimerRef.current = window.setInterval(() => {
          const pending = pendingPingRef.current
          if (pending) {
            wsLog('zombie-detected', { pingAgeMs: Date.now() - pending.sentAt })
            pendingPingRef.current = null
            // Abandon, don't just close(): a wedged socket may never
            // deliver the close event, and scheduleReconnect would then
            // never run. Bumping the connection sequence invalidates this
            // socket's handlers (its late open/close events become no-ops),
            // exactly like the 'replaced' path in connect().
            connSeqRef.current++
            if (pingTimerRef.current != null) {
              window.clearInterval(pingTimerRef.current)
              pingTimerRef.current = null
            }
            try { connRef.current?.close(4000, 'pong timeout') } catch { /* already dead */ }
            connRef.current = null
            scheduleReconnect()
            return
          }
          const nonce = Date.now()
          pendingPingRef.current = { nonce, sentAt: nonce }
          safeSend({ kind: 'ping', nonce })
        }, PING_INTERVAL_MS)
      },

      onFrame: (raw) => {
        if (unmountedRef.current) return
        // Stale-connection guard, same as onOpen/onClose: after the watchdog
        // (or the 'replaced' path) abandons a socket, its late frames must
        // not fan out — a stale pong would clear the CURRENT connection's
        // pendingPingRef and slip zombie detection another full interval,
        // and late message frames would double-deliver to every listener.
        if (connSeqRef.current !== seq) return
        const frame = raw as WsServerFrame
        if (!frame || typeof frame !== 'object' || typeof frame.kind !== 'string') return
        // Any pong settles the outstanding heartbeat BEFORE fan-out — a healthy
        // server answers within milliseconds, so the next tick always finds
        // this null on a live connection.
        if (frame.kind === 'pong') pendingPingRef.current = null
        // Fold the server's answer to a subscribe into this connection's channel
        // state BEFORE fan-out, so a listener reacting to the frame sees it
        // already applied. Shape-checked: the handler's only other validation is
        // `typeof frame.kind`, and a throw here would drop the frame for every
        // listener on the socket.
        if (frame.kind === 'subscribe-result' && typeof frame.sessionId === 'string') {
          const state = channelsRef.current.get(frame.sessionId)
          if (state) state.live = frame.ok === true
        }
        // Fan out to global listeners (O(N) where N is total listeners).
        for (const fn of listenersRef.current) {
          try {
            fn(frame)
          } catch (err) {
            console.error('[wsHub] listener threw:', err)
          }
        }
        // Fan out to session-scope listeners (O(1) lookup by sessionId).
        // This is the fast path used by the SessionSynchronizer — each panel
        // only processes frames for its own session without scanning others.
        const sid = 'sessionId' in frame ? (frame as { sessionId?: string }).sessionId : undefined
        if (sid) {
          const sessionSet = sessionListenersRef.current.get(sid)
          if (sessionSet) {
            for (const fn of sessionSet) {
              try {
                fn(frame)
              } catch (err) {
                console.error('[wsHub] session listener threw:', err)
              }
            }
          }
        }
      },

      onBinary: (data) => {
        if (unmountedRef.current) return
        if (connSeqRef.current !== seq) return
        for (const fn of binaryListenersRef.current) {
          try {
            fn(data)
          } catch (err) {
            console.error('[wsHub] binary listener threw:', err)
          }
        }
      },

      onClose: (info) => {
        if (unmountedRef.current || connSeqRef.current !== seq) return
        // The connection is gone, so its channels are too. Forgetting here (and
        // not only on the next open) keeps "live" == "live on the current
        // connection" true for the whole reconnect gap.
        for (const state of channelsRef.current.values()) state.live = false
        pendingPingRef.current = null
        if (pingTimerRef.current != null) {
          window.clearInterval(pingTimerRef.current)
          pingTimerRef.current = null
        }
        wsLog('close', { code: info?.code, reason: info?.reason || undefined })
        scheduleReconnect()
      },

      onError: () => {
        // Browsers don't give useful detail here; the close event follows
        // and scheduleReconnect handles the retry. Logging the event
        // itself is noise.
      },
    }

    try {
      conn = getTransport().connect(handlers, { url })
      connRef.current = conn
      // A transport that opened synchronously during connect() set pendingOpen;
      // replay it now that the handle exists.
      if (pendingOpen) {
        pendingOpen = false
        handlers.onOpen()
      }
    } catch (err) {
      // Some browsers throw synchronously on bad URLs. Schedule a
      // retry rather than crashing the React tree.
      console.error('[wsHub] failed to construct WebSocket:', err)
      scheduleReconnect()
      return
    }
  }, [safeSend, sendOn, url, scheduleReconnect])
  // Keep the ref in sync so scheduleReconnect (empty-dep) always calls
  // the latest connect closure. Layout effect avoids react-hooks/refs.
  useLayoutEffect(() => {
    connectRef.current = connect
  })

  useEffect(() => {
    unmountedRef.current = false
    connect()
    return () => {
      unmountedRef.current = true
      if (reconnectTimerRef.current != null) {
        window.clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      if (pingTimerRef.current != null) {
        window.clearInterval(pingTimerRef.current)
        pingTimerRef.current = null
      }
      const conn = connRef.current
      connRef.current = null
      conn?.close(1000, 'client unmounting')
    }
    // connect is referentially stable (wrapped in useCallback with
    // stable deps); we only want this effect once for the provider's
    // lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const addListener = useCallback((fn: WsHubListener) => {
    listenersRef.current.add(fn)
    return () => {
      listenersRef.current.delete(fn)
    }
  }, [])

  const addSessionListener = useCallback((sessionId: string, fn: WsHubListener) => {
    let set = sessionListenersRef.current.get(sessionId)
    if (!set) {
      set = new Set()
      sessionListenersRef.current.set(sessionId, set)
    }
    set.add(fn)
    return () => {
      const s = sessionListenersRef.current.get(sessionId)
      if (!s) return
      s.delete(fn)
      if (s.size === 0) sessionListenersRef.current.delete(sessionId)
    }
  }, [])

  const addBinaryListener = useCallback((fn: WsBinaryListener) => {
    binaryListenersRef.current.add(fn)
    return () => {
      binaryListenersRef.current.delete(fn)
    }
  }, [])

  const subscribe = useCallback(
    (sessionId: string, opts?: SubscribeOpts) => {
      let state = channelsRef.current.get(sessionId)
      if (!state) {
        state = newChannelState()
        channelsRef.current.set(sessionId, state)
      }
      state.count += 1
      // Send unless the server has already CONFIRMED a channel here. The
      // holder count is not that confirmation (a refused subscribe still
      // counted one, which is what stranded resumed sessions), and there is
      // deliberately no in-flight flag: see ChannelState.
      if (opts?.force || !state.live) {
        // Any frames arriving before the server answers this subscribe are
        // impossible: the send is dropped while the socket isn't OPEN, and on
        // reopen every held session is re-subscribed.
        safeSend({ kind: 'subscribe', sessionId, orderedRebase: true })
      }
      // Captured, not re-read: a release that runs twice (or after the entry
      // was replaced) must not decrement a successor's count and tear down a
      // channel another component still holds.
      let released = false
      return () => {
        if (released) return
        released = true
        if (channelsRef.current.get(sessionId) !== state) return
        state.count -= 1
        if (state.count > 0) return
        // Last holder gone: the unsubscribe below tears the channel down, so
        // the whole entry goes with it (including any confirmed liveness).
        channelsRef.current.delete(sessionId)
        safeSend({ kind: 'unsubscribe', sessionId })
      }
    },
    [safeSend],
  )

  const subscribeSubagentTranscript = useCallback(
    (sessionId: string, agentId: string) => {
      const key = `${sessionId}::${agentId}`
      const prev = subagentChannelsRef.current.get(key) ?? 0
      subagentChannelsRef.current.set(key, prev + 1)
      // Only the first holder asks: the server answers a subscribe with a
      // snapshot then ref-counts, so a duplicate frame is an idempotent
      // snapshot re-push — harmless, but consumers share one store per key
      // and the onOpen resend below re-asks for every held key after a drop.
      if (prev === 0) {
        safeSend({ kind: 'subagent-transcript-subscribe', sessionId, agentId })
      }
      let released = false
      return () => {
        if (released) return
        released = true
        const count = subagentChannelsRef.current.get(key)
        if (count === undefined) return
        if (count > 1) {
          subagentChannelsRef.current.set(key, count - 1)
          return
        }
        subagentChannelsRef.current.delete(key)
        safeSend({ kind: 'subagent-transcript-unsubscribe', sessionId, agentId })
      }
    },
    [safeSend],
  )

  const subscribeTerminal = useCallback(
    (sessionId: string) => {
      const prev = terminalChannelsRef.current.get(sessionId) ?? 0
      terminalChannelsRef.current.set(sessionId, prev + 1)
      // Only the first holder asks: the server seeds a terminal-snapshot
      // first (that seed IS the ack — no subscribe-result for this channel),
      // and a duplicate frame only re-pushes an idempotent snapshot. The
      // onOpen resend above re-asks for every held key after a drop.
      if (prev === 0) {
        safeSend({ kind: 'terminal-subscribe', sessionId })
      }
      let released = false
      return () => {
        if (released) return
        released = true
        const count = terminalChannelsRef.current.get(sessionId)
        if (count === undefined) return
        if (count > 1) {
          terminalChannelsRef.current.set(sessionId, count - 1)
          return
        }
        terminalChannelsRef.current.delete(sessionId)
        safeSend({ kind: 'terminal-unsubscribe', sessionId })
      }
    },
    [safeSend],
  )

  const subscribeTaskOutput = useCallback(
    (sessionId: string, taskId: string) => {
      const key = `${sessionId}::${taskId}`
      const prev = taskOutputChannelsRef.current.get(key) ?? 0
      taskOutputChannelsRef.current.set(key, prev + 1)
      // Only the first holder asks: the server answers with a snapshot, so a
      // duplicate frame would only re-push one. onOpen re-asks for held keys.
      if (prev === 0) {
        safeSend({ kind: 'task-output-subscribe', sessionId, taskId })
      }
      let released = false
      return () => {
        if (released) return
        released = true
        const count = taskOutputChannelsRef.current.get(key)
        if (count === undefined) return
        if (count > 1) {
          taskOutputChannelsRef.current.set(key, count - 1)
          return
        }
        taskOutputChannelsRef.current.delete(key)
        safeSend({ kind: 'task-output-unsubscribe', sessionId, taskId })
      }
    },
    [safeSend],
  )

  const subscribeTeam = useCallback(
    (rootId: string) => {
      const prev = teamChannelsRef.current.get(rootId) ?? 0
      teamChannelsRef.current.set(rootId, prev + 1)
      if (prev === 0) safeSend({ kind: 'team-subscribe', rootId })
      let released = false
      return () => {
        if (released) return
        released = true
        const count = teamChannelsRef.current.get(rootId)
        if (count === undefined) return
        if (count > 1) {
          teamChannelsRef.current.set(rootId, count - 1)
          return
        }
        teamChannelsRef.current.delete(rootId)
        safeSend({ kind: 'team-unsubscribe', rootId })
      }
    },
    [safeSend],
  )

  const subscribePanelMedia = useCallback(
    (pluginId: string, panelId: string, sessionId: string) => {
      const key = `${pluginId}\u0000${panelId}\u0000${sessionId}`
      const existing = panelMediaChannelsRef.current.get(key)
      if (existing) {
        existing.count += 1
      } else {
        panelMediaChannelsRef.current.set(key, { pluginId, panelId, sessionId, count: 1 })
        // Only the first holder asks; reconnect re-sends every held key.
        safeSend({ kind: 'app-plugin-media-subscribe', pluginId, panelId, sessionId })
      }
      let released = false
      return () => {
        if (released) return
        released = true
        const entry = panelMediaChannelsRef.current.get(key)
        if (!entry) return
        if (entry.count > 1) {
          entry.count -= 1
          return
        }
        panelMediaChannelsRef.current.delete(key)
        safeSend({ kind: 'app-plugin-media-unsubscribe', pluginId, panelId, sessionId })
      }
    },
    [safeSend],
  )

  // Memoize so the controls part (addListener/subscribe) has stable
  // identity across re-renders. Status is deliberately excluded — it
  // lives in its own WsStatusContext so status flips (connecting →
  // online → reconnecting) don't change the hub object's identity.
  // This prevents effect teardown/rebuild in consumers like
  // useSessionSynchronizer that have `[hub]` in their dependency arrays.
  const api = useMemo<WsHubApi>(
    () => ({ addListener, addSessionListener, addBinaryListener, subscribe, subscribeSubagentTranscript, subscribeTerminal, subscribeTaskOutput, subscribeTeam, subscribePanelMedia, send: safeSend }),
    [addListener, addSessionListener, addBinaryListener, subscribe, subscribeSubagentTranscript, subscribeTerminal, subscribeTaskOutput, subscribeTeam, subscribePanelMedia, safeSend],
  )
  return createElement(
    WsHubContext.Provider,
    // eslint-disable-next-line react-hooks/refs -- api is memoized, not a live ref
    { value: api },
    createElement(WsStatusContext.Provider, { value: status }, children),
  )
}

/** Imperative hub handle for hooks that need to both subscribe and
 *  listen. Throws if used outside a <WsHubProvider>. The returned
 *  object is referentially stable across status changes — read
 *  status via useWsHubStatus() instead. */
export function useWsHub(): WsHubApi {
  const ctx = useContext(WsHubContext)
  if (!ctx) throw new Error('useWsHub must be used inside <WsHubProvider>')
  return ctx
}

/** The hub when one is mounted, or null. For leaf components that are also
 *  rendered outside the app shell (transcript overlays, component tests) and
 *  can still work over REST without live frames. */
export function useOptionalWsHub(): WsHubApi | null {
  return useContext(WsHubContext)
}

/** Read the current WebSocket hub lifecycle status. Separated from
 *  useWsHub so status flips don't change the hub object's identity
 *  and trigger effect teardown in consumers. */
export function useWsHubStatus(): WsHubStatus {
  return useContext(WsStatusContext)
}
