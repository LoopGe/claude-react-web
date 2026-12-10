// usePluginCommands — fire a plugin command and route its result.
//
// The hook posts to /api/app-plugins/:id/commands/:commandId with the host-
// built PluginCommandContext. On success it routes the result:
//   - notification → toast (info/success/warn/error)
//   - popover      → register the invocation anchor, push to the result store
//   - dialog       → push to the result store (no anchor needed)
//   - none         → no-op
// On a typed 422 error it surfaces the PluginCommandError message as a toast.
//
// `anchor` (messageId + element + rect) is captured at gesture time and
// registered against the result's server-generated invocationId when the
// result returns — so the anchor tracks the live element even though the id
// isn't known until the response.

import { useCallback, useContext } from 'react'
import { api } from '../hooks/useApi'
import { randomId } from '../utils/uuid'
import { ToastShowContext } from '../hooks/toastContext'
import { useT } from '../i18n/useT'
import { commandResults, type ActiveResult } from './result-store'
import { invocationAnchors } from './invocation-anchor-store'
import type { PluginCommandContext } from '../../shared/app-plugins/command-context.js'
import type { PluginCommandResult, PluginCommandErrorCode } from '../../shared/app-plugins/command-result.js'

export interface InvocationAnchor {
  messageId: string
  element: HTMLElement | null
  rect: DOMRect
}

/** Distributive Omit — `Omit<Union, K>` doesn't distribute, so it would drop
 *  the per-member fields (sessionId, messageId, …) that discriminate the
 *  union. This applies Omit to each member. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

export interface ExecuteOptions {
  pluginId: string
  commandId: string
  context: DistributiveOmit<PluginCommandContext, 'invocationId'>
  anchor?: InvocationAnchor
}

export interface CommandError {
  code: PluginCommandErrorCode
  message: string
}

export function usePluginCommands() {
  // Read the push-only toast context directly (not via useToast, which throws
  // when the provider is absent) so plugin command surfaces degrade gracefully
  // when mounted without the full provider tree. That context carries the
  // identity-stable `show` alone, so these surfaces also stay out of the
  // re-render cascade a toast list subscription would cause. Null → no toast.
  const toast = useContext(ToastShowContext)
  const tRuntime = useT('runtime')

  const execute = useCallback(
    async (opts: ExecuteOptions): Promise<PluginCommandResult | null> => {
      // Show a loading popover immediately at the anchor position so the
      // user sees feedback (LLM calls take 1-10s). Only anchored invocations
      // get one: a global command (palette / footer action) has no popover
      // origin, and a stray "Translating…" card pinned to the viewport is
      // worse than no feedback. Slot buttons carry their own busy state.
      const showLoading = opts.anchor != null
      const loadingId = showLoading ? `loading-${randomId()}` : null
      if (loadingId && opts.anchor) {
        invocationAnchors.set(loadingId, {
          messageId: opts.anchor.messageId,
          element: opts.anchor.element,
          rect: opts.anchor.rect,
        })
        commandResults.push({
          id: loadingId,
          result: { type: 'popover', invocationId: loadingId, content: { kind: 'text', text: tRuntime('plugin.translating') } },
          pluginId: opts.pluginId,
          commandId: opts.commandId,
        })
      }
      try {
        const res = await api.post<{ result: PluginCommandResult }>(
          `/app-plugins/${encodeURIComponent(opts.pluginId)}/commands/${encodeURIComponent(opts.commandId)}`,
          { context: opts.context },
          { timeoutMs: 35_000 },
        )
        // Dismiss the loading popover.
        if (loadingId) {
          commandResults.dismiss(loadingId)
          invocationAnchors.clear(loadingId)
        }
        const result = res.result
        if (!result) return null
        const invocationId = (result as { invocationId?: string }).invocationId

        if (result.type === 'notification') {
          const text = resultContentToText(result.content)
          // Plugin notification levels include 'warn', which the toast system
          // doesn't have — map it to 'error' so the warning is still surfaced.
          const kind = result.level === 'warn' ? 'error' : result.level
          toast?.(kind, text || result.title || tRuntime('plugin.fallbackTitle'))
          return result
        }
        if (result.type === 'popover' && invocationId && opts.anchor) {
          invocationAnchors.set(invocationId, {
            messageId: opts.anchor.messageId,
            element: opts.anchor.element,
            rect: opts.anchor.rect,
          })
        }
        if (result.type === 'popover' || result.type === 'dialog') {
          const entry: ActiveResult = {
            id: invocationId ?? randomId(),
            result,
            pluginId: opts.pluginId,
            commandId: opts.commandId,
            retry: { pluginId: opts.pluginId, commandId: opts.commandId, context: opts.context, anchor: opts.anchor },
          }
          commandResults.push(entry)
        }
        return result
      } catch (err) {
        // The server returns a typed 422 with { error: { code, message } };
        // useApi.toApiError extracts both onto ApiError. Surface the message.
        if (loadingId) {
          commandResults.dismiss(loadingId)
          invocationAnchors.clear(loadingId)
        }
        const e = err as { status?: number; message?: string; code?: string }
        toast?.('error', e.message ?? tRuntime('plugin.commandFailed'))
        return null
      }
    },
    [toast, tRuntime],
  )

  return { execute }
}

function resultContentToText(content: unknown): string {
  if (!content || typeof content !== 'object') return ''
  const c = content as { kind?: string; text?: string; markdown?: string; items?: Array<{ key?: string; value?: string }> }
  if (c.kind === 'text') return c.text ?? ''
  if (c.kind === 'markdown') return c.markdown ?? ''
  if (c.kind === 'key-value') return (c.items ?? []).map((i) => `${i.key}: ${i.value}`).join('  ')
  return ''
}

export type { PluginCommandResult }
