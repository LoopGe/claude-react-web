// Shared JSON-notification command helpers for the plugin's service-side
// RPC/admin commands. Type-only plugin-api imports keep this module safe for
// the browser bundle's `messageOf` import.

import type { PluginCommandContext, PluginCommandHandler, PluginCommandResult } from '@claude-react-web/plugin-api'

export type CommandParams = Record<string, unknown>

export function paramsOf(context: unknown): CommandParams {
  const value = context !== null && typeof context === 'object'
    ? (context as { params?: unknown }).params
    : undefined
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as CommandParams)
    : {}
}

export function requireString(params: CommandParams, key: string): string {
  const value = params[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} is required`)
  return value.trim()
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function textNotification(
  invocationId: string,
  data: unknown,
  level: 'info' | 'success' | 'warn' | 'error' = 'info',
): PluginCommandResult {
  return {
    type: 'notification',
    invocationId,
    level,
    content: { kind: 'text', text: JSON.stringify(data) },
  }
}

export function jsonCommand(
  fn: (params: CommandParams, context: PluginCommandContext) => Promise<unknown>,
): PluginCommandHandler {
  return async (context) => {
    try {
      return textNotification(context.invocationId, await fn(paramsOf(context), context))
    } catch (error) {
      return textNotification(context.invocationId, { error: messageOf(error) }, 'error')
    }
  }
}