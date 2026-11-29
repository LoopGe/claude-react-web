// server/providers/native/mcp/elicitation.ts
//
// MCP → host elicitation wire mapping and shared-connection routing, kept
// provider-neutral so both the per-session client (`connections.ts`) and the
// host-global record (`shared-record.ts`) apply the same rules.
//
// The request shape mirrors the SDK's `ElicitationRequest` (what
// `ElicitationBroker.buildOnElicitation` already consumes) plus the MCP
// `params._meta['anthropic/permissionDisplay']` header fields. The result is
// MCP's `ElicitResult`: an action plus form content.

import type { ClientCapabilities } from '@modelcontextprotocol/sdk/types.js'
import { isPlainObject } from '../../../../shared/type-guards.js'

/** A server-initiated input request, server name already bound. */
export interface NativeMcpElicitationRequest {
  serverName: string
  message: string
  /** MCP omits `mode` for form requests; mapping normalizes it to 'form'. */
  mode: 'form' | 'url'
  /** URL mode only. */
  url?: string
  /** URL mode only — the broker uses it as the pending dialog id. */
  elicitationId?: string
  /** Form mode only. */
  requestedSchema?: Record<string, unknown>
  /** Untrusted server header text from `_meta['anthropic/permissionDisplay']`. */
  title?: string
  displayName?: string
  description?: string
}

export interface NativeMcpElicitationResult {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, unknown>
}

/** Session-level answer provider. `signal` fires on turn interrupt / session
 *  teardown, MCP request cancellation, and connection close. */
export type NativeMcpElicitationHandler = (
  request: NativeMcpElicitationRequest,
  ctx: { signal: AbortSignal },
) => Promise<NativeMcpElicitationResult>

/** One session's view of a shared stdio record, for request attribution. */
export interface NativeMcpElicitationView {
  /** The session-local server name shown to the user. */
  name: string
  /** This view's abort (toggle-off / closeAll). */
  signal: AbortSignal
  /** This view's in-flight tool calls on the shared record. */
  inFlight(): number
  handle(request: NativeMcpElicitationRequest, signal: AbortSignal): Promise<NativeMcpElicitationResult>
}

/** What both client constructors declare in the initialize handshake. Both
 *  modes are supported: form renders `requestedSchema`, url renders a link. */
export function mcpElicitationCapabilities(): ClientCapabilities {
  return { elicitation: { form: { applyDefaults: true }, url: {} } }
}

/** MCP `elicitation/create` params → the host request. Tolerant by design:
 *  the transport already validated the params, but the handler receives them
 *  through a loose record and a bad field must degrade, not throw. */
export function mapMcpElicitationRequest(serverName: string, params: unknown): NativeMcpElicitationRequest {
  const p = isPlainObject(params) ? params : {}
  const meta = isPlainObject(p._meta) ? p._meta : undefined
  const display = meta && isPlainObject(meta['anthropic/permissionDisplay'])
    ? meta['anthropic/permissionDisplay'] as Record<string, unknown>
    : undefined
  const mode = p.mode === 'url' ? 'url' : 'form'
  const request: NativeMcpElicitationRequest = {
    serverName,
    message: typeof p.message === 'string' ? p.message : '',
    mode,
  }
  if (typeof p.url === 'string') request.url = p.url
  if (typeof p.elicitationId === 'string') request.elicitationId = p.elicitationId
  if (isPlainObject(p.requestedSchema)) request.requestedSchema = p.requestedSchema
  if (display) {
    if (typeof display.title === 'string') request.title = display.title
    if (typeof display.displayName === 'string') request.displayName = display.displayName
    if (typeof display.description === 'string') request.description = display.description
  }
  return request
}

/** Any host answer → a valid MCP result. An unknown/absent answer is a DENY
 *  of last resort: a malformed value must never be echoed back to the server. */
export function normalizeMcpElicitationResult(value: unknown): NativeMcpElicitationResult {
  if (isPlainObject(value) && (value.action === 'accept' || value.action === 'decline' || value.action === 'cancel')) {
    const result: NativeMcpElicitationResult = { action: value.action }
    // Content is only meaningful for accept (MCP: "typically omitted" otherwise).
    if (value.action === 'accept' && isPlainObject(value.content)) result.content = value.content
    return result
  }
  return { action: 'cancel' }
}

/** Attribution for a request on a shared connection. A request carries no
 *  session identity, so only an unambiguous target may see it: the sole view,
 *  or the sole view with an in-flight call. Zero views, several idle views and
 *  several busy views all fail closed. */
export function selectElicitationView(
  views: readonly NativeMcpElicitationView[],
): NativeMcpElicitationView | undefined {
  if (views.length === 1) return views[0]
  const busy = views.filter((view) => view.inFlight() > 0)
  return busy.length === 1 ? busy[0] : undefined
}
