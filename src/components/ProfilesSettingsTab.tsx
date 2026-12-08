// Provider-profiles editor tab for the global Settings modal. Each provider
// profile carries its own credentials + model set; this tab renders one card
// per profile and wires mutations through `useProfiles`.
//
// The authToken field uses the dirty-token pattern: an empty password-style
// input means "keep the existing token on save". The client only ever holds
// `authTokenMasked` for display — the raw token is sent to the server over
// HTTPS on save and never logged or stored in component state beyond the
// transient form field.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { DndContext, closestCenter, type DraggableAttributes } from '@dnd-kit/core'
import type { SyntheticListenerMap } from '@dnd-kit/core/dist/hooks/utilities'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS as DndCSS } from '@dnd-kit/utilities'
import { api } from '../hooks/useApi'
import { prepareFlip } from '../utils/flip'
import { useIsMobile } from '../hooks/useIsMobile'
import { useProfiles, type ProfileUpdateResult } from '../hooks/useProfiles'
import { useProfileListDnd, type ProfileModelRow } from '../hooks/useProfileListDnd'
import { HoverHint } from './HoverHint'
import { useT } from '../i18n/useT'
import {
  ANTHROPIC_API_URL,
  ANTHROPIC_TOKEN_PLACEHOLDER,
  SORT_AZ_GLYPH,
} from './settings/settings-copy'
import { useAppDndSensors } from '../dnd/sensors'
import { dndData } from '../dnd/payload'
import { DragGhost } from '../dnd/DragGhost'
import { DragOverlayPortal } from '../dnd/DragOverlayPortal'
import { SORTABLE_TRANSITION } from '../dnd/motion'
import type { ProviderProfile } from '../types/config'
import { randomId } from '../utils/uuid'
import { IconArrowUp, IconArrowDown, IconChevronDown, IconChevronRight, IconCheck, IconX } from './icons/ToolIcons'
import { AnimatedCollapse } from './AnimatedCollapse'
import { StatusBadge } from './StatusBadge'
import { ProfileCreateDialog } from './ProfileCreateDialog'
import { formatError } from '../utils/format-error'
import { cx } from '../utils/cx'
import {
  ModelCapabilitiesStatus,
  ModelCapabilitiesTail,
  ModelCapabilitiesTools,
  ModelCapabilityEditor,
  ModelCapabilityRowHeader,
} from './ModelCapabilitiesSection'
import { declarationFailures } from './model-capabilities-validation'
import { CLEAN, reduceCapApply, type CapApplyState } from './model-capabilities-apply'
import { TokenLimitInput } from './TokenLimitInput'
import { DEFAULT_MODEL_CONTEXT_WINDOW, formatContextSize } from '../utils/context-size'
import { DEFAULT_OUTPUT_CAP, resolveOutputCap } from '../../shared/model-output'
import { positiveTokenCount } from '../../shared/model-facts'
import type { ModelCapabilityDeclaration } from '../../shared/model-capability'

type FollowOutputCapSource = 'catalog' | 'profile' | 'global' | 'fallback'

/** Copy keys for the per-model "follow" hint's source label. */
const OUTPUT_CAP_SOURCE_KEYS = {
  catalog: 'profiles.outputCapSource.catalog',
  profile: 'profiles.outputCapSource.profile',
  global: 'profiles.outputCapSource.global',
  fallback: 'profiles.outputCapSource.fallback',
} as const

/** Inline result of POST /profiles/:id/test. `ok` true means the token and
 *  baseUrl are valid; otherwise `error` describes the failure. */
interface ProfileTestResult {
  ok: boolean
  status?: number
  error?: string
  baseUrl?: string
}

/** Generic dnd-kit sortable wrapper for the ordered model list. Renders
 *  `children` (a render prop so the row markup can wire the grip) inside the
 *  sortable node: live displacement transform + settle transition, and the
 *  dimmed-source treatment while this item's ghost is in the air. */
function SortableItem({ id, kind, disabled, className, dataAttr, capabilityRow, children }: {
  id: string
  kind: 'profile-model'
  disabled: boolean
  className: string
  /** Optional `data-*` FLIP marker for the arrow-button settle (prepareFlip
   *  matches rows by these attributes — that path still exists for the
   *  non-drag reorder buttons). */
  dataAttr?: string
  /** Exact model id, exposed for the refused-save focus effect. */
  capabilityRow?: string
  children: (activator: {
    setActivatorNodeRef: (el: HTMLElement | null) => void
    attributes: DraggableAttributes
    listeners: SyntheticListenerMap | undefined
  }) => ReactNode
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id, disabled, data: dndData({ kind, id }) })
  return (
    <div
      ref={setNodeRef}
      {...(dataAttr ? { [dataAttr]: id } : {})}
      {...(capabilityRow !== undefined ? { 'data-capability-row': capabilityRow } : {})}
      className={cx(className, isDragging ? 'dnd-source-dim' : '')}
      style={{
        transform: DndCSS.Transform.toString(transform),
        // Inline transition only while displaced — at rest the stylesheet
        // transitions (hover states) must keep working.
        transition: transform ? (transition ?? SORTABLE_TRANSITION) : undefined,
      }}
    >
      {children({ setActivatorNodeRef, attributes, listeners })}
    </div>
  )
}

