import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { DirectoryPicker } from '../DirectoryPicker'
import { HoverHint } from '../HoverHint'
import { ProjectPicker } from './ProjectPicker'
import { FieldPicker } from '../FieldPicker'
import type { FieldPickerOption } from '../FieldPicker'
import { IconX, IconPencil } from '../icons/ToolIcons'
import { PermissionModeIcon, permissionModeLabel, permissionPresetDescription } from '../permission-mode-display'
import {
  DEFAULT_NEW_SESSION_PERMISSION_MODE,
  PERMISSION_PRESETS,
  canonicalModeForPreset,
  presetForMode,
} from '../../../shared/permission-modes'
import { api } from '../../hooks/useApi'
import { useRecentCwds, useRecentModels } from '../../hooks/useRecentItems'
import type { McpServerConfigMeta, NewSessionForm, PermissionMode, SessionGroup } from '../../types'
import type { ResolvedPreset } from '../../../shared/agent-preset'
import { parseTaskBudgetInput } from '../../../shared/session-info'
import { EFFORT_LEVELS } from '../../types'
import { useExitPresence } from '../../hooks/useExitPresence'
import { useT } from '../../i18n/useT'
import { usePresets } from '../../hooks/usePresets'
import { formatError } from '../../utils/format-error'
import { useAutoHeightTransition } from '../../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../../utils/capped-height-measure'
import { useOverlayScrollbar } from '../../hooks/useOverlayScrollbar'
import { useMergedRef } from '../../utils/mergedRef'
import { Overlay } from '../Overlay'

// McpInstaller is only opened when the user clicks "Add MCP" from inside
// this dialog. Lazy-load to keep NewSessionDialog itself lean.
const McpInstaller = lazy(() =>
  import('../McpInstaller').then((m) => ({ default: m.McpInstaller })),
)
import { ONE_M_CONTEXT_BETA } from '../../constants/contextSteps'
import { NEW_SESSION_AUTO_COMPACT_WINDOW_KEY } from '../../constants/recentKeys'
import { clamp } from '../../utils/clamp'
import { groupNameIssue } from '../../utils/group-name'
import { groupSizeLabel } from '../../utils/group-active'

/** The create-dialog controls a preset composition can write. */
interface PresetFieldSnapshot {
  model: string
  permissionMode: PermissionMode
  effort: string
  enabledMcpServers: Set<string>
  enabledPlugins: Set<string>
  firstPartyDiffs: Record<string, boolean>
}

/** Values each control was set to by the current preset, plus the user's
 *  choice before the preset. Cleared whenever the preset changes. */
interface PresetPrefills {
  scalar: Map<'model' | 'permissionMode' | 'effort', { before: string; after: string }>
  mcp: { before: Set<string>; after: Set<string> } | null
  plugins: { before: Set<string>; after: Set<string> } | null
  /** `names`/`values` are the preset's absolute map (the keys the server will
   *  otherwise re-apply); `before`/`after` are the dialog's diffs around it. */
  firstParty: {
    before: Record<string, boolean>
    after: Record<string, boolean>
    names: string[]
    values: Record<string, boolean>
  } | null
}

function emptyPresetPrefills(): PresetPrefills {
  return { scalar: new Map(), mcp: null, plugins: null, firstParty: null }
}

function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

