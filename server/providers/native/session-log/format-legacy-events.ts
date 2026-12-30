// Legacy v1/v2 durable event shapes: structural validators for agent,
// skill, descriptor, attachment-catalog and subagent events. Kept separate
// from the line parser so the v3 parser can reuse the identical field rules.

import { AGENT_FIELDS, isSdkAgentPermissionMode } from '../../../../shared/agent-definitions.js'
import type { SessionToolProfile } from '../../../../shared/tool-profile.js'
import { isValidEffortId } from '../../../../shared/model-capability.js'
import type { StoredAgentDefinition } from '../../../agent-definition-store.js'
import type { NativeAgentBase, NativeAgentProfile, NativeAgentSelectionEvent } from '../agent-profile.js'
import type { NativeFileAttachment, NativeFileBlock } from '../../attachment-types.js'
import { NATIVE_SESSION_LOG_VERSION, isValidNativeMaxTurns, type NativeAttachmentCatalogEvent, type NativeSubagentDescriptorEvent } from './format-model.js'
import {
  corrupt,
  isObject,
  requireKnownKeys,
  requireNonEmptyString,
  requireSnapshotString,
  requireSnapshotStringArray,
  type JsonObject,
} from './format-validate.js'

export const AGENT_DEFINITION_KEYS = new Set<string>([
  'name',
  'enabled',
  'createdAt',
  'updatedAt',
  ...AGENT_FIELDS,
])
export const AGENT_EVENT_KEYS = new Set(['seq', 'type', 'name', 'definition', 'base', 'droppedAgent', 'timestamp'])
export const AGENT_BASE_KEYS = new Set(['model', 'permissionMode', 'effortLevel', 'skillPolicy', 'toolProfile'])
export const TOOL_PROFILE_KEYS = new Set(['tools', 'allowedTools', 'disallowedTools', 'toolAliases', 'toolConfig'])
export const AGENT_MEMORY_VALUES = ['user', 'project', 'local']
export const SKILL_INVOCATION_KEYS = new Set(['seq', 'type', 'name', 'body', 'timestamp'])
export const ATTACHMENT_CATALOG_KEYS = new Set(['seq', 'type', 'attachments', 'timestamp'])
export const NATIVE_FILE_KEYS = new Set(['type', 'attachment'])
export const NATIVE_ATTACHMENT_KEYS = new Set(['id', 'name', 'size', 'digest', 'path', 'mediaType', 'modelForm'])
export const SHA256_PATTERN = /^[a-f0-9]{64}$/
export const SUBAGENT_DESCRIPTOR_KEYS = new Set([
  'seq', 'type', 'toolUseId', 'parentToolUseId', 'kind', 'toolName', 'label', 'depth', 'profile', 'timestamp',
])
export const SUBAGENT_TOOL_NAMES = ['Agent', 'Task', 'Explore']
export const AGENT_PROFILE_KEYS = new Set([
  'name', 'instruction', 'model', 'tools', 'disallowedTools', 'mcpServers', 'skills',
  'permissionMode', 'maxTurns', 'effort',
])

export function parseNativeAttachment(
  raw: unknown,
  sessionId: string,
  path: string,
): NativeFileAttachment {
  if (!isObject(raw)) corrupt(sessionId, path, 'native file attachment must be an object')
  requireKnownKeys(raw, NATIVE_ATTACHMENT_KEYS, 'native file attachment', sessionId, path)
  for (const field of ['id', 'name', 'path'] as const) {
    if (typeof raw[field] !== 'string' || raw[field].trim().length === 0) {
      corrupt(sessionId, path, `native file attachment ${field} must be a non-empty string`)
    }
  }
  if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 0) {
    corrupt(sessionId, path, 'native file attachment size must be a non-negative safe integer')
  }
  if (typeof raw.digest !== 'string' || !SHA256_PATTERN.test(raw.digest)) {
    corrupt(sessionId, path, 'native file attachment digest must be a lowercase sha256')
  }
  if (raw.mediaType !== undefined && (typeof raw.mediaType !== 'string' || raw.mediaType.trim().length === 0)) {
    corrupt(sessionId, path, 'native file attachment mediaType must be a non-empty string')
  }
  if (raw.modelForm !== 'handle' && raw.modelForm !== 'pdf-document') {
    corrupt(sessionId, path, 'native file attachment modelForm must be handle or pdf-document')
  }
  if (raw.modelForm === 'pdf-document' && raw.mediaType !== 'application/pdf') {
    corrupt(sessionId, path, 'pdf-document attachment requires application/pdf mediaType')
  }
  return {
    id: raw.id as string,
    name: raw.name as string,
    size: raw.size,
    digest: raw.digest,
    path: raw.path as string,
    ...(raw.mediaType === undefined ? {} : { mediaType: raw.mediaType as string }),
    modelForm: raw.modelForm,
  }
}

