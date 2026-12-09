// Client-safe session RPC — the data bridge a plugin panel uses to read its
// own session-scoped state without going through a host-rendered command
// result.
//
// The route accepts only commands declared with `clientData: true` and bound
// to a real session (with a cwd). The command must return a notification
// whose content is JSON text; the route unwraps that text into `data`. This
// is a DATA contract, not a UI contract: the host never renders the result.

export const SESSION_RPC_REQUEST_MAX_BYTES = 64 * 1024
export const SESSION_RPC_RESPONSE_MAX_BYTES = 2 * 1024 * 1024

export interface SessionRpcRequest {
  op: string
  params?: unknown
}

export interface SessionRpcSuccess {
  ok: true
  data: unknown
}

export interface SessionRpcFailure {
  ok: false
  error: { code: string; message: string }
}

export type SessionRpcResponse = SessionRpcSuccess | SessionRpcFailure

/** Error thrown by the client host API when the route fails. Carries the
 *  server's stable code and the HTTP status so a panel can branch on either. */
export class SessionRpcError extends Error {
  readonly name = 'SessionRpcError'
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}