function sameFlags(a: Record<string, boolean>, b: Record<string, boolean>): boolean {
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

/** `composition.toolServers` is an absolute per-session map; the dialog
 *  submits diffs against the global defaults (absent key = inherit). Keys the
 *  preset names replace the user's untouched pre-selection so the preset's
 *  value wins; unrelated manual diffs survive. */
function firstPartyDiffsFor(
  current: Record<string, boolean>,
  resolved: Record<string, boolean>,
  defaults: Record<string, { enabled: boolean }> | undefined,
): Record<string, boolean> {
  const next = { ...current }
  for (const [name, enabled] of Object.entries(resolved)) {
    if (defaults?.[name]?.enabled === enabled) delete next[name]
    else next[name] = enabled
  }
  return next
}

/** The form seeds its state (group pre-target, cwd, model, …) on MOUNT and
 *  does not reset on an `open` rising edge. A host that keeps the component
 *  mounted across close/reopen (e.g. through an exit animation) MUST remount
 *  it per open — SessionList does this with a per-open `key` — or a rapid
 *  reopen leaks the previous open's form state. */
export interface NewSessionDialogProps {
  open?: boolean
  defaults: { cwd?: string; model?: string }
  /** Overrides defaults.cwd when set. Used by the drag-to-new-session
   *  shortcut, which wants to prefill with the dropped folder rather
   *  than the server-configured default. */
  initialCwd?: string
  onSubmit: (form: NewSessionForm) => void
  onCancel: () => void
  /** Available groups for the group selector. May be empty. */
  groups: SessionGroup[]
  /** Server-configured model list (from /api/config). Shown first in the
   *  Model FieldPicker menu so the user always has a baseline. */
  serverModels?: string[]
  /** Pre-select this group in the "Add to group" picker. The sidebar's
   *  `activeGroupId` is threaded through so opening the dialog while a
   *  group is active keeps the user's mental model: "this is the group I
   *  was just looking at, so the new session goes here." Empty string
   *  means "no preselected group". */
  initialGroupId?: string
  /** Max sessions per group. */
  maxGroupSize: number
  /** Global first-party tool defaults (server config map, name → {enabled}).
   *  One checkbox row per entry; the initial checked state is the entry's
   *  `enabled` value. Omitted / empty map → the cluster is hidden. */
  firstPartyTools?: Record<string, { enabled: boolean }>
}

export function NewSessionDialog({ open = true, defaults, initialCwd, onSubmit, onCancel, groups, serverModels, initialGroupId, maxGroupSize, firstPartyTools }: NewSessionDialogProps) {
  // Per-instance prefix for label↔control id linkage. useId keeps the
  // dialog's ids document-unique even if it ever mounts more than once.
  const uid = useId()
  const tRuntime = useT('runtime')
  const tCommon = useT('common')
  const t = useT('nav')
  // Declared before `cwd` so its lazy initializer can prefer the most recent
  // project: the last-used directory is the dialog's de facto default, with
  // the drag-and-drop prefill and the server-provided defaults.cwd as
  // fallbacks. useLocalStorage reads synchronously, so the first render
  // already sees the stored list.
  const { recents: recentCwds, rememberNow: rememberCwd, forget: forgetCwd } = useRecentCwds()
  const [cwd, setCwd] = useState<string>(initialCwd ?? recentCwds[0] ?? defaults.cwd ?? '')
  // Opt-in worktree isolation — off by default; only sent when checked.
  const [isolate, setIsolate] = useState(false)
  // Native is the only provider, so the create payload omits `provider` and
  // the server's effective default (native) governs — same as the sidebar's
  // default-session path. Plugins (agent extensions) and plugin-skill
  // discovery are functional on native, so the plugin picker is never locked.
  const [model, setModel] = useState<string>(defaults.model ?? '')
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(DEFAULT_NEW_SESSION_PERMISSION_MODE)
  const [systemPrompt, setSystemPrompt] = useState('')
  const [title, setTitle] = useState('')
  // Seed the group picker with the pre-targeted group (if any) BUT only when
  // it still has capacity — landing the new session into a group that
  // would immediately silently fail is worse than starting on "(none)".
  // Mount-only is correct: SessionList remounts the dialog on every open
  // (per-open key), so a reopen never reuses a stale pick.
  const [groupId, setGroupId] = useState<string>(() => {
    if (!initialGroupId) return ''
    const g = groups.find((x) => x.id === initialGroupId)
    if (!g) return ''
    if (g.sessionIds.length >= maxGroupSize) return ''
    return initialGroupId
  })
  /** Pending inline group creation (the "Create group «name»" row). Mutually
   *  exclusive with `groupId` — picking either clears the other. Submitted as
   *  `newGroupName`; App mints the group when the create POST lands, so
   *  cancelling the dialog leaves nothing behind. */
  const [newGroupName, setNewGroupName] = useState('')
  const [showPicker, setShowPicker] = useState(false)
  const pickerPresence = useExitPresence(showPicker)
  // Guards against double-submit: the parent unmounts this dialog on
  // success, but a slow create call would otherwise let an impatient
  // user click "Create" twice and spawn duplicate sessions.
  const [submitting, setSubmitting] = useState(false)

  // Advanced options
  const [effort, setEffort] = useState('')
  const [thinkingMode, setThinkingMode] = useState('')
  const [thinkingBudget, setThinkingBudget] = useState('')
  const [additionalDirs, setAdditionalDirs] = useState('')
  const [fallbackModel, setFallbackModel] = useState('')
  const [maxTurns, setMaxTurns] = useState('')
  const [taskBudget, setTaskBudget] = useState('')
  // Auto-compact window (official token semantics). Seeded from the last
  // choice; written synchronously at submit because the dialog unmounts on
  // the same tick (see the rememberNow note above).
  const [autoCompactWindow, setAutoCompactWindow] = useState(() => {
    try {
      return window.localStorage.getItem(NEW_SESSION_AUTO_COMPACT_WINDOW_KEY) ?? ''
    } catch {
      return ''
    }
  })
  const [allowedToolsStr, setAllowedToolsStr] = useState('')
  const [disallowedToolsStr, setDisallowedToolsStr] = useState('')
  const [toolsStr, setToolsStr] = useState('')
  const [mcpServersJson, setMcpServersJson] = useState('')
  // Custom env vars — key-value rows
  const [envRows, setEnvRows] = useState<Array<{ id: string; key: string; value: string }>>([])

  // Global MCP server config state
  const [globalMcpServers, setGlobalMcpServers] = useState<McpServerConfigMeta[]>([])
  const [enabledMcpServers, setEnabledMcpServers] = useState<Set<string>>(new Set())

  // Plugin picker state
  const [enabledPlugins, setEnabledPlugins] = useState<Set<string>>(new Set())
  const [allPluginKeys, setAllPluginKeys] = useState<string[]>([])
  const [showMcpInstaller, setShowMcpInstaller] = useState(false)
  const [mcpInstallerEdit, setMcpInstallerEdit] = useState<McpServerConfigMeta | undefined>(undefined)
  const mcpInstallerPresence = useExitPresence(showMcpInstaller)

  // First-party tool checkboxes. The state holds ONLY entries diverging from
  // the global default (`firstPartyDiffs[name] ?? default.enabled` is the
  // checked state; toggling back to the default deletes the entry), so submit
  // can pass the map verbatim — absent key = inherit global, per the server's
  // per-server override model.
  const [firstPartyDiffs, setFirstPartyDiffs] = useState<Record<string, boolean>>({})

  // YAML agent presets. The dropdown lists only enabled, error-free presets —
  // the server 400s on unknown/disabled/invalid names, so showing a broken one
  // would dead-end the create.
  const { presets } = usePresets()
  const selectablePresets = presets.filter(
    (p) => p.enabled && !p.diagnostics.some((d) => d.severity === 'error'),
  )
  const [selectedPreset, setSelectedPreset] = useState('')
  const [presetError, setPresetError] = useState<string | null>(null)
  // The resolved composition is applied asynchronously. Creating meanwhile
  // would submit the dialog's all-selected MCP/plugin defaults, and the
  // server's body-wins rule would use those instead of the preset's
  // composition — so Create waits for the resolution (or its failure).
  const [presetResolving, setPresetResolving] = useState(false)

  /** Values each control was set to by the current preset, plus the user's
   *  prior choice. Reverted on preset change ONLY while the control still
   *  holds the preset's value — a later manual pick wins and must not be
   *  clobbered. Revert restores `before` (the user's pick), not the defaults. */
  const presetPrefillsRef = useRef<PresetPrefills>(emptyPresetPrefills())
  const presetRequestRef = useRef<{ name: string; controller: AbortController } | null>(null)
  // Latest committed control values, read by the async resolution so the
  // "did the user edit while we were fetching?" check sees current state
  // rather than the render that started the request.
  const latestPresetValuesRef = useRef<PresetFieldSnapshot | null>(null)
  useEffect(() => {
    latestPresetValuesRef.current = {
      model,
      permissionMode,
      effort,
      enabledMcpServers,
      enabledPlugins,
      firstPartyDiffs,
    }
  })

  /** Restore every control the preset prefilled, but only where it still
   *  holds the preset's value. Returns the post-revert values so a replacing
   *  preset records the user's original choice (not the old preset's) as its
   *  `before`. */
  const revertPresetPrefills = (): PresetFieldSnapshot => {
    const prefills = presetPrefillsRef.current
    const next: PresetFieldSnapshot = {
      model,
      permissionMode,
      effort,
      enabledMcpServers,
      enabledPlugins,
      firstPartyDiffs,
    }
    const modelPrefill = prefills.scalar.get('model')
    if (modelPrefill && modelPrefill.after === next.model) next.model = modelPrefill.before
    const permPrefill = prefills.scalar.get('permissionMode')
    if (permPrefill && permPrefill.after === next.permissionMode) {
      next.permissionMode = permPrefill.before as PermissionMode
    }
    const effortPrefill = prefills.scalar.get('effort')
    if (effortPrefill && effortPrefill.after === next.effort) next.effort = effortPrefill.before
    if (prefills.mcp && sameMembers(next.enabledMcpServers, prefills.mcp.after)) {
      next.enabledMcpServers = prefills.mcp.before
    }
    if (prefills.plugins && sameMembers(next.enabledPlugins, prefills.plugins.after)) {
      next.enabledPlugins = prefills.plugins.before
    }
    if (prefills.firstParty) {
      // Per-key: only rows still holding the preset's effective value revert;
      // a manual edit wins. Diffs outside the preset's keys are preserved.
      const nextDiffs = { ...next.firstPartyDiffs }
      for (const name of prefills.firstParty.names) {
        const current =
          nextDiffs[name] ?? firstPartyTools?.[name]?.enabled ?? prefills.firstParty.values[name]
        if (current !== prefills.firstParty.values[name]) continue
        if (Object.prototype.hasOwnProperty.call(prefills.firstParty.before, name)) {
          nextDiffs[name] = prefills.firstParty.before[name]
        } else {
          delete nextDiffs[name]
        }
      }
      if (!sameFlags(nextDiffs, next.firstPartyDiffs)) next.firstPartyDiffs = nextDiffs
    }

    if (next.model !== model) setModel(next.model)
    if (next.permissionMode !== permissionMode) setPermissionMode(next.permissionMode)
    if (next.effort !== effort) setEffort(next.effort)
    if (next.enabledMcpServers !== enabledMcpServers) setEnabledMcpServers(next.enabledMcpServers)
    if (next.enabledPlugins !== enabledPlugins) setEnabledPlugins(next.enabledPlugins)
    if (next.firstPartyDiffs !== firstPartyDiffs) setFirstPartyDiffs(next.firstPartyDiffs)

    presetPrefillsRef.current = emptyPresetPrefills()
    return next
  }

  /** Write the resolved composition into the dialog controls. Scalar fields
   *  are skipped when the user changed them after the pick; the MCP/plugin
   *  selections always apply because the mount fetches that seed the dialog
   *  defaults can land mid-flight — sending those defaults instead of the
   *  preset's selection is the regression this guards. */
  const applyResolvedPreset = (preset: ResolvedPreset, snapshot: PresetFieldSnapshot) => {
    const latest = latestPresetValuesRef.current ?? snapshot
    const prefills = presetPrefillsRef.current
    const def = preset.definition
    if (def.model && latest.model === snapshot.model) {
      prefills.scalar.set('model', { before: snapshot.model, after: def.model })
      setModel(def.model)
    }
    if (def.permissionMode && latest.permissionMode === snapshot.permissionMode) {
      const mode = canonicalModeForPreset(presetForMode(def.permissionMode))
      prefills.scalar.set('permissionMode', { before: snapshot.permissionMode, after: mode })
      setPermissionMode(mode)
    }
    if (def.effort != null && latest.effort === snapshot.effort) {
      const value = String(def.effort)
      prefills.scalar.set('effort', { before: snapshot.effort, after: value })
      setEffort(value)
    }
    const session = preset.session
    if (session.enabledMcpServers !== undefined) {
      const after = new Set(session.enabledMcpServers)
      prefills.mcp = { before: latest.enabledMcpServers, after }
      setEnabledMcpServers(after)
    }
    if (session.enabledPlugins !== undefined) {
      const after = new Set(session.enabledPlugins)
      prefills.plugins = { before: latest.enabledPlugins, after }
      setEnabledPlugins(after)
    }
    if (session.firstPartyTools !== undefined) {
      const after = firstPartyDiffsFor(latest.firstPartyDiffs, session.firstPartyTools, firstPartyTools)
      prefills.firstParty = {
        before: latest.firstPartyDiffs,
        after,
        names: Object.keys(session.firstPartyTools),
        values: { ...session.firstPartyTools },
      }
      setFirstPartyDiffs(after)
    }
  }

  /** Selecting a preset reverts the previous preset's prefills, then fetches
   *  the resolved composition. A stale response (replaced or cleared pick) is
   *  discarded; a failed resolution leaves the form untouched and shows a
   *  non-blocking error instead of selecting a preset the create would reject. */
  const handlePresetChange = (value: string) => {
    if (value === selectedPreset) return
    const snapshot = revertPresetPrefills()
    setSelectedPreset(value)
    setPresetError(null)
    presetRequestRef.current?.controller.abort()
    presetRequestRef.current = null
    if (!value) {
      setPresetResolving(false)
      return
    }
    const controller = new AbortController()
    presetRequestRef.current = { name: value, controller }
    setPresetResolving(true)
    api
      .get<{ preset: ResolvedPreset }>(`/presets/${encodeURIComponent(value)}/resolved`, {
        signal: controller.signal,
      })
      .then((r) => {
        if (controller.signal.aborted || presetRequestRef.current?.name !== value) return
        presetRequestRef.current = null
        setPresetResolving(false)
        applyResolvedPreset(r.preset, snapshot)
      })
      .catch((e) => {
        if (controller.signal.aborted) return
        presetRequestRef.current = null
        setPresetResolving(false)
        setSelectedPreset('')
        setPresetError(formatError(e))
      })
  }

  // Abort an in-flight resolution on unmount — its `.then` must not write
  // controls (or a stale error) into an unmounted dialog.
  useEffect(() => () => {
    presetRequestRef.current?.controller.abort()
    presetRequestRef.current = null
  }, [])

  // rememberNow writes synchronously to localStorage before returning — the
  // dialog unmounts on the same tick as submit() (the parent flips
  // showDialog=false), so a deferred persist (the useLocalStorage effect,
  // which fires after commit) would race the unmount and lose the write.
  // The adapter owns the MRU / cap / normalize logic; see useRecentItems.
  const { recents: recentModels, rememberNow: rememberModel, forget: forgetModel } = useRecentModels()

  // Model menu rows: "Default" (clears the pin so the server default wins),
  // then server models, then recents (forgettable), then the current value
  // when it isn't in either list (agent prefill / drag-in).
  const modelOptions: FieldPickerOption[] = useMemo(() => {
    const rows: FieldPickerOption[] = []
    rows.push({
      key: 'default',
      // Sub must NOT be a model id — FieldPicker filters on sub too, and a
      // model id here would make "Default" win the Enter key on a search
      // that was meant for that model.
      label: t('newSession.defaultModel'),
      sub: t('newSession.serverDefault'),
      selected: model === '',
      onSelect: () => setModel(''),
    })
    const seen = new Set<string>()
    const modelRows: FieldPickerOption[] = []
    const addModelRow = (m: string, extra: Partial<FieldPickerOption>) => {
      if (!m || seen.has(m)) return
      seen.add(m)
      modelRows.push({
        key: extra.key ?? `m:${m}`,
        label: m,
        heading: t('newSession.modelsHeading'),
        selected: model === m,
        onSelect: () => setModel(m),
        ...extra,
      })
    }
    for (const m of serverModels ?? []) addModelRow(m, { key: `srv:${m}` })
    for (const m of recentModels) {
      addModelRow(m, {
        key: `recent:${m}`,
        onForget: () => forgetModel(m),
        forgetLabel: t('newSession.forget', { model: m }),
      })
    }
    if (model && !seen.has(model)) {
      addModelRow(model, { key: `cur:${model}` })
    }
    if (modelRows.length > 0) rows.push(...modelRows)
    return rows
  }, [serverModels, recentModels, model, forgetModel, t])

  // Free-text model ids (proxy models the server list doesn't advertise) get
  // their own LAST row while typing — same contract as ModelPicker, so Enter
  // after a filter commits the matched option rather than the filter text.
  const modelCustomOption = useCallback((q: string): FieldPickerOption | null => {
    const raw = q.trim()
    if (!raw) return null
    const known =
      (serverModels ?? []).includes(raw) || recentModels.includes(raw) || raw === model
    if (known) return null
    return {
      key: 'custom',
      label: t('newSession.useModel', { model: raw }),
      sub: t('newSession.custom'),
      onSelect: () => {
        setModel(raw)
      },
    }
  }, [serverModels, recentModels, model, t])

  // Derived, not raw state: a group deleted while the dialog is open must not
  // show as selected on the trigger yet still submit. Submit reads this too.
  const activeGroup = groups.find((g) => g.id === groupId)

  const permissionOptions: FieldPickerOption[] = useMemo(
    () =>
      PERMISSION_PRESETS.map((preset) => ({
        key: preset.id,
        label: tCommon(preset.labelKey),
        sub: permissionPresetDescription(preset.mode, tCommon),
        icon: <PermissionModeIcon mode={preset.mode} size={18} />,
        selected: preset.id === presetForMode(permissionMode),
        onSelect: () => setPermissionMode(canonicalModeForPreset(preset.id)),
      })),
    [permissionMode, tCommon],
  )

  const groupOptions: FieldPickerOption[] = useMemo(() => {
    const rows: FieldPickerOption[] = [
      {
        key: '',
        label: t('newSession.noneUngrouped'),
        selected: !activeGroup && !newGroupName,
        onSelect: () => {
          setGroupId('')
          setNewGroupName('')
        },
      },
    ]
    // The pending pick shows as its own CHECKED row on reopen — the same
    // contract as the Model picker's current-value row. Its label also makes
    // FieldPicker's exact-label rule suppress the create row while the
    // pending name is re-typed.
    if (newGroupName) {
      rows.push({
        key: 'pending-new-group',
        label: newGroupName,
        sub: t('newSession.newGroup'),
        selected: true,
        onSelect: () => {
          setGroupId('')
          setNewGroupName(newGroupName)
        },
      })
    }
    rows.push(
      ...groups.map((g) => {
        const full = g.sessionIds.length >= maxGroupSize
        return {
          key: g.id,
          label: g.name,
          sub: full
            ? t('newSession.groupFull', { count: g.sessionIds.length, max: maxGroupSize })
            : Number.isFinite(maxGroupSize)
              ? t('newSession.groupCapacity', { count: g.sessionIds.length, max: maxGroupSize })
              // Unbounded groups (single-session view): the count alone.
              : groupSizeLabel(g.sessionIds.length, maxGroupSize),
          selected: groupId === g.id,
          onSelect: () => {
            setGroupId(g.id)
            setNewGroupName('')
          },
        }
      }),
    )
    return rows
  }, [groups, groupId, activeGroup, newGroupName, maxGroupSize, t])

  // Free-text group names (no matching group exists yet) get a trailing
  // "Create group «name»" row — the same contract as the Model picker's
  // custom row. FieldPicker's exact-label match already suppresses it when
  // the typed name equals an existing group; the pure-name check keeps it
  // from offering a row App's validator would deterministically reject
  // (over-length) — that pick would only fail after the session POST
  // landed, stranding the session ungrouped.
  const groupCustomOption = useCallback((q: string): FieldPickerOption | null => {
    const raw = q.trim()
    if (!raw) return null
    if (groupNameIssue(raw, tRuntime)) return null
    return {
      key: 'new-group',
      label: t('newSession.createGroup', { name: raw }),
      sub: t('newSession.newGroup'),
      onSelect: () => {
        setGroupId('')
        setNewGroupName(raw)
      },
    }
  }, [tRuntime, t])

  // Tiny static lists — left un-memoized on purpose so the React Compiler can
  // infer deps. Manual useMemo here made the compiler skip optimizing the
  // whole component (preserve-manual-memoization).
  const presetOptions: FieldPickerOption[] = [
    {
      key: '',
      label: t('newSession.none'),
      selected: selectedPreset === '',
      onSelect: () => handlePresetChange(''),
    },
    ...selectablePresets.map((p) => ({
      key: p.name,
      label: p.name,
      sub: p.description,
      selected: selectedPreset === p.name,
      onSelect: () => handlePresetChange(p.name),
    })),
  ]

  const effortOptions: FieldPickerOption[] = [
    {
      key: '',
      label: t('newSession.defaultOption'),
      selected: effort === '',
      onSelect: () => setEffort(''),
    },
    ...EFFORT_LEVELS.map((e) => ({
      key: e,
      label: e,
      selected: effort === e,
      onSelect: () => setEffort(e),
    })),
  ]

  const thinkingOptions: FieldPickerOption[] = [
    {
      key: '',
      label: t('newSession.defaultOption'),
      selected: thinkingMode === '',
      onSelect: () => setThinkingMode(''),
    },
    ...(['adaptive', 'enabled', 'disabled'] as const).map((t) => ({
      key: t,
      label: t,
      selected: thinkingMode === t,
      onSelect: () => setThinkingMode(t),
    })),
  ]

  const submit = () => {
    // A pending preset resolution would submit the dialog's default
    // composition while `preset` still asks the server to use the preset's —
    // the server's body-wins rule would then let the defaults override it.
    if (submitting || presetResolving) return
    setSubmitting(true)
    rememberModel(model)
    rememberCwd(cwd)

    // Parse comma-separated string into trimmed string[], or undefined if empty.
    const csv = (s: string) => {
      const arr = s.split(',').map((t) => t.trim()).filter(Boolean)
      return arr.length > 0 ? arr : undefined
    }

    // Build thinking config from mode + optional budget. The create route
    // validates the SDK ThinkingConfig object shape — the bare mode strings
    // the picker uses are dialog vocabulary, not wire values.
    let thinking: NewSessionForm['thinking'] = undefined
    if (thinkingMode === 'adaptive') thinking = { type: 'adaptive' }
    else if (thinkingMode === 'disabled') thinking = { type: 'disabled' }
    else if (thinkingMode === 'enabled') {
      // Number(), not parseInt: accepts exponent notation ("1e4") like the
      // number input does.
      const budget = thinkingBudget ? Number(thinkingBudget) : NaN
      thinking = Number.isFinite(budget) && budget > 0 ? { type: 'enabled', budgetTokens: budget } : { type: 'enabled' }
    }

    // Shared parse: '' → unset; "1e4" → 10000 (never parseInt); garbage →
    // unset at create time (the field is optional and the user sees the
    // result immediately, unlike the persisted-clear hazard in SettingsPanel).
    const taskBudgetValue = parseTaskBudgetInput(taskBudget) ?? undefined

    // Auto-compact window — official token semantics: '' / garbage = auto
    // (omit), out-of-range clamps into the CLI's 100k–1M window range. The
    // raw choice is remembered synchronously — the dialog unmounts on this
    // same tick (see the rememberNow note above).
    const rawAutoCompactWindow = autoCompactWindow.trim()
    // Number(), not parseInt: a type=number input accepts exponent notation
    // ("5e5"), which parseInt would misread as 5 (same pitfall as
    // parseTaskBudgetInput's contract above).
    const parsedAutoCompactWindow = rawAutoCompactWindow ? Number(rawAutoCompactWindow) : NaN
    const autoCompactWindowValue = Number.isFinite(parsedAutoCompactWindow)
      ? clamp(parsedAutoCompactWindow, 100000, 1000000)
      : undefined
    // Remember the EFFECTIVE choice (the parsed+clamped number, or '' for
    // auto) — persisting raw garbage ('500k') would pre-fill the next dialog
    // with a string that silently keeps meaning auto.
    try {
      window.localStorage.setItem(
        NEW_SESSION_AUTO_COMPACT_WINDOW_KEY,
        autoCompactWindowValue != null ? String(autoCompactWindowValue) : '',
      )
    } catch {
      /* quota / SecurityError — the in-memory state still wins this session */
    }

    // Parse mcpServers JSON if provided
    let mcpServers: unknown = undefined
    if (mcpServersJson.trim()) {
      try { mcpServers = JSON.parse(mcpServersJson) } catch { /* ignore — let server reject */ }
    }

    // Build env from key-value rows (only rows with non-empty key)
    const envEntries = envRows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value])
    const env = envEntries.length > 0 ? Object.fromEntries(envEntries) : undefined

    // A preset's absolute first-party map is re-applied server-side unless
    // the body names the key, so preset-named keys always submit their
    // effective value (the diff, the global default, or the preset value).
    const firstPartyPrefill = presetPrefillsRef.current.firstParty
    let firstPartyToolsPayload: Record<string, boolean> | undefined
    if (firstPartyPrefill) {
      const merged = { ...firstPartyDiffs }
      for (const name of firstPartyPrefill.names) {
        merged[name] =
          firstPartyDiffs[name] ??
          firstPartyTools?.[name]?.enabled ??
          firstPartyPrefill.values[name]
      }
      firstPartyToolsPayload = Object.keys(merged).length > 0 ? merged : undefined
    } else {
      firstPartyToolsPayload =
        Object.keys(firstPartyDiffs).length > 0 ? { ...firstPartyDiffs } : undefined
    }

    onSubmit({
      cwd: cwd.trim() || undefined,
      isolateWorktree: isolate || undefined,
      model: model.trim() || undefined,
      // A preset owns the agent: the server resolves it, sets `agent`, and
      // fills every composition field this body leaves undefined.
      preset: selectedPreset || undefined,
      permissionMode,
      systemPrompt: systemPrompt.trim() || undefined,
      title: title.trim() || undefined,
      betas: [ONE_M_CONTEXT_BETA],
      // The pending new-group pick replaces any concrete group — never both.
      groupId: newGroupName.trim() ? undefined : activeGroup?.id,
      newGroupName: newGroupName.trim() || undefined,
      // Advanced options — only include when non-empty
      effort: (effort || undefined) as NewSessionForm['effort'],
      thinking,
      additionalDirectories: csv(additionalDirs),
      fallbackModel: fallbackModel.trim() || undefined,
      maxTurns: maxTurns ? parseInt(maxTurns, 10) || undefined : undefined,
      taskBudget: taskBudgetValue,
      settings: autoCompactWindowValue != null ? { autoCompactWindow: autoCompactWindowValue } : undefined,
      allowedTools: csv(allowedToolsStr),
      disallowedTools: csv(disallowedToolsStr),
      tools: csv(toolsStr),
      // ALWAYS send the array (even []) — an explicit empty selection must
      // persist as mcpServerNames: [] so a later resume doesn't widen the
      // session to whatever is globally enabled at that time. Omitting the
      // field here would mean "no recorded selection" = legacy fallback.
      enabledMcpServers: Array.from(enabledMcpServers),
      // The preset's subset is re-applied server-side when this field is
      // omitted, so a preset selection must never collapse to "all default"
      // — even when the user manually checks every source.
      enabledPlugins:
        presetPrefillsRef.current.plugins !== null || enabledPlugins.size !== allPluginKeys.length
          ? Array.from(enabledPlugins)
          : undefined,
      firstPartyTools: firstPartyToolsPayload,
      mcpServers,
      env,
    })
  }

  // Fetch global MCP servers when dialog opens
  useEffect(() => {
    const ac = new AbortController()
    api
      .get<{ servers: McpServerConfigMeta[] }>('/mcp-config', { signal: ac.signal })
      .then((r) => {
        setGlobalMcpServers(r.servers)
        // Pre-select all enabled servers
        const defaults = new Set(r.servers.filter((s) => s.enabled !== false).map((s) => s.name))
        const prefill = presetPrefillsRef.current.mcp
        // A preset picked before this fetch landed already chose its set:
        // keep it, and let a later deselect restore the default.
        if (prefill) prefill.before = defaults
        setEnabledMcpServers((prev) => (prefill ? prev : defaults))
      })
      .catch(() => { /* ignore — empty list is fine */ })
    return () => { ac.abort() }
  }, [])

  // Fetch enabled plugins when dialog opens
  useEffect(() => {
    const ac = new AbortController()
    api
      .get<{ sources: Array<{ selectionKey?: string; name: string }> }>('/contribution-sources', { signal: ac.signal })
      .then((r) => {
        const keys = r.sources
          .filter((source): source is { selectionKey: string; name: string } => typeof source.selectionKey === 'string')
          .map((source) => source.selectionKey)
        setAllPluginKeys(keys)
        // Pre-select all (default = carry every enabled plugin)
        const defaults = new Set(keys)
        const prefill = presetPrefillsRef.current.plugins
        if (prefill) prefill.before = defaults
        setEnabledPlugins((prev) => (prefill ? prev : defaults))
      })
      .catch(() => { /* no enabled plugins is fine */ })
    return () => { ac.abort() }
  }, [])

  const toggleGlobalMcp = (name: string) => {
    setEnabledMcpServers((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const togglePlugin = (key: string) => {
    setEnabledPlugins((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleFirstParty = (name: string, globalEnabled: boolean) => {
    setFirstPartyDiffs((prev) => {
      const now = !(prev[name] ?? globalEnabled)
      const next = { ...prev }
      if (now === globalEnabled) delete next[name]
      else next[name] = now
      return next
    })
  }

  const handleMcpInstallerSave = () => {
    setShowMcpInstaller(false)
    setMcpInstallerEdit(undefined)
    // Refresh global server list
    api
      .get<{ servers: McpServerConfigMeta[] }>('/mcp-config')
      .then((r) => {
        setGlobalMcpServers(r.servers)
        setEnabledMcpServers((prev) => {
          const next = new Set(prev)
          for (const s of r.servers) {
            if (s.enabled !== false && !next.has(s.name)) next.add(s.name)
          }
          return next
        })
      })
      .catch(() => { /* ignore */ })
  }

  // The dialog body grows after open as the MCP-server and plugin fetches land
  // (their sections mount inside Advanced options) and as fields toggle
  // (thinking budget, env rows). Tween the
  // body height instead of jumping. The measure caps at the `.modal` ceiling
  // (pin-independent); the observer watches the content-sized wrapper, which
  // also catches the uncontrolled <details> open/close. The nested
  // DirectoryPicker / McpInstaller render as siblings of the Overlay (not card
  // children), so they never enter the cap's chrome sum.
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyContentRef = useRef<HTMLDivElement>(null)
  // Same overlay scrollbar every other dialog uses; without it the expanded
  // Advanced-options body shows the native 10px scrollbar instead of the
  // project's floating thumb.
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)
  const measureBodyHeight = useCallback(() => {
    const body = bodyRef.current
    const content = bodyContentRef.current
    const card = body?.closest('.modal') as HTMLElement | null
    if (!body || !content || !card) return null
    return measureCappedContentHeight(body, content, card)
  }, [])
  const bodyAnimationKey = `${globalMcpServers.length}|${allPluginKeys.length}|${thinkingMode}|${envRows.length}`
  useAutoHeightTransition(bodyRef, bodyAnimationKey, {
    measureTargetHeight: measureBodyHeight,
    observe: bodyContentRef,
  })

  return (
    <>
      <Overlay
        variant="modal"
        cardClassName="modal-new-session"
        ariaLabel={t('newSession.aria')}
        open={open}
        onClose={onCancel}
        // Esc closes the dialog, but not when the directory picker OR the MCP
        // installer is open — each is a modal-on-top-of-modal with its own Esc
        // handler, and one keypress must collapse only the top layer (otherwise
        // a stray Esc from dismissing the nested modal would discard the whole
        // new-session form the user was filling in).
        canCloseOnEscape={() => !showPicker && !showMcpInstaller}
      >
          <div className="modal-header">
            <h3>{t('newSession.title')}</h3>
            <button
              className="btn btn-icon-sm"
              onClick={onCancel}
              aria-label={t('newSession.closeAria')}
            >
              <IconX size={14} />
            </button>
          </div>

          <div className="modal-section" ref={bodyRefMerged}>
            <div className="new-session-content" ref={bodyContentRef}>
            <div className="settings-field">
              <label htmlFor={uid + '-project'}>{t('newSession.project')}</label>
              <ProjectPicker
                id={uid + '-project'}
                value={cwd}
                recents={recentCwds}
                onSelect={setCwd}
                onForget={forgetCwd}
                onBrowse={() => setShowPicker(true)}
              />
              {/* Opt-in worktree isolation. Same inline-styled checkbox row
                  shape as the MCP / first-party / plugin pickers below; the
                  hint spells out the two surprises (separate branch, no
                  gitignored files) so the user isn't blindsided after
                  create. */}
              <label
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  fontSize: 'var(--fs-xs)',
                  cursor: 'pointer',
                  marginTop: 6,
                }}
              >
                <input
                  type="checkbox"
                  checked={isolate}
                  onChange={(e) => setIsolate(e.target.checked)}
                  style={{ marginTop: 2 }}
                />
                <span>
                  {t('newSession.isolate')}
                  <span style={{ display: 'block', color: 'var(--fg-muted)' }}>
                    {t('newSession.isolateHint')}
                  </span>
                </span>
              </label>
            </div>

            <div className="settings-field">
              <label htmlFor={uid + '-title'}>{t('newSession.titleField')}</label>
              <input
                className="input"
                id={uid + '-title'}
                placeholder={t('newSession.titlePlaceholder')}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>

            <div className="settings-field">
              <label htmlFor={uid + '-agent'}>{t('newSession.agent')}</label>
              <FieldPicker
                id={uid + '-agent'}
                label={selectedPreset}
                placeholder={t('newSession.none')}
                menuLabel={t('newSession.agentsMenu')}
                searchLabel={t('newSession.searchAgents')}
                searchPlaceholder={t('newSession.searchAgentsPlaceholder')}
                options={presetOptions}
              />
              {presetError && (
                <span
                  className="hint"
                  role="alert"
                  style={{ color: 'var(--danger)', display: 'block', marginTop: 4 }}
                >
                  {presetError}
                </span>
              )}
            </div>

            <div className="settings-field">
              <label htmlFor={uid + '-model'}>{t('newSession.model')}</label>
              <FieldPicker
                id={uid + '-model'}
                // Empty selection reads as "Default" (the chosen state), with
                // the effective model as the muted sub so the user still sees
                // what will run — not a concrete id that looks selected.
                label={model || t('newSession.defaultModel')}
                sub={
                  model
                    ? undefined
                    : (serverModels?.[0] ?? defaults.model)
                }
                placeholder={
                  serverModels?.[0] ?? defaults.model ?? t('newSession.modelPlaceholder')
                }
                menuLabel={t('newSession.modelsMenu')}
                searchLabel={t('newSession.searchModels')}
                searchPlaceholder={t('newSession.searchModelsPlaceholder')}
                options={modelOptions}
                customOption={modelCustomOption}
              />
            </div>

            <div className="settings-field">
              <label htmlFor={uid + '-permission-mode'}>{t('newSession.permissionMode')}</label>
              <FieldPicker
                id={uid + '-permission-mode'}
                label={permissionModeLabel(permissionMode, tCommon)}
                icon={<PermissionModeIcon mode={permissionMode} size={14} />}
                menuLabel={t('newSession.permissionModesMenu')}
                searchable={false}
                options={permissionOptions}
              />
            </div>

            <div className="settings-field">
              <label htmlFor={uid + '-group'}>{t('newSession.group')}</label>
              <FieldPicker
                id={uid + '-group'}
                label={newGroupName || activeGroup?.name || ''}
                sub={
                  newGroupName
                    ? t('newSession.newGroup')
                    : activeGroup
                      ? activeGroup.sessionIds.length >= maxGroupSize
                        ? t('newSession.groupFull', {
                            count: activeGroup.sessionIds.length,
                            max: maxGroupSize,
                          })
                        : Number.isFinite(maxGroupSize)
                          ? t('newSession.groupCapacity', {
                              count: activeGroup.sessionIds.length,
                              max: maxGroupSize,
                            })
                          : groupSizeLabel(activeGroup.sessionIds.length, maxGroupSize)
                      : undefined
                }
                placeholder={t('newSession.none')}
                menuLabel={t('newSession.groupsMenu')}
                searchLabel={t('newSession.searchGroups')}
                searchPlaceholder={t('newSession.searchGroupsPlaceholder')}
                options={groupOptions}
                customOption={groupCustomOption}
              />
            </div>

            <div className="settings-field">
              <label htmlFor={uid + '-system-prompt'}>{t('newSession.systemPrompt')}</label>
              <textarea
                className="textarea"
                id={uid + '-system-prompt'}
                placeholder={t('newSession.systemPromptPlaceholder')}
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                rows={3}
              />
            </div>

            <details style={{ marginTop: 8 }}>
              <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-base)', color: 'var(--fg-muted)', userSelect: 'none' }}>
                {t('newSession.advanced')}
              </summary>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="settings-field">
                    <label htmlFor={uid + '-effort'}>{t('newSession.effort')}</label>
                    <FieldPicker
                      id={uid + '-effort'}
                      label={effort}
                      placeholder={t('newSession.defaultOption')}
                      menuLabel={t('newSession.effortMenu')}
                      searchable={false}
                      options={effortOptions}
                    />
                  </div>
                  <div className="settings-field">
                    <label htmlFor={uid + '-thinking'}>{t('newSession.thinking')}</label>
                    <FieldPicker
                      id={uid + '-thinking'}
                      label={thinkingMode}
                      placeholder={t('newSession.defaultOption')}
                      menuLabel={t('newSession.thinkingMenu')}
                      searchable={false}
                      options={thinkingOptions}
                    />
                  </div>
                </div>
                {thinkingMode === 'enabled' && (
                  <div className="settings-field">
                    <label htmlFor={uid + '-thinking-budget'}>{t('newSession.thinkingBudget')}</label>
                    <input
                      className="input"
                      id={uid + '-thinking-budget'}
                      type="number"
                      placeholder="10000"
                      value={thinkingBudget}
                      onChange={(e) => setThinkingBudget(e.target.value)}
                    />
                  </div>
                )}
                <div className="settings-field">
                  <label htmlFor={uid + '-max-turns'}>{t('newSession.maxTurns')}</label>
                  <input
                    className="input"
                    id={uid + '-max-turns'}
                    type="number"
                    placeholder={t('newSession.unlimited')}
                    value={maxTurns}
                    onChange={(e) => setMaxTurns(e.target.value)}
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor={uid + '-task-budget'}>{t('newSession.taskBudget')}</label>
                  <input
                    className="input"
                    id={uid + '-task-budget'}
                    type="number"
                    placeholder={t('newSession.unlimited')}
                    value={taskBudget}
                    onChange={(e) => setTaskBudget(e.target.value)}
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor={uid + '-auto-compact-window'}>{t('newSession.autoCompact')}</label>
                  <input
                    className="input"
                    id={uid + '-auto-compact-window'}
                    type="number"
                    placeholder={t('newSession.auto')}
                    value={autoCompactWindow}
                    onChange={(e) => setAutoCompactWindow(e.target.value)}
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor={uid + '-fallback-model'}>{t('newSession.fallbackModel')}</label>
                  <input
                    className="input"
                    id={uid + '-fallback-model'}
                    placeholder={t('newSession.fallbackPlaceholder')}
                    value={fallbackModel}
                    onChange={(e) => setFallbackModel(e.target.value)}
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor={uid + '-additional-dirs'}>{t('newSession.additionalDirs')}</label>
                  <input
                    className="input"
                    id={uid + '-additional-dirs'}
                    placeholder="/path/a, /path/b"
                    value={additionalDirs}
                    onChange={(e) => setAdditionalDirs(e.target.value)}
                  />
                  <span className="hint">{t('newSession.additionalDirsHint')}</span>
                </div>
                <div className="settings-field">
                  <label htmlFor={uid + '-allowed-tools'}>{t('newSession.allowedTools')}</label>
                  <input
                    className="input"
                    id={uid + '-allowed-tools'}
                    placeholder={t('newSession.allowedToolsPlaceholder')}
                    value={allowedToolsStr}
                    onChange={(e) => setAllowedToolsStr(e.target.value)}
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor={uid + '-disallowed-tools'}>{t('newSession.disallowedTools')}</label>
                  <input
                    className="input"
                    id={uid + '-disallowed-tools'}
                    placeholder={t('newSession.disallowedToolsPlaceholder')}
                    value={disallowedToolsStr}
                    onChange={(e) => setDisallowedToolsStr(e.target.value)}
                  />
                </div>
                <div className="settings-field">
                  <label htmlFor={uid + '-tools'}>{t('newSession.tools')}</label>
                  <input
                    className="input"
                    id={uid + '-tools'}
                    placeholder={t('newSession.toolsPlaceholder')}
                    value={toolsStr}
                    onChange={(e) => setToolsStr(e.target.value)}
                  />
                  <span className="hint">{t('newSession.toolsHint')}</span>
                </div>
                <div className="settings-field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <label style={{ margin: 0 }}>{t('newSession.mcpServers')}</label>
                    <button
                      className="btn"
                      style={{ fontSize: 'var(--fs-xs)', padding: '2px 8px' }}
                      onClick={() => { setMcpInstallerEdit(undefined); setShowMcpInstaller(true) }}
                    >
                      {t('newSession.addServer')}
                    </button>
                  </div>
                  {globalMcpServers.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
                      {globalMcpServers.map((srv) => {
                        // Globally-disabled servers are off by default (not
                        // pre-checked) but the user can still opt into them
                        // for this session by checking the box. Surface that
                        // state so the unchecked default isn't confused with
                        // "just another enabled server".
                        const globallyOff = srv.enabled === false
                        return (
                          <label
                            key={srv.name}
                            style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-base)', cursor: 'pointer' }}
                          >
                            <input
                              type="checkbox"
                              checked={enabledMcpServers.has(srv.name)}
                              onChange={() => toggleGlobalMcp(srv.name)}
                            />
                            <span style={{ flex: 1 }}>{srv.name}</span>
                            {globallyOff && (
                              <HoverHint label={t('newSession.globallyDisabled')} side="top">
                                <span
                                  style={{ fontSize: 'var(--fs-2xs)', color: 'var(--fg-muted)' }}
                                >
                                  {t('newSession.off')}
                                </span>
                              </HoverHint>
                            )}
                            <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--fg-muted)' }}>{srv.type}</span>
                            <HoverHint label={t('newSession.editServer')} side="top">
                              <button
                                className="btn"
                                style={{ fontSize: 'var(--fs-2xs)', padding: '1px 5px' }}
                                onClick={(e) => {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  setMcpInstallerEdit(srv)
                                  setShowMcpInstaller(true)
                                }}
                                aria-label={t('newSession.editServer')}
                              >
                                <IconPencil size={12} />
                              </button>
                            </HoverHint>
                          </label>
                        )
                      })}
                    </div>
                  )}
                  {globalMcpServers.length === 0 && (
                    <span className="hint" style={{ marginTop: 4, display: 'block' }}>
                      {t('newSession.noMcpServers')}
                    </span>
                  )}
                </div>
                {firstPartyTools && Object.keys(firstPartyTools).length > 0 && (
                  <div className="settings-field" style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
                    <label style={{ margin: 0 }}>{t('newSession.firstPartyTools')}</label>
                    <span className="hint" style={{ marginTop: 4, display: 'block' }}>
                      {t('newSession.firstPartyHint')}
                    </span>
                    {Object.entries(firstPartyTools).map(([name, def]) => {
                      const checked = firstPartyDiffs[name] ?? def.enabled
                      return (
                        <label
                          key={name}
                          style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-base)', cursor: 'pointer' }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleFirstParty(name, def.enabled)}
                          />
                          <span style={{ flex: 1 }}>{name}</span>
                        </label>
                      )
                    })}
                  </div>
                )}
                {allPluginKeys.length > 0 && (
                  <div className="settings-field" style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
                    <label style={{ margin: 0 }}>{t('newSession.plugins')}</label>
                    <span className="hint" style={{ marginTop: 4, display: 'block' }}>
                      {t('newSession.pluginsHint')}
                    </span>
                    {allPluginKeys.map((key) => {
                      // Compound key is "<plugin>@<marketplace>"; neither
                      // segment contains '@' (assertSafeName enforces
                      // [a-zA-Z0-9._-] on both), so a single split is safe.
                      const [pluginName, marketplace] = key.split('@')
                      return (
                        <label
                          key={key}
                          style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-base)', cursor: 'pointer' }}
                        >
                          <input
                            type="checkbox"
                            checked={enabledPlugins.has(key)}
                            onChange={() => togglePlugin(key)}
                          />
                          <span style={{ flex: 1 }}>{pluginName}</span>
                          <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--fg-muted)' }}>{marketplace}</span>
                        </label>
                      )
                    })}
                  </div>
                )}
                <div className="settings-field">
                  <label htmlFor={uid + '-mcp-overrides'}>{t('newSession.mcpOverrides')}</label>
                  <textarea
                    className="textarea"
                    id={uid + '-mcp-overrides'}
                    rows={2}
                    placeholder={t('newSession.mcpOverridesPlaceholder')}
                    value={mcpServersJson}
                    onChange={(e) => setMcpServersJson(e.target.value)}
                  />
                  <span className="hint">{t('newSession.mcpOverridesHint')}</span>
                </div>
                <div className="settings-field">
                  <label>{t('newSession.envVars')}</label>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {envRows.map((row) => (
                      <div key={row.id} style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                        <input
                          className="input"
                          style={{ flex: 1, fontSize: 'var(--fs-sm)' }}
                          aria-label={t('newSession.envKeyAria')}
                          placeholder={t('newSession.envKeyPlaceholder')}
                          value={row.key}
                          onChange={(e) => {
                            const next = envRows.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r))
                            setEnvRows(next)
                          }}
                        />
                        <input
                          className="input"
                          style={{ flex: 1, fontSize: 'var(--fs-sm)' }}
                          aria-label={t('newSession.envValueAria')}
                          placeholder={t('newSession.envValuePlaceholder')}
                          value={row.value}
                          onChange={(e) => {
                            const next = envRows.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r))
                            setEnvRows(next)
                          }}
                        />
                        <HoverHint label={t('newSession.removeVariable')} side="top">
                          <button
                            type="button"
                            className="btn btn-icon"
                            style={{ fontSize: 'var(--fs-xs)', padding: '2px 6px' }}
                            onClick={() => {
                              const next = envRows.filter((r) => r.id !== row.id)
                              setEnvRows(next)
                            }}
                            aria-label={t('newSession.removeVariable')}
                          >
                            <IconX size={12} />
                          </button>
                        </HoverHint>
                      </div>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="btn"
                    style={{ marginTop: 6, fontSize: 'var(--fs-sm)', padding: '2px 8px' }}
                    onClick={() => setEnvRows((prev) => [...prev, { id: `env-${Date.now()}-${prev.length}`, key: '', value: '' }])}
                  >
                    {t('newSession.addVariable')}
                  </button>
                  <span className="hint">{t('newSession.envHint')}</span>
                </div>
              </div>
            </details>
            </div>
          </div>

          <div className="modal-footer">
            <span className="hint">{t('newSession.escHint')}</span>
            <div className="modal-footer-actions">
              <button className="btn" onClick={onCancel} disabled={submitting}>
                {t('action.cancel')}
              </button>
              <button className="btn btn-primary" onClick={submit} disabled={submitting || presetResolving}>
                {submitting ? t('newSession.creating') : t('action.create')}
              </button>
            </div>
          </div>
      </Overlay>

      {pickerPresence.shouldRender && (
        <DirectoryPicker
          open={showPicker}
          initialPath={cwd || defaults.cwd}
          onPick={(p) => {
            setCwd(p)
            setShowPicker(false)
          }}
          onClose={() => setShowPicker(false)}
        />
      )}

      {mcpInstallerPresence.shouldRender && (
        <Suspense fallback={null}>
          <McpInstaller
            open={showMcpInstaller}
            server={mcpInstallerEdit}
            onSave={handleMcpInstallerSave}
            onClose={() => { setShowMcpInstaller(false); setMcpInstallerEdit(undefined) }}
          />
        </Suspense>
      )}
    </>
  )
}