export function parseNativeFileBlock(raw: JsonObject, sessionId: string, path: string): NativeFileBlock {
  requireKnownKeys(raw, NATIVE_FILE_KEYS, 'native file block', sessionId, path)
  return { type: 'file', attachment: parseNativeAttachment(raw.attachment, sessionId, path) }
}

/** Native files are legal only in a user event's direct content or one level
 *  inside a tool_result. Other content blocks retain their existing opaque
 *  SDK-compatible shape. */
export function parseUserContent(
  content: unknown[],
  version: number,
  sessionId: string,
  path: string,
): unknown[] {
  const parseFile = (block: JsonObject): NativeFileBlock => {
    if (version === NATIVE_SESSION_LOG_VERSION) {
      corrupt(sessionId, path, 'v1 user event cannot contain a structured file block')
    }
    return parseNativeFileBlock(block, sessionId, path)
  }
  const rejectDeeperFiles = (blocks: unknown[]): void => {
    for (const block of blocks) {
      if (!isObject(block)) continue
      if (block.type === 'file') {
        corrupt(sessionId, path, 'native file block exceeds the supported tool_result depth')
      }
      if (block.type === 'tool_result' && Array.isArray(block.content)) rejectDeeperFiles(block.content)
    }
  }
  const parseToolResultBlock = (block: unknown): unknown => {
    if (!isObject(block)) return block
    if (block.type === 'file') return parseFile(block)
    if (block.type === 'tool_result' && Array.isArray(block.content)) rejectDeeperFiles(block.content)
    return block
  }
  const parseDirectBlock = (block: unknown): unknown => {
    if (!isObject(block)) return block
    if (block.type === 'file') return parseFile(block)
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      return { ...block, content: block.content.map(parseToolResultBlock) }
    }
    return block
  }
  return content.map(parseDirectBlock)
}

export function parseAttachmentCatalog(
  raw: JsonObject,
  seq: number,
  version: number,
  sessionId: string,
  path: string,
): NativeAttachmentCatalogEvent {
  if (version === NATIVE_SESSION_LOG_VERSION) {
    corrupt(sessionId, path, 'v1 log cannot contain a session/attachments event')
  }
  requireKnownKeys(raw, ATTACHMENT_CATALOG_KEYS, 'session/attachments event', sessionId, path)
  if (!Array.isArray(raw.attachments)) {
    corrupt(sessionId, path, 'session/attachments event attachments must be an array')
  }
  return {
    seq,
    type: 'session/attachments',
    attachments: raw.attachments.map((attachment) => parseNativeAttachment(attachment, sessionId, path)),
    timestamp: requireNonEmptyString(raw, 'timestamp', sessionId, path),
  }
}

export function parseAgentToolProfile(
  raw: unknown,
  sessionId: string,
  path: string,
): SessionToolProfile {
  if (!isObject(raw)) corrupt(sessionId, path, 'session/agent event base.toolProfile must be an object')
  requireKnownKeys(raw, TOOL_PROFILE_KEYS, 'session/agent event base.toolProfile', sessionId, path)
  const profile: SessionToolProfile = {}
  for (const field of ['tools', 'allowedTools', 'disallowedTools'] as const) {
    if (raw[field] !== undefined) {
      profile[field] = requireSnapshotStringArray(
        raw[field],
        `session/agent event base.toolProfile.${field}`,
        sessionId,
        path,
        false,
      )
    }
  }
  if (raw.toolAliases !== undefined) {
    if (!isObject(raw.toolAliases) || Object.values(raw.toolAliases).some((value) => typeof value !== 'string')) {
      corrupt(sessionId, path, 'session/agent event base.toolProfile.toolAliases must map strings to strings')
    }
    profile.toolAliases = { ...raw.toolAliases } as Record<string, string>
  }
  if (raw.toolConfig !== undefined) {
    if (!isObject(raw.toolConfig)) {
      corrupt(sessionId, path, 'session/agent event base.toolProfile.toolConfig must be an object')
    }
    profile.toolConfig = { ...raw.toolConfig }
  }
  return profile
}

export function parseAgentBase(raw: unknown, sessionId: string, path: string): NativeAgentBase {
  if (!isObject(raw)) corrupt(sessionId, path, 'session/agent event base must be an object')
  requireKnownKeys(raw, AGENT_BASE_KEYS, 'session/agent event base', sessionId, path)
  const base: NativeAgentBase = {
    model: requireSnapshotString(raw, 'model', 'session/agent event base', sessionId, path),
    permissionMode: requireSnapshotString(raw, 'permissionMode', 'session/agent event base', sessionId, path),
  }
  if (raw.effortLevel !== undefined) {
    base.effortLevel = requireSnapshotString(raw, 'effortLevel', 'session/agent event base', sessionId, path)
  }
  if (raw.skillPolicy !== undefined) {
    base.skillPolicy = raw.skillPolicy === 'all'
      ? 'all'
      : requireSnapshotStringArray(raw.skillPolicy, 'session/agent event base.skillPolicy', sessionId, path)
  }
  if (raw.toolProfile !== undefined) base.toolProfile = parseAgentToolProfile(raw.toolProfile, sessionId, path)
  return base
}

