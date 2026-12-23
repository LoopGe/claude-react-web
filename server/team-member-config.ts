// Pure resolution/validation of a teammate's spawn composition (`team_spawn`
// overrides). Lives outside SessionManager so the precedence and validation
// rules can be unit-tested without a live host.
//
// Precedence (no runtime `extends` chain — a personal agent preset is copied
// wholesale, matching the rest of the app):
//   1. A field the selected agent preset pins wins at runtime (native applies
//      `currentProfile?.x ?? baseX`), so an explicit override of that same
//      field is rejected instead of silently ignored.
//   2. An explicit `team_spawn` override sets the member's base session config.
//   3. Anything unspecified inherits the lead session.

import {
  agentUnusableReason,
  type AgentDefinitionLookup,
  type StoredAgentDefinition,
} from '../shared/agent-definitions.js'
import {
  isValidEffortId,
  resolveModelCapabilities,
  type ReasoningEffortId,
} from '../shared/model-capability.js'
import {
  presetForMode,
  type PermissionPresetId,
  type SdkAgentPermissionMode,
} from '../shared/permission-modes.js'
import {
  isTeamMemberPermissionMode,
  TEAM_MEMBER_PERMISSION_MODES,
  type TeamMemberComposition,
  type TeamMemberPermissionMode,
} from '../shared/team.js'
import type { ProviderProfile } from '../shared/profile.js'
import { TeamError } from './team-error.js'

/** The slice of a stored personal agent preset the resolver reads. */
export type TeamMemberAgentDefinitionLike = Pick<
  StoredAgentDefinition,
  'enabled' | 'model' | 'effort' | 'permissionMode'
>

export interface TeamMemberAgentLookup extends AgentDefinitionLookup {
  get(name: string): TeamMemberAgentDefinitionLike | undefined
}

export interface TeamMemberConfigLead {
  model?: string
  effortLevel?: ReasoningEffortId
  permissionMode?: SdkAgentPermissionMode
  /** The lead's inherited start-as agent (already drop-guarded for
   *  deleted/disabled definitions by the caller), or undefined. */
  agent?: string
}

export interface TeamMemberSpawnConfigContext {
  profile: Pick<ProviderProfile, 'modelList' | 'modelCapabilities'>
  agentStore?: TeamMemberAgentLookup
  lead: TeamMemberConfigLead
}

export interface ResolvedTeamMemberSpawnConfig {
  /** Base session options to hand to the spawn (undefined = inherit). */
  model?: string
  effortLevel?: ReasoningEffortId
  permissionMode?: SdkAgentPermissionMode
  agent?: string
  /** What will actually run once the selected agent preset's pins apply. */
  effective: {
    model?: string
    effortLevel?: ReasoningEffortId
    permissionMode?: SdkAgentPermissionMode
  }
}

const PRESET_RANK: Readonly<Record<PermissionPresetId, number>> = {
  ask: 0,
  auto: 1,
  bypass: 2,
}

function invalid(message: string): never {
  throw new TeamError('TEAM_MEMBER_CONFIG_INVALID', message, 400)
}

function nonEmptyString(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') invalid(`${label} must be a non-empty string`)
  return raw.trim()
}

/**
 * Resolve + validate `team_spawn` composition overrides against the lead's
 * effective configuration, the lead profile's model list/capabilities, and
 * the personal agent preset store. Throws TeamError('TEAM_MEMBER_CONFIG_INVALID')
 * before any session or worktree is created.
 */
