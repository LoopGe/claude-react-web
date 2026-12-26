// Shared client transport contract.
//
// Everything that talks to the server — REST requests and the realtime frame
// channel — goes through a Transport. The web build uses fetch + WebSocket
// (transport/web.ts); the desktop build injects an IPC-backed transport via
// window.__CRW_DESKTOP__ (see transport/index.ts). Business code depends only
// on this interface, never on fetch/WebSocket directly.

import type { WsClientFrame } from '../ws-types'

/** Error thrown by Transport.request for a non-ok response. */
export interface ApiError extends Error {
  status: number
  /** Typed error code when the server returned a structured body
   *  `{ error: { code, message } }` (e.g. PluginCommandError). Undefined for
   *  plain `{ error: "string" }` bodies. */
  code?: string
  /** Actionable hint for the failure when the server attached one (structured
   *  control-error bodies carry it — see shared/control-errors). Rendered as
   *  a secondary toast line / card note; undefined otherwise. */
  hint?: string
  /** The parsed response body, when the server sent one. Typed contracts that
   *  need more than a message (e.g. `PUT /profiles` returning per-entry
   *  `issues`) read it from here instead of re-fetching. Untrusted. */
  body?: unknown
}

/** Map a non-ok Response + parsed body to an ApiError. Shared by every
 *  transport so the client sees one error shape regardless of wire. */
export function toApiError(res: Response, body: unknown): ApiError {
  const validationErrors = body && typeof body === 'object' && 'errors' in body && Array.isArray((body as { errors: unknown }).errors)
    ? (body as { errors: unknown[] }).errors
      .map((item) => {
        if (!item || typeof item !== 'object') return null
        const path = 'path' in item && typeof (item as { path: unknown }).path === 'string'
          ? (item as { path: string }).path
          : ''
        const message = 'message' in item && typeof (item as { message: unknown }).message === 'string'
          ? (item as { message: string }).message
          : ''
        return `${path} ${message}`.trim()
      })
      .filter((item): item is string => typeof item === 'string' && item.length > 0)
      .join('; ')
    : ''

  // The server returns errors in one of these shapes:
  //   { error: "string" }                          -> plain message
  //   { error: "string", code }                    -> plain message + top-level
  //                                                   typed code (TeamError)
  //   { error: { code, message, hint? } }          -> typed (PluginCommandError;
  //                                                   control errors add hint)
  //   { errors: [{ path, message }, ...] }         -> validation list (above)
  let message = ''
  let code: string | undefined
  let hint: string | undefined
  if (body && typeof body === 'object' && 'error' in body) {
    const errField = (body as { error: unknown }).error
    if (typeof errField === 'string') {
      message = errField
    } else if (errField && typeof errField === 'object') {
      const obj = errField as { code?: unknown; message?: unknown; hint?: unknown }
      if (typeof obj.message === 'string') message = obj.message
      if (typeof obj.code === 'string') code = obj.code
      if (typeof obj.hint === 'string') hint = obj.hint
    }
  }
  if (code === undefined && body && typeof body === 'object' && 'code' in body) {
    const topLevel = (body as { code?: unknown }).code
    if (typeof topLevel === 'string') code = topLevel
  }
  if (!message && validationErrors) message = validationErrors
  if (!message) message = `HTTP ${res.status}`

  const err = new Error(message) as ApiError
  err.status = res.status
  if (code) err.code = code
  if (hint) err.hint = hint
  if (body && typeof body === 'object') err.body = body
  return err
}

export interface TransportRequestOptions {
  /** Wall-clock timeout in ms. 0 disables the limit. */
  timeoutMs?: number
}

export interface TransportFrameHandlers {
  /** A decoded server frame arrived. The value is untrusted — callers must
   *  shape-check it. (Web parses JSON; an IPC transport structured-clones an
   *  object.) */
  onFrame(raw: unknown): void
  /** A binary message arrived (App Plugin panel-media envelope). Web
   *  delivers the WS binary frame as an ArrayBuffer; desktop converts a
   *  MessagePort ArrayBuffer/view into a clean ArrayBuffer. Optional so
   *  transports/test doubles that never carry binary keep working. */
  onBinary?(data: ArrayBuffer): void
  /** The channel is open and ready to send. */
  onOpen(): void
  /** The channel closed. `info` carries the WebSocket close code/reason when
   *  the transport has one (web does); transports without the detail omit it. */
  onClose(info?: { code?: number; reason?: string }): void
  /** Transport-level error. Never itself a disconnect signal. */
  onError?(): void
}

export interface TransportConnection {
  /** Send a client frame. Drops silently when the channel is not open. */
  send(frame: WsClientFrame): void
  /** Close the channel. Safe to call when already closed. */
  close(code?: number, reason?: string): void
}

export interface TransportConnectOptions {
  /** Test/dev override for the connection URL. Ignored by non-WebSocket
   *  transports. */
  url?: string
}

export interface Transport {
  request<T>(path: string, init?: RequestInit, opts?: TransportRequestOptions): Promise<T>
  connect(handlers: TransportFrameHandlers, opts?: TransportConnectOptions): TransportConnection
}