export function ProfilesSettingsTab({ saveAllRef }: { saveAllRef?: MutableRefObject<(() => Promise<void>) | null> } = {}) {
  const t = useT('settings')
  const { profiles, activeProfileId, globalMaxOutputTokens, create, update, remove, activate } = useProfiles()

  // Registry of dirty-card save callbacks, keyed by profile id. The parent
  // modal calls saveAllRef.current() on its unified Save to flush these.
  const dirtySavesRef = useRef(new Map<string, () => Promise<void>>())

  const registerDirtySave = useCallback((id: string, save: (() => Promise<void>) | null) => {
    if (save) dirtySavesRef.current.set(id, save)
    else dirtySavesRef.current.delete(id)
  }, [])

  useEffect(() => {
    if (!saveAllRef) return
    saveAllRef.current = async () => {
      const saves = [...dirtySavesRef.current.values()]
      await Promise.all(saves.map((s) => s()))
    }
    return () => { saveAllRef.current = null }
  }, [saveAllRef])

  // Accordion: one profile expanded at a time. `undefined` means the user
  // hasn't toggled anything yet — default to the active profile (or the
  // first); `null` collapses everything; a string pins a specific profile.
  // A pinned id that no longer exists (the card was deleted here or in another
  // tab) falls back as if unpinned instead of folding everything onto a
  // phantom. The create hand-off's expansion below does NOT write this state
  // until it completes — so a create whose follow-up refresh never lands
  // leaves no phantom pin behind.
  const [expandedId, setExpandedId] = useState<string | null | undefined>(undefined)
  // "+ Add profile" focus hand-off. Without this the accordion keeps the
  // previously expanded card open and the fresh card joins the list folded —
  // visually nothing happens. After create resolves this records the created
  // id; while it is armed AND the refreshed list has landed the card, the
  // accordion force-expands it (folding every other one) and the effect below
  // completes the hand-off: scroll into view, caret into the Name field, and
  // commit the pin to `expandedId`. If the refresh never lands the card, the
  // 10s window closes and the hand-off is dropped without a trace — a much
  // later refresh then joins the card folded instead of yanking the UI.
  const [pendingFocusId, setPendingFocusId] = useState<string | null>(null)
  // In-flight guard: a second confirm before the POST resolves would create a
  // duplicate profile (the server has no name-uniqueness check).
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  // Handle of the hand-off expiry timer, cleared on unmount so the lifetime
  // is explicit.
  const handOffTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (handOffTimerRef.current != null) window.clearTimeout(handOffTimerRef.current)
  }, [])

  const activeId = profiles.some((p) => p.id === activeProfileId) ? activeProfileId : undefined
  const focusArmed = pendingFocusId != null && profiles.some((p) => p.id === pendingFocusId)
  const pinnedExists = expandedId != null && profiles.some((p) => p.id === expandedId)
  const effectiveExpanded = focusArmed
    ? pendingFocusId
    : expandedId === undefined || (expandedId !== null && !pinnedExists)
      ? (activeId ?? profiles[0]?.id ?? null)
      : expandedId

  const toggleExpand = (id: string) => {
    setPendingFocusId(null) // a manual toggle drops any armed focus hand-off
    setExpandedId(effectiveExpanded === id ? null : id)
  }

  // While armed and landed; `focusArmed` already implies the card exists and
  // (by the derivation above) is expanded, so this one value gates delivery.
  const pendingProfile = focusArmed && pendingFocusId != null
    ? profiles.find((p) => p.id === pendingFocusId)
    : undefined

  // Whether the "+ Add profile" template dialog is open. The dialog asks
  // where the new profile starts from (Blank = built-in defaults, or an
  // existing profile); the create itself runs on confirm.
  const [showCreateDialog, setShowCreateDialog] = useState(false)

  const handleCreateFromTemplate = async (template: string) => {
    if (creating) return
    setCreating(true)
    setCreateError(null)
    try {
      const created = await create({ name: `New profile ${profiles.length + 1}`, template })
      // Success closes the dialog; failure keeps it open with the error so
      // the picked template survives for a retry.
      setShowCreateDialog(false)
      if (!created) return
      setPendingFocusId(created.id)
      // The hand-off must not survive indefinitely: if the follow-up refresh
      // transiently failed, a much later refresh landing the card would yank
      // focus and scroll in the middle of unrelated editing. Give it a short
      // window (the create's own refresh lands in well under a second on the
      // local server) and drop it after that.
      if (handOffTimerRef.current != null) window.clearTimeout(handOffTimerRef.current)
      handOffTimerRef.current = window.setTimeout(() => {
        handOffTimerRef.current = null
        setPendingFocusId((cur) => (cur === created.id ? null : cur))
      }, 10_000)
    } catch (e) {
      setCreateError(formatError(e))
    } finally {
      setCreating(false)
    }
  }

  useEffect(() => {
    if (!pendingProfile) return
    const card = document.querySelector<HTMLElement>(`[data-profile-card="${CSS.escape(pendingProfile.id)}"]`)
    const nameInput = card?.querySelector<HTMLInputElement>('[data-profile-name-input]')
    if (!card || !nameInput) return
    // Focus is being delivered — the expiry timer must not fire between here
    // and the pin commit below (it would fold the card under the caret).
    if (handOffTimerRef.current != null) {
      window.clearTimeout(handOffTimerRef.current)
      handOffTimerRef.current = null
    }
    card.scrollIntoView({ block: 'nearest' })
    nameInput.focus()
    nameInput.select()
    // Retire the hand-off and commit the accordion pin from a rAF callback —
    // the focused frame paints first, and setState-in-a-callback is the
    // sanctioned effect shape (a synchronous call here trips the cascading-
    // render rule). A user toggle between effect and rAF re-runs this effect
    // whose cleanup cancels the frame, so their choice is never overwritten.
    // Two creates cannot overlap (`creating` guard serializes them), so the
    // unconditional pin commit cannot clobber a newer hand-off.
    const raf = window.requestAnimationFrame(() => {
      setPendingFocusId((cur) => (cur === pendingProfile.id ? null : cur))
      setExpandedId(pendingProfile.id)
    })
    return () => window.cancelAnimationFrame(raf)
  }, [pendingProfile])

  return (
    <div className="settings-stack">
      {showCreateDialog && (
        <ProfileCreateDialog
          profiles={profiles}
          busy={creating}
          error={createError ?? undefined}
          onConfirm={(template) => void handleCreateFromTemplate(template)}
          onCancel={() => { setCreateError(null); setShowCreateDialog(false) }}
        />
      )}
      <section className="settings-group">
        <div className="settings-group-head">
          <div className="settings-group-head-row">
            <h4>{t('profiles.title')}</h4>
            <button
              className="btn"
              onClick={() => { setCreateError(null); setShowCreateDialog(true) }}
              disabled={creating}
            >
              {creating ? t('profiles.adding') : t('profiles.addProfile')}
            </button>
          </div>
          <span className="settings-group-desc">
            {profiles.length} {t.plural('profiles.countSuffix', profiles.length)}
            {t('profiles.introSuffix')}
          </span>
        </div>
        <div className="settings-group-body settings-carded-group-body">
          {profiles.length === 0 && (
            <div className="settings-profile-empty">
              {t('profiles.empty')}
            </div>
          )}
          {profiles.map((p) => (
            <ProfileCard
              key={p.id}
              profile={p}
              globalMaxOutputTokens={globalMaxOutputTokens}
              canDelete={profiles.length > 1}
              expanded={effectiveExpanded === p.id}
              onToggleExpand={() => toggleExpand(p.id)}
              onSave={(updates) => update(p.id, updates)}
              onDelete={() => remove(p.id)}
              onActivate={() => activate(p.id)}
              onRegisterDirtySave={(save) => registerDirtySave(p.id, save)}
            />
          ))}
        </div>
      </section>
    </div>
  )
}