/** Strict counterpart of the store's request-time coercion: persisted snapshots
 *  must not lose malformed enum values or unknown fields on the way back in. */
export function parseAgentDefinitionSnapshot(
  raw: unknown,
  sessionId: string,
  path: string,
): StoredAgentDefinition {
  if (!isObject(raw)) corrupt(sessionId, path, 'session/agent event definition must be an object')
  requireKnownKeys(raw, AGENT_DEFINITION_KEYS, 'session/agent event definition', sessionId, path)
  for (const field of ['name', 'description', 'prompt'] as const) {
    requireSnapshotString(raw, field, 'session/agent event definition', sessionId, path)
  }
  if (typeof raw.enabled !== 'boolean') {
    corrupt(sessionId, path, 'session/agent event definition.enabled must be a boolean')
  }
  for (const field of ['createdAt', 'updatedAt'] as const) {
    if (typeof raw[field] !== 'number' || !Number.isFinite(raw[field])) {
      corrupt(sessionId, path, `session/agent event definition.${field} must be a finite number`)
    }
  }
  for (const field of [
    'model',
    'initialPrompt',
    'observer',
    'observerMessage',
    'criticalSystemReminder_EXPERIMENTAL',
  ] as const) {
    if (raw[field] !== undefined) {
      requireSnapshotString(raw, field, 'session/agent event definition', sessionId, path)
    }
  }
  for (const field of ['tools', 'disallowedTools', 'mcpServers', 'skills'] as const) {
    if (raw[field] !== undefined) {
      requireSnapshotStringArray(raw[field], `session/agent event definition.${field}`, sessionId, path)
    }
  }
  if (raw.memory !== undefined && !AGENT_MEMORY_VALUES.includes(raw.memory as string)) {
    corrupt(sessionId, path, 'session/agent event definition.memory is invalid')
  }
  if (raw.effort !== undefined) {
    const valid = typeof raw.effort === 'number'
      ? Number.isFinite(raw.effort)
      : typeof raw.effort === 'string' && isValidEffortId(raw.effort)
    if (!valid) corrupt(sessionId, path, 'session/agent event definition.effort is invalid')
  }
  if (raw.permissionMode !== undefined && !isSdkAgentPermissionMode(raw.permissionMode)) {
    corrupt(sessionId, path, 'session/agent event definition.permissionMode is invalid')
  }
  if (raw.maxTurns !== undefined && (typeof raw.maxTurns !== 'number' || !Number.isFinite(raw.maxTurns))) {
    corrupt(sessionId, path, 'session/agent event definition.maxTurns must be a finite number')
  }
  for (const field of ['background', 'omitClaudeMd'] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') {
      corrupt(sessionId, path, `session/agent event definition.${field} must be a boolean`)
    }
  }
  return { ...raw } as unknown as StoredAgentDefinition
}

export function parseDescriptorProfile(
  raw: unknown,
  sessionId: string,
  path: string,
): NativeAgentProfile {
  if (!isObject(raw)) corrupt(sessionId, path, 'subagent/descriptor event profile must be an object or null')
  requireKnownKeys(raw, AGENT_PROFILE_KEYS, 'subagent/descriptor event profile', sessionId, path)
  const profile: NativeAgentProfile = {
    name: raw.name === null
      ? null
      : requireSnapshotString(raw, 'name', 'subagent/descriptor event profile', sessionId, path),
  }
  for (const field of ['instruction', 'model'] as const) {
    if (raw[field] !== undefined) {
      profile[field] = requireSnapshotString(raw, field, 'subagent/descriptor event profile', sessionId, path)
    }
  }
  for (const field of ['tools', 'disallowedTools', 'mcpServers', 'skills'] as const) {
    if (raw[field] !== undefined) {
      profile[field] = requireSnapshotStringArray(
        raw[field],
        `subagent/descriptor event profile.${field}`,
        sessionId,
        path,
      )
    }
  }
  if (raw.permissionMode !== undefined) {
    if (!isSdkAgentPermissionMode(raw.permissionMode)) {
      corrupt(sessionId, path, 'subagent/descriptor event profile.permissionMode is invalid')
    }
    profile.permissionMode = raw.permissionMode
  }
  if (raw.maxTurns !== undefined) {
    if (!isValidNativeMaxTurns(raw.maxTurns)) {
      corrupt(sessionId, path, 'subagent/descriptor event profile.maxTurns must be a positive integer')
    }
    profile.maxTurns = raw.maxTurns
  }
  if (raw.effort !== undefined) {
    if (typeof raw.effort !== 'string' || !isValidEffortId(raw.effort)) {
      corrupt(sessionId, path, 'subagent/descriptor event profile.effort is invalid')
    }
    profile.effort = raw.effort as NativeAgentProfile['effort']
  }
  return profile
}