export function resolveTeamMemberSpawnConfig(
  input: TeamMemberComposition,
  ctx: TeamMemberSpawnConfigContext,
): ResolvedTeamMemberSpawnConfig {
  // ── agent preset selection ──────────────────────────────────────────
  let selectedAgent: string | undefined
  if (input.agent === undefined) {
    selectedAgent = ctx.lead.agent
  } else if (input.agent === null) {
    selectedAgent = undefined
  } else {
    const name = nonEmptyString(input.agent, 'agent')
    const reason = agentUnusableReason(ctx.agentStore, name)
    if (reason) invalid(reason)
    selectedAgent = name
  }
  const def = selectedAgent !== undefined ? ctx.agentStore?.get(selectedAgent) : undefined

  // ── model override ──────────────────────────────────────────────────
  let explicitModel: string | undefined
  if (input.model !== undefined) {
    explicitModel = nonEmptyString(input.model, 'model')
    if (def?.model !== undefined) {
      invalid(`agent "${selectedAgent}" pins model "${def.model}"; omit model or use an agent preset without a model pin`)
    }
    const modelList = ctx.profile.modelList
    if (modelList.length > 0 && !modelList.includes(explicitModel)) {
      invalid(
        `model override "${explicitModel}" is not one of this session's available models (${modelList.join(', ')}). Omit model to inherit the lead's model.`,
      )
    }
  }

  // ── effort override ─────────────────────────────────────────────────
  let explicitEffort: ReasoningEffortId | undefined
  if (input.effort !== undefined) {
    if (input.effort !== null) {
      if (typeof input.effort !== 'string' || !isValidEffortId(input.effort)) {
        invalid('effort must be a valid reasoning level id')
      }
      explicitEffort = input.effort
    }
    if (typeof def?.effort === 'string') {
      invalid(`agent "${selectedAgent}" pins effort "${def.effort}"; omit effort or use an agent preset without an effort pin`)
    }
  }

  // ── permission mode override ────────────────────────────────────────
  let explicitPermissionMode: TeamMemberPermissionMode | undefined
  if (input.permissionMode !== undefined) {
    if (!isTeamMemberPermissionMode(input.permissionMode)) {
      invalid(`permissionMode must be one of ${TEAM_MEMBER_PERMISSION_MODES.join(', ')}`)
    }
    if (def?.permissionMode !== undefined) {
      invalid(
        `agent "${selectedAgent}" pins permissionMode "${def.permissionMode}"; omit permissionMode or use an agent preset without a permissionMode pin`,
      )
    }
    const leadMode = ctx.lead.permissionMode ?? 'default'
    if (PRESET_RANK[presetForMode(input.permissionMode)] > PRESET_RANK[presetForMode(leadMode)]) {
      invalid("teammate permission mode cannot be broader than the lead's (ask < auto < bypass)")
    }
    explicitPermissionMode = input.permissionMode
  }

  // ── effective model / effort ────────────────────────────────────────
  const profileDefault = ctx.profile.modelList[0]
  const leadEffectiveModel = ctx.lead.model ?? (profileDefault || undefined)
  const baseModel = explicitModel ?? leadEffectiveModel
  const effectiveModel = def?.model ?? baseModel

  let baseEffort: ReasoningEffortId | undefined
  if (input.effort !== undefined) {
    baseEffort = explicitEffort
  } else if (effectiveModel !== leadEffectiveModel) {
    // A model change drops the lead's explicit level so the target model's
    // default applies (same rule as switching a session's model).
    baseEffort = undefined
  } else {
    baseEffort = ctx.lead.effortLevel
  }
  const defEffort = typeof def?.effort === 'string' ? def.effort : undefined
  const effectiveEffort = defEffort ?? baseEffort
  if (effectiveEffort !== undefined) {
    if (!isValidEffortId(effectiveEffort)) invalid('effort must be a valid reasoning level id')
    const offered = resolveModelCapabilities(ctx.profile, effectiveModel).reasoning.efforts
    if (!offered.some((option) => option.id === effectiveEffort)) {
      invalid(`model ${effectiveModel ?? '(default)'} does not offer reasoning level ${effectiveEffort}`)
    }
  }

  // ── effective permission mode ───────────────────────────────────────
  const basePermissionMode = explicitPermissionMode ?? ctx.lead.permissionMode
  const effectivePermissionMode = def?.permissionMode ?? basePermissionMode

  return {
    model: baseModel,
    effortLevel: baseEffort,
    permissionMode: basePermissionMode,
    agent: selectedAgent,
    effective: {
      model: effectiveModel,
      effortLevel: effectiveEffort,
      permissionMode: effectivePermissionMode,
    },
  }
}