function ProfileCard({
  profile,
  globalMaxOutputTokens,
  canDelete,
  expanded,
  onToggleExpand,
  onSave,
  onDelete,
  onActivate,
  onRegisterDirtySave,
}: {
  profile: ProviderProfile
  /** The global default output cap, for the "follow global" hint. */
  globalMaxOutputTokens?: number
  canDelete: boolean
  expanded: boolean
  onToggleExpand: () => void
  onSave: (updates: Record<string, unknown>) => Promise<ProfileUpdateResult>
  onDelete: () => Promise<void>
  onActivate: () => unknown
  onRegisterDirtySave: (save: (() => Promise<void>) | null) => void
}) {
  const t = useT('settings')
  // — Editor state (local; initialized from the profile prop once) ?
  const [name, setName] = useState(profile.name)
  const [baseUrl, setBaseUrl] = useState(profile.baseUrl ?? '')
  const [authToken, setAuthToken] = useState('')
  const [authTokenDirty, setAuthTokenDirty] = useState(false)
  // Declared capabilities: only the explicit declarations, never the resolved
  // view — "inherit" must survive a round-trip as an absent field.
  const [declarations, setDeclarations] = useState<Record<string, ModelCapabilityDeclaration>>(
    () => ({ ...(profile.modelCapabilities ?? {}) }),
  )
  // Exact model id → context window override. Entries for ids outside the list
  // stay in the map (declare before you add), exactly like declarations.
  const [contextWindows, setContextWindows] = useState<Record<string, number>>(
    () => ({ ...(profile.modelContextWindows ?? {}) }),
  )
  // Per-request output caps: the profile ceiling and the exact-model map.
  // Blank/absent = follow the next tier (0 never reaches the wire here).
  const [profileMaxOutputTokens, setProfileMaxOutputTokens] = useState<number | undefined>(profile.maxOutputTokens)
  const [modelMaxOutputTokens, setModelMaxOutputTokens] = useState<Record<string, number>>(
    () => ({ ...(profile.modelMaxOutputTokens ?? {}) }),
  )
  // Refusals from the last failed save + the saved model settings' standing
  // against the running sessions. `capApply` is the explicit state machine
  // (`model-capabilities-apply`): "saved" and "in effect" are two facts and
  // only the server may report the second one.
  const [capAttempts, setCapAttempts] = useState(0)
  const [capApply, setCapApply] = useState<CapApplyState>(CLEAN)
  const [capNotice, setCapNotice] = useState<string | null>(null)
  // Which row's capability editor is open. `undefined` = no explicit choice
  // yet, so a refused save can open the first offending row on its own.
  const [capExpanded, setCapExpanded] = useState<string | null | undefined>(undefined)
  const capRootRef = useRef<HTMLElement | null>(null)
  const [modelList, setModelList] = useState<ProfileModelRow[]>(
    () => (profile.modelList ?? []).map((id) => ({ uid: randomId(), id })),
  )
  const [recapModel, setRecapModel] = useState(profile.recapModel ?? '')
  const [commitMessageModel, setCommitMessageModel] = useState(profile.commitMessageModel ?? '')
  const [newModel, setNewModel] = useState('')
  // Inline model-id edit buffer, keyed by the row's stable uid (not its
  // position — rows reorder around a live edit). Enter/blur commits.
  const [editDraft, setEditDraft] = useState<{ uid: string; value: string } | null>(null)
  // Escape's keydown handler reverts and then blur()s synchronously — that
  // blur runs before the revert re-renders, so its closure still holds the
  // cancelled draft (same race SettingsPanel's title input guards with this
  // ref). Set before the blur, consumed by the onBlur below.
  const skipCommitRef = useRef(false)
  // Latest commitModelEdit, for the fold effect below (which runs after the
  // latest commitModelEdit closure would otherwise be stale).
  const commitModelEditRef = useRef<(rowUid: string) => void>(() => {})

  // — Card-local UI state ?
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ProfileTestResult | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [dirty, setDirty] = useState(false)

  // Recomputed every render from the DRAFT, exactly like the server's own rules
  // (`declarationFailures` wraps the shared `declarationIssues`). A mark
  // therefore disappears the moment the offending control is corrected
  // instead of waiting for another save; the `capAttempts` gate keeps the rows
  // quiet until a save has actually been refused.
  const capFailures = capAttempts > 0 ? declarationFailures(declarations) : []
  // A refusal that sits in a folded editor is invisible, so the first offending
  // row opens ITSELF until the user makes an explicit open/close choice
  // (`capExpanded === undefined` = no choice yet). Derived, not a setState in
  // an effect: the commit that raises `capAttempts` already renders the row
  // open, which is what lets the focus below land on a control that exists.
  const autoOpenModel = capAttempts > 0 ? capFailures[0]?.model : undefined
  const openCapModel = capExpanded === undefined ? autoOpenModel : capExpanded

  const commitDeclarations = (next: Record<string, ModelCapabilityDeclaration>) => {
    setDeclarations(next)
    setDirty(true)
    setCapNotice(null)
    setCapApply((s) => reduceCapApply(s, { type: 'edit' }))
  }

  /** undefined removes the override ("use the default"), not a zero value. */
  const commitContextWindow = (model: string, value: number | undefined) => {
    setContextWindows((prev) => {
      if (value === undefined) {
        if (prev[model] === undefined) return prev
        const next = { ...prev }
        delete next[model]
        return next
      }
      return prev[model] === value ? prev : { ...prev, [model]: value }
    })
    setDirty(true)
    setCapNotice(null)
    setCapApply((s) => reduceCapApply(s, { type: 'edit' }))
  }

  /** undefined removes the profile ceiling ("follow the global value"). */
  const commitProfileMaxOutputTokens = (value: number | undefined) => {
    setProfileMaxOutputTokens(value)
    setDirty(true)
    setCapNotice(null)
    setCapApply((s) => reduceCapApply(s, { type: 'edit' }))
  }

  /** undefined removes one model's exact cap override. */
  const commitModelMaxOutputTokens = (model: string, value: number | undefined) => {
    setModelMaxOutputTokens((prev) => {
      if (value === undefined) {
        if (prev[model] === undefined) return prev
        const next = { ...prev }
        delete next[model]
        return next
      }
      return prev[model] === value ? prev : { ...prev, [model]: value }
    })
    setDirty(true)
    setCapNotice(null)
    setCapApply((s) => reduceCapApply(s, { type: 'edit' }))
  }

  /** The configured cap a blank per-model field follows — the same shared
   *  resolver the server uses, minus runtime discovery (which the editor never
   *  claims). The current model's own override is removed so "blank" shows the
   *  next tier. */
  const followOutputCap = (model: string): { value: number; source: FollowOutputCapSource } => {
    const overrides = { ...modelMaxOutputTokens }
    delete overrides[model]
    const resolution = resolveOutputCap({
      model,
      profile: { maxOutputTokens: profileMaxOutputTokens, modelMaxOutputTokens: overrides },
      globalMaxOutputTokens: globalMaxOutputTokens ?? 0,
    })
    return {
      value: resolution.cap,
      // No facts and no override are passed, so the shared resolver can only
      // answer a follow tier here.
      source: resolution.source as FollowOutputCapSource,
    }
  }
  const globalCapForHint = positiveTokenCount(globalMaxOutputTokens) ?? DEFAULT_OUTPUT_CAP

  const toggleCapModel = (model: string) => {
    setCapExpanded(openCapModel === model ? null : model)
  }

  const uid = useId()

  // Stable ref to the latest handleSave so the effect below doesn't re-run
  // on every render (handleSave closes over state that changes on each keystroke).
  const handleSaveRef = useRef<(() => Promise<void>) | null>(null)

  // Register / unregister the save callback with the parent based on dirty
  // state. The parent's unified Save button calls all registered callbacks.
  useEffect(() => {
    if (dirty && handleSaveRef.current) {
      onRegisterDirtySave(() => handleSaveRef.current!())
      return () => onRegisterDirtySave(null)
    }
    onRegisterDirtySave(null)
  }, [dirty, onRegisterDirtySave])

  useEffect(() => {
    if (capAttempts === 0) return
    const first = capFailures[0]
    if (!first) return
    // After the collapse opens: the control only exists once the row is expanded.
    const timer = setTimeout(() => {
      const row = capRootRef.current?.querySelector<HTMLElement>(
        `[data-capability-row="${first.model}"]`,
      )
      row?.scrollIntoView?.({ block: 'center' })
      row
        ?.querySelector<HTMLElement>('.settings-cap-body .settings-cap-seg-btn, .settings-cap-body .settings-cap-chip-btn')
        ?.focus()
    }, 0)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the refused-save counter; `capFailures` is derived from the draft of THIS render
  }, [capAttempts])

  const handleSave = async () => {
    setSaving(true)
    setSaveError(null)
    try {
      const updates: Record<string, unknown> = {
        name: name.trim(),
        baseUrl: baseUrl.trim() || null,
        modelList: modelList.length > 0 ? modelList.map((r) => r.id) : null,
        recapModel: recapModel.trim() || null,
        commitMessageModel: commitMessageModel.trim() || null,
        // Whole-map replacement, `null` = clear. Inherited fields are absent
        // from the object by construction, so a save can never freeze the
        // catalog's current answer into the user's config.
        modelCapabilities: Object.keys(declarations).length > 0 ? declarations : null,
        // Blank rows are absent here: no override means endpoint discovery,
        // then the 1M fallback. A new model row starts with an explicit 1M.
        modelContextWindows: Object.keys(contextWindows).length > 0 ? contextWindows : null,
        // Output caps: the profile ceiling (blank = follow the global value)
        // and the exact-model map (`null` clears).
        maxOutputTokens: profileMaxOutputTokens ?? null,
        modelMaxOutputTokens: Object.keys(modelMaxOutputTokens).length > 0 ? modelMaxOutputTokens : null,
      }
      // Dirty-token pattern: only send authToken when the user typed a new one.
      if (authTokenDirty && authToken.trim()) {
        updates.authToken = authToken.trim()
      }
      // `undefined` is possible from callers that only await the write (and
      // from test doubles); treat it as "no echo, nothing to reconcile".
      const result = (await onSave(updates)) as ProfileUpdateResult | undefined
      setAuthTokenDirty(false)
      setAuthToken('')
      setCapAttempts(0)
      // "The map changed" and "sessions are behind" are two server facts. A
      // save that changed nothing cannot have left anything behind, so the
      // client keeps that gate even though the server already answers `[]`.
      const changed = result?.apply?.changed === true
      setCapApply((s) => reduceCapApply(s, {
        type: 'saved',
        changed,
        pending: changed ? (result?.apply?.pending ?? []) : [],
      }))
      // The server's coercion is the authority for the maps it stored —
      // adopting them keeps a normalised effort list, a refused entry or an
      // out-of-range window from lingering in the draft. The model list is
      // deliberately NOT adopted: its ids come back normalised and the rows
      // hold uid state.
      if (result?.profile) {
        setDeclarations({ ...(result.profile.modelCapabilities ?? {}) })
        setContextWindows({ ...(result.profile.modelContextWindows ?? {}) })
        setProfileMaxOutputTokens(result.profile.maxOutputTokens)
        setModelMaxOutputTokens({ ...(result.profile.modelMaxOutputTokens ?? {}) })
      }
      setDirty(false)
    } catch (e) {
      // The refusal is not re-parsed from the wire: the same shared rules run
      // on this draft, so the raised attempt counter alone marks the offending
      // fields, and the marks disappear as soon as the draft is corrected.
      const refused = declarationFailures(declarations)
      setCapAttempts((n) => n + 1)
      setCapApply((s) => reduceCapApply(s, { type: 'refused' }))
      setSaveError(refused.length > 0
        ? `${refused.length} declaration${refused.length === 1 ? ' was' : 's were'} rejected — see the marked field${refused.length === 1 ? '' : 's'}.`
        : formatError(e))
    } finally {
      setSaving(false)
    }
  }
  // Written in a layout effect, not during render: a render that never commits
  // would otherwise leave the ref pointing at a dead closure. Layout effects
  // run before passive effects in the same commit, so the dirty-save
  // registration effect above still reads the latest handleSave.
  useLayoutEffect(() => {
    handleSaveRef.current = handleSave
  })

  const handleTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const body: Record<string, string> = {}
      if (authTokenDirty && authToken.trim()) body.authToken = authToken.trim()
      if (baseUrl.trim()) body.baseUrl = baseUrl.trim()
      // Test the model this card would actually save, not the last one
      // persisted — the server falls back to the saved modelList[0] when
      // this is omitted, which would probe a model the user just replaced.
      if (modelList[0]) body.model = modelList[0].id
      const r = await api.post<ProfileTestResult>(
        `/profiles/${encodeURIComponent(profile.id)}/test`,
        body,
        { timeoutMs: 20_000 },
      )
      setTestResult(r)
    } catch (e) {
      const err = e as { message?: string; status?: number }
      setTestResult({ ok: false, status: err.status, error: err.message ?? 'Failed' })
    } finally {
      setTesting(false)
    }
  }

  // — Model-list handlers (adapted from the old ModelsTab) ?
  // All list mutations use the functional setter form: blur-commit, a click
  // on another row's control and a dnd live-move can queue in one gesture,
  // and snapshot-based replacements last-write-wins the earlier edit away
  // (the hook's setModelList contract is updater-only for the same reason).
  const addModelById = (raw: string) => {
    const m = raw.trim()
    if (!m || modelList.some((r) => r.id === m)) return
    setModelList((prev) => [...prev, { uid: randomId(), id: m }])
    // A new route starts at the 1M default. An orphan override for the same
    // exact id is real configuration the user already wrote — keep it.
    setContextWindows((prev) => (
      prev[m] === undefined ? { ...prev, [m]: DEFAULT_MODEL_CONTEXT_WINDOW } : prev
    ))
    setDirty(true)
    setCapNotice(null)
    // A new row can turn an orphan into a served declaration (or the reverse
    // on remove): the capability draft moves with the list.
    setCapApply((s) => reduceCapApply(s, { type: 'edit' }))
  }
  const addModel = () => {
    const m = newModel.trim()
    if (!m || modelList.some((r) => r.id === m)) return
    addModelById(m)
    setNewModel('')
  }
  const removeModel = (rowUid: string) => {
    setEditDraft((d) => (d?.uid === rowUid ? null : d))
    const model = modelList.find((r) => r.uid === rowUid)?.id
    setModelList((prev) => prev.filter((r) => r.uid !== rowUid))
    setDirty(true)
    setCapApply((s) => reduceCapApply(s, { type: 'edit' }))
    // Unlink references to the removed row. Precondition: the row exists (×
    // is only clickable on a live row) — nothing to unlink if it is gone.
    if (model === undefined) return
    setRecapModel((prev) => (prev === model ? '' : prev))
    setCommitMessageModel((prev) => (prev === model ? '' : prev))
    // A declaration without a served id is dead weight, and leaving it behind
    // would silently reopen the orphan bucket the moment the row goes away.
    if (declarations[model] !== undefined) {
      setDeclarations((prev) => Object.fromEntries(
        Object.entries(prev).filter(([id]) => id !== model),
      ))
      setCapNotice(`Removed the ${model} declaration together with the model.`)
    }
    // The window describes a route this profile no longer serves.
    if (contextWindows[model] !== undefined) {
      setContextWindows((prev) => {
        const next = { ...prev }
        delete next[model]
        return next
      })
    }
    // Same for the output-cap override.
    if (modelMaxOutputTokens[model] !== undefined) {
      setModelMaxOutputTokens((prev) => {
        const next = { ...prev }
        delete next[model]
        return next
      })
    }
  }
  /** Commit a row's inline id edit (Enter/blur). A rename is a rename, not
   *  delete+add: recap/commit pointing at the old id follow it. Empty and
   *  colliding drafts revert — remove is the × button and addModel rejects
   *  duplicates the same way. */
  const commitModelEdit = (rowUid: string) => {
    const draft = editDraft
    if (!draft || draft.uid !== rowUid) return
    const oldId = modelList.find((r) => r.uid === rowUid)?.id
    const newId = draft.value.trim()
    setEditDraft(null)
    // Precondition: the row still exists — commit is only reachable from a
    // live row's input or the fold effect with that row's pending draft.
    if (oldId === undefined || newId === oldId) return
    if (!newId || modelList.some((r) => r.uid !== rowUid && r.id === newId)) return
    setModelList((prev) => prev.map((r) => (r.uid === rowUid ? { ...r, id: newId } : r)))
    setRecapModel((prev) => (prev === oldId ? newId : prev))
    setCommitMessageModel((prev) => (prev === oldId ? newId : prev))
    // A rename is a rename for the declaration too. On a collision the new id
    // wins: it is the row the user is looking at, and keeping both would leave
    // an orphan behind.
    if (declarations[oldId] !== undefined) {
      const conflict = declarations[newId] !== undefined
      setDeclarations((prev) => {
        const moved = prev[oldId]
        if (!moved) return prev
        const next = { ...prev }
        delete next[oldId]
        if (next[newId] === undefined) next[newId] = moved
        return next
      })
      setCapNotice(conflict
        ? `Renamed ${oldId} to ${newId}; the old declaration was dropped because ${newId} already has one.`
        : `Moved the declaration from ${oldId} to ${newId}.`)
      setCapApply((s) => reduceCapApply(s, { type: 'edit' }))
    }
    // A rename is a rename for the context window too. As with declarations,
    // the new id wins on a collision: it is the row the user is looking at.
    if (contextWindows[oldId] !== undefined) {
      setContextWindows((prev) => {
        const moved = prev[oldId]
        if (moved === undefined) return prev
        const next = { ...prev }
        delete next[oldId]
        if (next[newId] === undefined) next[newId] = moved
        return next
      })
    }
    // And for the exact-model output cap.
    if (modelMaxOutputTokens[oldId] !== undefined) {
      setModelMaxOutputTokens((prev) => {
        const moved = prev[oldId]
        if (moved === undefined) return prev
        const next = { ...prev }
        delete next[oldId]
        if (next[newId] === undefined) next[newId] = moved
        return next
      })
    }
    setDirty(true)
  }
  // FLIP selectors scoped to this profile card so two cards briefly
  // co-mounted during an accordion collapse/expand don't share keys.
  const modelFlip = () =>
    prepareFlip(`[data-profile-card="${CSS.escape(profile.id)}"] [data-profile-model-uid]`, 'data-profile-model-uid')

  const moveModel = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= modelList.length) return
    const animateMove = modelFlip()
    setModelList((prev) => {
      if (index >= prev.length || target >= prev.length) return prev
      const next = [...prev]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
    setDirty(true)
    animateMove()
  }
  const sortModels = () => {
    const animateMove = modelFlip()
    setModelList((prev) => [...prev].sort((a, b) => a.id.localeCompare(b.id)))
    setDirty(true)
    animateMove()
  }
  // Keep the unmount-cleanup ref on the latest closure (same pattern as
  // handleSaveRef above — a render that never commits must not stick).
  useLayoutEffect(() => {
    commitModelEditRef.current = commitModelEdit
  })
  // Accordion fold unmounts the body (AnimatedCollapse unmountOnExit) without
  // ever firing blur — commit a pending inline draft instead of leaving it
  // sitting on a card that Save would then serialize without it.
  useEffect(() => {
    if (!expanded && editDraft) commitModelEditRef.current(editDraft.uid)
  }, [expanded, editDraft])

  // — Drag-reorder for the ordered model list above.
  // dnd-kit pipeline: siblings displace live under the ghost (desktop-icon
  // feel), the hook snapshots at pickup and diffs at drop so Save stays
  // clean for no-op drops. The grip/rank badge is the only activator — the
  // rest of the row (buttons, inputs) keeps its own click/focus behaviour.
  const isMobile = useIsMobile()
  const dndSensors = useAppDndSensors()
  const { active: activeDrag, handleDragStart, handleDragOver, handleDragEnd, handleDragCancel } =
    useProfileListDnd({ modelList, setModelList, setDirty, dirty })

  const canDragModels = !isMobile && modelList.length > 1

  /** Ghost clone of the dragged item, rendered inside <DragOverlay>. A
   *  lightweight re-render of the row's identity (rank + id / rank + name)
   *  is enough — the live list already shows the real rows displaced. */
  const renderDragGhost = (): ReactNode => {
    if (!activeDrag || !('id' in activeDrag) || activeDrag.kind !== 'profile-model') return null
    const idx = modelList.findIndex((r) => r.uid === activeDrag.id)
    if (idx < 0) return null
    return (
      <DragGhost>
        <div className={`settings-model-row${idx === 0 ? ' default' : ''}`}>
          <span className="settings-model-rank">
            {idx === 0 ? t('profiles.defaultBadge') : idx + 1}
          </span>
          <code className="settings-model-id">{modelList[idx].id}</code>
        </div>
      </DragGhost>
    )
  }

  const restartPendingSessions = async (ids: readonly string[]) => {
    try {
      const res = await api.post<{
        restarted?: string[]; busy?: string[]; skipped?: string[]; pending?: string[]
      }>(
        `/profiles/${encodeURIComponent(profile.id)}/restart-sessions`,
        { sessionIds: [...ids] },
      )
      const restarted = res?.restarted?.length ?? 0
      const busy = res?.busy?.length ?? 0
      const skipped = res?.skipped?.length ?? 0
      // The server recomputes what is still behind: a session that stayed busy
      // keeps its row in the banner, so "Restart them" is retriable instead of
      // pretending a mid-turn session picked the new declaration up.
      setCapApply((s) => reduceCapApply(s, { type: 'restarted', pending: res?.pending ?? [] }))
      setCapNotice(
        `Restarted ${restarted} session${restarted === 1 ? '' : 's'}`
        + (busy > 0 ? `; ${busy} ${busy === 1 ? 'is' : 'are'} mid-turn, restart again after the turn` : '')
        + (skipped > 0 ? `; ${skipped} could not be restarted` : '')
        + '.',
      )
    } catch (e) {
      setCapNotice(formatError(e))
    }
  }

  const canTest = (authTokenDirty && !!authToken.trim()) || !!profile.authTokenMasked
  const deleteDisabled = profile.isActive || !canDelete

  return (
    <div className="settings-card settings-profile-card" data-profile-card={profile.id}>
      <div className="settings-card-head settings-mcp-card-head">
        <button className="settings-card-toggle" onClick={onToggleExpand} aria-expanded={expanded}>
          <span className="settings-card-chevron" aria-hidden>
            {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          </span>
          <span className="settings-card-name">{profile.name}</span>
          {profile.isActive && <StatusBadge tone="accent">{t('profiles.active')}</StatusBadge>}
        </button>
        <div className="settings-mcp-actions">
          <HoverHint
            label={!canTest ? t('profiles.testNeedToken') : t('profiles.testHint')}
            side="top"
          >
            <button className="btn" onClick={() => void handleTest()} disabled={testing || saving || !canTest}>
              {testing ? t('profiles.testing') : t('profiles.testConnection')}
            </button>
          </HoverHint>
          <HoverHint
            label={profile.isActive ? t('profiles.alreadyActive') : t('profiles.makeActive')}
            side="top"
          >
            <button
              className="btn"
              onClick={() => void onActivate()}
              disabled={profile.isActive || saving}
            >
              {t('profiles.setActive')}
            </button>
          </HoverHint>
          <button className="btn btn-primary" onClick={() => void handleSave()} disabled={saving}>
            {saving ? t('profiles.saving') : t('action.save')}
          </button>
          {!confirmDelete ? (
            <HoverHint
              label={deleteDisabled
                ? (profile.isActive ? t('profiles.cannotDeleteActive') : t('profiles.cannotDeleteLast'))
                : t('profiles.deleteThis')}
              side="top"
            >
              <button
                className="btn btn-danger"
                onClick={() => setConfirmDelete(true)}
                disabled={deleteDisabled}
              >
                {t('action.delete')}
              </button>
            </HoverHint>
          ) : (
            <div className="settings-mcp-confirm">
              <button
                className="btn btn-danger"
                onClick={() => { void onDelete(); setConfirmDelete(false) }}
              >
                {t('profiles.confirm')}
              </button>
              <button className="btn" onClick={() => setConfirmDelete(false)} aria-label={t('action.cancel')}>
                <IconX size={12} />
              </button>
            </div>
          )}
        </div>
      </div>

      {saveError && (
        <div className="settings-card-error">{saveError}</div>
      )}

      {testResult && (
        <div className={`settings-mcp-result ${testResult.ok ? 'status-connected' : 'status-failed'}`}>
          {testResult.ok ? (
            <span><IconCheck size={12} /> {t('profiles.tokenValid')}</span>
          ) : (
            <span>
              {testResult.status ? `${testResult.status}: ` : ''}{testResult.error ?? t('state.failed')}
            </span>
          )}
        </div>
      )}

      <AnimatedCollapse open={expanded}>
        <DndContext
          sensors={dndSensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragOver={handleDragOver}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <div className="settings-card-body settings-profile-body">
          <section className="settings-profile-section">
            <h4 className="settings-profile-section-label">{t('profiles.connection')}</h4>
            <div className="settings-field">
              <label htmlFor={`${uid}-name`}>{t('profiles.name')}</label>
              <input
                className="input"
                id={`${uid}-name`}
                data-profile-name-input
                value={name}
                onChange={(e) => { setName(e.target.value); setDirty(true) }}
              />
            </div>

            <div className="settings-field">
              <label htmlFor={`${uid}-authtoken`}>{t('profiles.authToken')}</label>
              <input
                className="input"
                id={`${uid}-authtoken`}
                type="password"
                value={authToken}
                onChange={(e) => { setAuthToken(e.target.value); setAuthTokenDirty(true); setTestResult(null); setDirty(true) }}
                placeholder={profile.authTokenMasked ? t('profiles.tokenCurrent', { masked: profile.authTokenMasked }) : ANTHROPIC_TOKEN_PLACEHOLDER}
              />
              <span className="hint">
                {profile.authTokenMasked ? t('profiles.tokenKeep') : t('profiles.tokenRequired')}
              </span>
            </div>

            <div className="settings-field">
              <label htmlFor={`${uid}-baseurl`}>{t('profiles.baseUrl')}</label>
              <input
                className="input"
                id={`${uid}-baseurl`}
                value={baseUrl}
                onChange={(e) => { setBaseUrl(e.target.value); setTestResult(null); setDirty(true) }}
                placeholder={ANTHROPIC_API_URL}
              />
              <span className="hint">{t('profiles.endpointHint', { url: ANTHROPIC_API_URL })}</span>
            </div>
          </section>

          <section className="settings-profile-section" ref={capRootRef}>
            <h4 className="settings-profile-section-label">{t('profiles.modelsTitle')}</h4>

            {/* Route-wide output ceiling/default. Blank = follow the global
                value; runtime endpoint facts can only lower the result. */}
            <div className="settings-field settings-profile-output-cap-field">
              <TokenLimitInput
                idSuffix="profile-output-cap"
                value={profileMaxOutputTokens}
                onCommit={commitProfileMaxOutputTokens}
                disabled={saving}
                label={t('profiles.profileOutputCapLabel')}
                ariaLabel={t('profiles.profileOutputCapAria')}
                placeholder={t('profiles.profileOutputCapPlaceholder', { value: formatContextSize(globalCapForHint) })}
                invalidText={t('profiles.profileOutputCapInvalid')}
                hint={t('profiles.profileOutputCapHint', { value: formatContextSize(globalCapForHint) })}
              />
            </div>

            {/* Available Models — ordered list editor (adapted from ModelsTab).
                Each row also carries its capability declaration, so the list
                and what the app sends to that id are one config area. */}
            <div className="settings-field">
              <label>{t('models.label')}</label>
              <span className="hint">{t('profiles.modelsHint')}</span>
              <ModelCapabilitiesTools
                models={modelList.map((r) => r.id)}
                declarations={declarations}
                onChange={commitDeclarations}
                disabled={saving}
                leadingActions={modelList.length > 1 ? (
                  <HoverHint label={t('profiles.sortAZ')} side="top">
                    <button
                      className="btn btn-xs settings-model-sort-btn"
                      onClick={sortModels}
                    >
                      {SORT_AZ_GLYPH}
                    </button>
                  </HoverHint>
                ) : null}
              />
              <div className="settings-model-list">
                <SortableContext items={modelList.map((r) => r.uid)} strategy={verticalListSortingStrategy}>
                {modelList.map((row, i) => {
                  const shown = editDraft?.uid === row.uid ? editDraft.value : row.id
                  const modelIssues = capFailures.filter((issue) => issue.model === row.id)
                  const capOpen = openCapModel === row.id
                  const contextWindow = contextWindows[row.id]
                  const followCap = followOutputCap(row.id)
                  return (
                  <SortableItem
                    key={row.uid}
                    id={row.uid}
                    kind="profile-model"
                    disabled={!canDragModels}
                    className={cx(
                      'settings-model-row',
                      'settings-model-row--cap',
                      i === 0 ? 'default' : '',
                      modelIssues.length > 0 && 'is-invalid',
                    )}
                    dataAttr="data-profile-model-uid"
                    capabilityRow={row.id}
                  >
                    {({ setActivatorNodeRef, attributes, listeners }) => (
                      <>
                        {/* Rank doubles as the drag grip — buttons inside the row
                            must stay clickable without a 1px drift starting a drag. */}
                        <HoverHint
                          label={
                            canDragModels
                              ? (i === 0 ? t('profiles.defaultDragHint') : t('profiles.dragHint'))
                              : (i === 0 ? t('profiles.defaultHint') : undefined)
                          }
                          side="top"
                          disabled={!canDragModels && i !== 0}
                        >
                          <span
                            ref={setActivatorNodeRef}
                            className={`settings-model-rank${canDragModels ? ' settings-model-grip' : ''}`}
                            {...attributes}
                            {...listeners}
                          >
                            {i === 0 ? t('profiles.defaultBadge') : i + 1}
                          </span>
                        </HoverHint>
                        <HoverHint label={shown} side="top">
                          <input
                            className="input settings-model-input"
                            value={shown}
                            onChange={(e) => setEditDraft({ uid: row.uid, value: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              // Enter confirms an in-flight IME composition —
                              // committing here would save a half-composed id.
                              if (e.nativeEvent.isComposing) return
                              e.preventDefault()
                              commitModelEdit(row.uid)
                            } else if (e.key === 'Escape') {
                              // Only intercept Escape while this row holds the
                              // pending edit — otherwise let it propagate so the
                              // Escape stack closes the settings modal (same
                              // contract as SettingsPanel's title input). A live
                              // drag keeps its own Escape (dnd-kit's cancel key,
                              // heard at the document level): cancelling an
                              // inline edit must not strand a ghost mid-drag.
                              if (editDraft?.uid === row.uid) {
                                e.preventDefault()
                                if (!activeDrag) e.stopPropagation()
                                skipCommitRef.current = true
                                setEditDraft(null)
                              }
                              e.currentTarget.blur()
                            }
                          }}
                          onBlur={() => {
                            if (skipCommitRef.current) {
                              skipCommitRef.current = false
                              return
                            }
                            commitModelEdit(row.uid)
                          }}
                          aria-label={t('profiles.modelIdAria', { index: i + 1, model: row.id })}
                        />
                        </HoverHint>
                        <ModelCapabilityRowHeader
                          model={row.id}
                          declarations={declarations}
                          open={capOpen}
                          onToggle={() => toggleCapModel(row.id)}
                          disabled={saving}
                          trailing={(
                            <span className="settings-model-cap">
                              <span className="settings-model-cap-key">{t('profiles.contextSize')}</span>
                              <span className="settings-model-cap-value">
                                {contextWindow === undefined
                                  ? t('profiles.contextSizePlaceholder')
                                  : formatContextSize(contextWindow)}
                              </span>
                            </span>
                          )}
                        />
                        <div className="settings-model-move" role="group" aria-label={t('profiles.priorityAria')}>
                          <HoverHint label={t('models.moveUp')} side="top">
                            <button
                              className="btn-icon-sm settings-model-action"
                              onClick={() => moveModel(i, -1)}
                              disabled={i === 0}
                              aria-label={t('models.moveUp')}
                            >
                              <IconArrowUp size={12} />
                            </button>
                          </HoverHint>
                          <HoverHint label={t('models.moveDown')} side="top">
                            <button
                              className="btn-icon-sm settings-model-action"
                              onClick={() => moveModel(i, 1)}
                              disabled={i === modelList.length - 1}
                              aria-label={t('models.moveDown')}
                            >
                              <IconArrowDown size={12} />
                            </button>
                          </HoverHint>
                        </div>
                        <HoverHint label={t('models.remove')} side="top">
                          <button
                            className="btn-icon-sm settings-model-action danger"
                            onClick={() => removeModel(row.uid)}
                            aria-label={t('models.remove')}
                          >
                            <IconX size={12} />
                          </button>
                        </HoverHint>
                        <ModelCapabilityEditor
                          open={capOpen}
                          model={row.id}
                          declarations={declarations}
                          issues={modelIssues}
                          onChange={commitDeclarations}
                          disabled={saving}
                          contextSize={(
                            <TokenLimitInput
                              idSuffix="context"
                              value={contextWindow}
                              onCommit={(value) => commitContextWindow(row.id, value)}
                              disabled={saving}
                              label={t('profiles.contextSizeLabel')}
                              ariaLabel={t('profiles.contextSizeAria', { model: row.id })}
                              placeholder={t('profiles.contextSizePlaceholder')}
                              invalidText={t('profiles.contextSizeInvalid')}
                              hint={t('profiles.contextSizeHint')}
                            />
                          )}
                          outputCap={(
                            <TokenLimitInput
                              idSuffix="output-cap"
                              value={modelMaxOutputTokens[row.id]}
                              onCommit={(value) => commitModelMaxOutputTokens(row.id, value)}
                              disabled={saving}
                              label={t('profiles.outputCapLabel')}
                              ariaLabel={t('profiles.outputCapAria', { model: row.id })}
                              placeholder={t('profiles.outputCapPlaceholder')}
                              invalidText={t('profiles.outputCapInvalid')}
                              hint={t('profiles.outputCapFollowHint', {
                                value: formatContextSize(followCap.value),
                                source: t(OUTPUT_CAP_SOURCE_KEYS[followCap.source]),
                              })}
                            />
                          )}
                        />
                      </>
                    )}
                  </SortableItem>
                  )
                })}
                </SortableContext>
                <div className="settings-model-add-row">
                  <input
                    className="input settings-model-input"
                    value={newModel}
                    onChange={(e) => setNewModel(e.target.value)}
                    onKeyDown={(e) => {
                      // Enter confirms an in-flight IME composition — adding
                      // here would insert a half-composed id.
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) addModel()
                    }}
                    aria-label={t('models.newLabel')}
                    placeholder={t('models.addPlaceholder')}
                  />
                  <button className="btn btn-xs settings-model-add-btn" onClick={addModel}>{t('models.add')}</button>
                </div>
              </div>

              {capNotice && <div className="settings-cap-notice">{capNotice}</div>}
              <ModelCapabilitiesStatus
                apply={capApply}
                onRestartSessions={restartPendingSessions}
                disabled={saving}
              />
              <ModelCapabilitiesTail
                models={modelList.map((r) => r.id)}
                declarations={declarations}
                failures={capFailures}
                onChange={commitDeclarations}
                onAddModel={(model) => {
                  addModelById(model)
                  setCapNotice(`Added ${model} to the model list.`)
                }}
                disabled={saving}
              />
            </div>

            {/* Recap Model dropdown (over this profile's own modelList) */}
            <div className="settings-field">
              <label htmlFor={`${uid}-recap-model`}>{t('models.recapLabel')}</label>
              <span className="hint">
                {t('models.recapHint')}
              </span>
              <div className="settings-model-select-wrap">
                <select
                  className="input settings-model-select"
                  id={`${uid}-recap-model`}
                  value={recapModel}
                  onChange={(e) => { setRecapModel(e.target.value); setDirty(true) }}
                >
                  <option value="">{t('models.defaultOption')}</option>
                  {/* A stored model that is not in this list needs its own
                      option: with no matching option the select renders
                      blank, hiding which model will actually be used (and
                      leaving no way to re-pick or clear it). */}
                  {recapModel && !modelList.some((r) => r.id === recapModel) ? (
                    <option value={recapModel}>{recapModel} {t('models.notInList')}</option>
                  ) : null}
                  {modelList.map((r) => (
                    <option key={r.uid} value={r.id}>{r.id}</option>
                  ))}
                </select>
                <IconChevronDown className="settings-model-select-icon" size={14} aria-hidden />
              </div>
            </div>

            {/* Commit Message Model dropdown (over this profile's own modelList) */}
            <div className="settings-field">
              <label htmlFor={`${uid}-commit-message-model`}>{t('models.commitLabel')}</label>
              <span className="hint">
                {t('models.commitHint')}
              </span>
              <div className="settings-model-select-wrap">
                <select
                  className="input settings-model-select"
                  id={`${uid}-commit-message-model`}
                  value={commitMessageModel}
                  onChange={(e) => { setCommitMessageModel(e.target.value); setDirty(true) }}
                >
                  <option value="">{t('models.defaultOption')}</option>
                  {commitMessageModel && !modelList.some((r) => r.id === commitMessageModel) ? (
                    <option value={commitMessageModel}>{commitMessageModel} {t('models.notInList')}</option>
                  ) : null}
                  {modelList.map((r) => (
                    <option key={r.uid} value={r.id}>{r.id}</option>
                  ))}
                </select>
                <IconChevronDown className="settings-model-select-icon" size={14} aria-hidden />
              </div>
            </div>
          </section>

          </div>
          <DragOverlayPortal>{renderDragGhost()}</DragOverlayPortal>
        </DndContext>
      </AnimatedCollapse>
    </div>
  )
}
