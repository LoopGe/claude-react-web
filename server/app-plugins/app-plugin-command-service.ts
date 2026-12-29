// AppPluginCommandService - in-flight plugin command execution, cancellation
// and typed error mapping over AppPluginManager state.
//
// Owns the invocation table so session-clear / disable / uninstall teardown
// share one cancellation path, and keeps the host interaction behind an
// explicit callback seam (no reverse import of AppPluginManager).

import { randomUUID } from 'node:crypto'
import { HttpError } from '../errors.js'
import { PluginRuntimeError } from './runtime-v2/types.js'
import type { AppPluginRecord } from '../../shared/app-plugins/runtime-state.js'
import type { PluginCommandContext, SessionCommandContext } from '../../shared/app-plugins/command-context.js'
import type { PluginCommandResult, PluginCommandErrorCode } from '../../shared/app-plugins/command-result.js'
import type { PluginSessionSettingValue } from '../../shared/app-plugins/session-settings.js'

export interface AppPluginCommandRuntime {
  executeCommand(
    commandId: string,
    context: PluginCommandContext,
    signal: AbortSignal,
  ): Promise<PluginCommandResult>
}

export interface AppPluginCommandHost {
  usableRecord(pluginId: string): AppPluginRecord
  getEffectiveSessionSettings(sessionId: string, pluginId: string): Record<string, PluginSessionSettingValue>
  ensureRuntimeActive(record: AppPluginRecord): Promise<AppPluginCommandRuntime>
  subscribeSessionCleared(sessionId: string): { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null
  schedulePendingRebuilds(sessionId: string): void
}

interface InFlightCommand {
  pluginId: string
  sessionId?: string
  controller: AbortController
  proc?: { cancelCommand: (invocationId: string) => void }
  cancelCode?: PluginCommandErrorCode
}

export class AppPluginCommandService {
  private readonly inFlight = new Map<string, InFlightCommand>()

  constructor(private readonly host: AppPluginCommandHost) {}

  async executeCommand(req: {
    pluginId: string
    commandId: string
    context: PluginCommandContext
  }): Promise<PluginCommandResult> {
    const record = this.host.usableRecord(req.pluginId)

    // invocationId is ALWAYS server-generated — a client-supplied id could
    // collide across tabs and orphan an in-flight command's controller.
    const invocationId = randomUUID()
    const context = { ...req.context, invocationId } as PluginCommandContext
    if (context.source === 'session') {
      // Attach the effective per-session plugin settings so the plugin's
      // session RPC sees its own settings.
      ;(context as SessionCommandContext).sessionSettings = this.host.getEffectiveSessionSettings(
        context.sessionId,
        req.pluginId,
      )
    }
    const sessionId = 'sessionId' in context ? (context as { sessionId?: string }).sessionId : undefined

    const controller = new AbortController()
    const entry: InFlightCommand = {
      pluginId: req.pluginId,
      sessionId,
      controller,
    }
    this.inFlight.set(invocationId, entry)

    // If the session is cleared mid-flight, cancel the command (the SDK
    // truncated the transcript; a late Popover would anchor to a dead msg).
    let clearedSub: { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null = null
    if (sessionId) {
      clearedSub = this.host.subscribeSessionCleared(sessionId)
      if (clearedSub) {
        void (async () => {
          for await (const _ev of clearedSub!.iterable) {
            void _ev
            this.cancelInvocation(invocationId, 'session-cleared')
            clearedSub?.unsubscribe()
            clearedSub = null
            return
          }
        })()
      }
    }

    try {
      // In-process: the abort signal IS the cancel channel. v2 command ids are
      // authored as local slugs (`run`); the HTTP route carries the qualified
      // `<pluginId>.run` form — strip the prefix for the registration lookup.
      const runtime = await this.host.ensureRuntimeActive(record)
      const commandId = req.commandId.startsWith(`${record.id}.`)
        ? req.commandId.slice(record.id.length + 1)
        : req.commandId
      return await runtime.executeCommand(commandId, context, controller.signal)
    } catch (err) {
      // On any failure (timeout/cancel) abort the controller so the in-process
      // handler sees a cancelled signal and stops spending ai.request quota.
      controller.abort()
      throw mapCommandError(err, entry.cancelCode)
    } finally {
      this.inFlight.delete(invocationId)
      clearedSub?.unsubscribe()
      // The invocation settled (success OR failure) — the accepted-work quiesce
      // blocker it registered is gone. Re-evaluate a pending transcript rebuild
      // so an idle session whose only blocker was this command auto-fires promptly
      // instead of waiting for the next unrelated lifecycle event (spec §8.1,
      // Task 6 carried ruling). No-op when no rebuild is pending.
      if (sessionId) this.host.schedulePendingRebuilds(sessionId)
    }
  }

  /** Whether an accepted (in-flight) command invocation is registered for a
   *  session. The SessionManager's quiesceEligible probe reads this (wired in
   *  bootstrap) so an ordered rebuild never quiesces over accepted plugin work
   *  (spec §8.1). Global commands (no sessionId) never block a specific session. */
  hasInFlightInvocation(sessionId: string): boolean {
    for (const entry of this.inFlight.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  /** Abort an in-flight command and notify the child to stop. Used by
   *  session-cleared and disable/uninstall teardown. `code` is the typed
   *  error code the caller will see (vs the generic command-cancelled). */
  private cancelInvocation(invocationId: string, code: PluginCommandErrorCode): void {
    const entry = this.inFlight.get(invocationId)
    if (!entry) return
    entry.cancelCode = code
    entry.controller.abort()
    // The abort listener added in executeCommand forwards to proc.cancelCommand.
  }

  /** Cancel every in-flight command for a plugin (disable/uninstall). Scoped
   *  to the plugin being torn down — disabling plugin A must not cancel
   *  plugin B's running command. Records `code` so the caller sees a typed
   *  error instead of generic `command-cancelled`. */
  cancelPluginCommands(pluginId: string, code: PluginCommandErrorCode): void {
    for (const [invocationId, entry] of this.inFlight) {
      if (entry.pluginId !== pluginId) continue
      entry.cancelCode = code
      entry.controller.abort()
      void invocationId
    }
  }
}

/** Typed 422 command error body the client branches on by `code`. */
export function pluginCommandError(code: PluginCommandErrorCode, message: string): HttpError {
  return new HttpError(422, message, { error: { code, message } })
}

/** Classify a host/runtime command failure into the typed 422 error body the
 *  client branches on. A caller-supplied teardown code wins over the
 *  message-based classification. */
export function mapCommandError(err: unknown, overrideCode?: PluginCommandErrorCode): HttpError {
  const msg = err instanceof Error ? err.message : String(err)
  // Anchor to host-generated message prefixes so a benign error containing
  // "exited" (e.g. a plugin returning "user exited the flow") isn't
  // misclassified as a crash.
  let code: PluginCommandErrorCode = overrideCode ?? 'unknown'
  if (!overrideCode) {
    if (err instanceof PluginRuntimeError) {
      if (err.code === 'timeout') code = 'command-timeout'
      else if (err.code === 'not-active' || err.code === 'no-activate') code = 'plugin-crashed'
      else if (/cancelled/.test(msg)) code = 'command-cancelled'
    } else if (/^rpc call .* timed out/.test(msg)) code = 'command-timeout'
    else if (/^rpc call .* cancelled/.test(msg)) code = 'command-cancelled'
    else if (/^plugin process exited/.test(msg) || /spawn|ENOENT/.test(msg)) code = 'plugin-crashed'
    else if (/^permission denied/.test(msg)) code = 'permission-denied'
  }
  return pluginCommandError(code, msg)
}
