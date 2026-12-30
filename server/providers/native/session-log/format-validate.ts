// Shared structural validation helpers for native session log lines.
// Every failure throws NativeSessionStorageError('corrupt', ...) with the
// session id and file path so readers report the exact offending line.

import { NativeSessionStorageError } from './errors.js'

export type JsonObject = Record<string, unknown>

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function corrupt(sessionId: string, path: string, message: string): never {
  throw new NativeSessionStorageError('corrupt', message, sessionId, path)
}

export function requireMessage(raw: JsonObject, role: 'user' | 'assistant', sessionId: string, path: string): JsonObject {
  const message = raw.message
  if (!isObject(message)) corrupt(sessionId, path, `${raw.type} event message must be an object`)
  if (message.role !== role) corrupt(sessionId, path, `${raw.type} event message.role must be '${role}'`)
  if (!Array.isArray(message.content)) corrupt(sessionId, path, `${raw.type} event message.content must be an array`)
  return message
}

export function requireString(raw: JsonObject, field: string, sessionId: string, path: string): string {
  const value = raw[field]
  if (typeof value !== 'string') corrupt(sessionId, path, `${raw.type} event ${field} must be a string`)
  return value
}

/** `parent_tool_use_id` is required and is either null (main thread) or a
 *  string (sidechain). A missing field is corruption, not "null". */
export function requireParentToolUseId(raw: JsonObject, sessionId: string, path: string): string | null {
  const value = raw.parent_tool_use_id
  if (value === null) return null
  if (typeof value !== 'string') {
    corrupt(sessionId, path, `${raw.type} event parent_tool_use_id must be a string or null`)
  }
  return value
}

/** A compact boundary's fields are all load-bearing (replay seeds the model
 *  with `context` + `text` and the reader keys the summary line on `uuid`),
 *  so an empty string is corruption, not a value. */
export function requireNonEmptyString(raw: JsonObject, field: string, sessionId: string, path: string): string {
  const value = requireString(raw, field, sessionId, path)
  if (value.length === 0) corrupt(sessionId, path, `${raw.type} event ${field} must be a non-empty string`)
  return value
}


export function requireSnapshotString(
  raw: JsonObject,
  field: string,
  label: string,
  sessionId: string,
  path: string,
): string {
  const value = raw[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    corrupt(sessionId, path, `${label} ${field} must be a non-empty string`)
  }
  return value
}

export function requireSnapshotStringArray(
  value: unknown,
  label: string,
  sessionId: string,
  path: string,
  nonEmptyItems = true,
): string[] {
  if (!Array.isArray(value) || value.some((item) =>
    typeof item !== 'string' || (nonEmptyItems && item.trim().length === 0))) {
    corrupt(sessionId, path, `${label} must be an array of ${nonEmptyItems ? 'non-empty ' : ''}strings`)
  }
  return [...value]
}


export function requireKnownKeys(
  raw: JsonObject,
  allowed: ReadonlySet<string>,
  label: string,
  sessionId: string,
  path: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) corrupt(sessionId, path, `${label} has unknown field '${key}'`)
  }
}