export function parseSubagentDescriptor(
  raw: JsonObject,
  seq: number,
  sessionId: string,
  path: string,
): NativeSubagentDescriptorEvent {
  requireKnownKeys(raw, SUBAGENT_DESCRIPTOR_KEYS, 'subagent/descriptor event', sessionId, path)
  if (raw.kind !== 'agent' && raw.kind !== 'skill') {
    corrupt(sessionId, path, 'subagent/descriptor event kind must be agent or skill')
  }
  if (typeof raw.toolName !== 'string' || !SUBAGENT_TOOL_NAMES.includes(raw.toolName)) {
    corrupt(sessionId, path, 'subagent/descriptor event toolName is invalid')
  }
  if (typeof raw.depth !== 'number' || !Number.isInteger(raw.depth) || raw.depth < 1) {
    corrupt(sessionId, path, 'subagent/descriptor event depth must be a positive integer')
  }
  const parentToolUseId = raw.parentToolUseId
  if (parentToolUseId !== null && (typeof parentToolUseId !== 'string' || parentToolUseId.length === 0)) {
    corrupt(sessionId, path, 'subagent/descriptor event parentToolUseId must be a non-empty string or null')
  }
  return {
    seq,
    type: 'subagent/descriptor',
    toolUseId: requireNonEmptyString(raw, 'toolUseId', sessionId, path),
    parentToolUseId,
    kind: raw.kind,
    toolName: raw.toolName as NativeSubagentDescriptorEvent['toolName'],
    label: requireNonEmptyString(raw, 'label', sessionId, path),
    depth: raw.depth,
    profile: raw.profile === null ? null : parseDescriptorProfile(raw.profile, sessionId, path),
    timestamp: requireNonEmptyString(raw, 'timestamp', sessionId, path),
  }
}

export function parseDroppedAgent(
  raw: unknown,
  sessionId: string,
  path: string,
): NonNullable<NativeAgentSelectionEvent['droppedAgent']> {
  if (!isObject(raw)) corrupt(sessionId, path, 'session/agent event droppedAgent must be an object')
  requireKnownKeys(raw, new Set(['name', 'unsupportedFields']), 'session/agent event droppedAgent', sessionId, path)
  const name = requireSnapshotString(raw, 'name', 'session/agent event droppedAgent', sessionId, path)
  const unsupportedFields = requireSnapshotStringArray(
    raw.unsupportedFields,
    'session/agent event droppedAgent.unsupportedFields',
    sessionId,
    path,
  )
  if (unsupportedFields.length === 0) {
    corrupt(sessionId, path, 'session/agent event droppedAgent.unsupportedFields must not be empty')
  }
  return { name, unsupportedFields }
}

export function parseAgentSelection(
  raw: JsonObject,
  seq: number,
  sessionId: string,
  path: string,
): NativeAgentSelectionEvent {
  requireKnownKeys(raw, AGENT_EVENT_KEYS, 'session/agent event', sessionId, path)
  const name = raw.name
  if (name !== null && (typeof name !== 'string' || name.trim().length === 0)) {
    corrupt(sessionId, path, 'session/agent event name must be a non-empty string or null')
  }
  if (name === null && raw.definition !== undefined) {
    corrupt(sessionId, path, 'session/agent event with name null must not carry a definition')
  }
  let definition: StoredAgentDefinition | undefined
  if (name !== null) {
    if (raw.definition === undefined) {
      corrupt(sessionId, path, 'session/agent event with a name requires a definition')
    }
    definition = parseAgentDefinitionSnapshot(raw.definition, sessionId, path)
    if (definition.name !== name) {
      corrupt(sessionId, path, 'session/agent event definition.name must match name')
    }
  }
  let droppedAgent: NativeAgentSelectionEvent['droppedAgent']
  if (raw.droppedAgent !== undefined) {
    if (name !== null) corrupt(sessionId, path, 'session/agent event droppedAgent requires name null')
    droppedAgent = parseDroppedAgent(raw.droppedAgent, sessionId, path)
  }
  return {
    seq,
    type: 'session/agent',
    name,
    ...(definition === undefined ? {} : { definition }),
    base: parseAgentBase(raw.base, sessionId, path),
    ...(droppedAgent === undefined ? {} : { droppedAgent }),
    timestamp: requireNonEmptyString(raw, 'timestamp', sessionId, path),
  }
}

