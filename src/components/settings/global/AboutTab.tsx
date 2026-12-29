// About, update-check and version-switcher tab.

import { useEffect, useState } from 'react'
import { useT } from '../../../i18n/useT'
import { useToast } from '../../../hooks/useToast'
import { HoverHint } from '../../HoverHint'
import { IconCheck, IconChevronDown, IconRefresh } from '../../icons/ToolIcons'
import { buildUpgradeCommand } from '../../../utils/upgrade-command'
import { formatError } from '../../../utils/format-error'
import { formatRelativeFromMs } from '../../../utils/format'
import { reportUpdateResult } from '../../../utils/update-action'
import type { PublishedVersions, UpdateActionResult, UpdateInfo } from '../../../../shared/update-info'
import { isStableVersion, isUpdateNagNeeded, isVersionNewer } from '../../../../shared/update-info'
import { CLAUDE_REACT_WEB_NAME, NPM_REGISTRY_URL } from '../settings-copy'
import { Field } from './controls'

// ── About / Updates ──────────────────────────────────────────────
//
// Shows the running version, the latest npm version (or an error), the
// last-checked timestamp, and a "Check now" button. The data is owned
// by <App>'s useUpdateInfo hook so dismissing this modal and opening
// the banner stays in sync.

export function AboutTab({
  info,
  refreshing,
  error,
  onRefresh,
  registry,
  onRegistryChange,
  updating,
  onUpdate,
  versions,
  versionsLoading,
  versionsError,
  onFetchVersions,
  onOpenCurrentReleaseNotes,
  onOpenResetConfig,
  selfUpdate = true,
}: {
  info: UpdateInfo | null
  refreshing: boolean
  error: string | null
  /** Force a fresh probe. The optional argument lets the caller probe a
   *  registry the user has type but not yet saved — passed by "Check now"
   *  so the result reflects the in-progress edit rather than the stale
   *  saved value. */
  onRefresh?: (registryOverride?: string) => void
  /** Pending value of `updateCheckRegistry` — saved when the modal's
   *  Save button fires `handleSave`. Empty string means "disable". */
  registry: string
  onRegistryChange: (v: string) => void
  updating: boolean
  onUpdate?: (version?: string) => Promise<UpdateActionResult>
  /** Published-versions list for the version switcher. */
  versions: PublishedVersions | null
  versionsLoading: boolean
  versionsError: string | null
  onFetchVersions?: (force?: boolean) => void
  /** Open the read-only What's New dialog for this version. */
  onOpenCurrentReleaseNotes?: () => void
  onOpenResetConfig?: () => void
  /** Whether the npx/registry self-update flow applies to this host. False on
   *  the desktop build, whose updates come from the app bundle, not npm. The
   *  version-info rows above stay visible either way. */
  selfUpdate?: boolean
}) {
  const t = useT('settings')
  const tRuntime = useT('runtime')
  const toast = useToast()
  // Error from the most recent in-app update attempt (POST /api/update),
  // shown inline below the Update button. Separate from the registry probe
  // error above.
  const [updateError, setUpdateError] = useState<string | null>(null)

  // Formatted "last checked" — relative time tends to read as fresher
  // than an absolute date for a quick "did this just check?" glance.
  const checkedAtLabel = info?.checkedAt ? formatRelativeFromMs(info.checkedAt) : t('global.updates.never')

  // The probe error from the server (info.error) is the more useful
  // value for the user — it describes WHY the registry couldn't be
  // reached. Only fall back to the local fetch error (`error`) when
  // the server itself was unreachable.
  const displayError = info?.error ?? error
  // Suppress the "Update now" nag once the on-disk `installed` version
  // already satisfies `latest` (in-app update applied, restart pending) —
  // mirrors the nag's suppression rule via `isUpdateNagNeeded`.
  // `restartPending` below then carries the
  // "restart to apply" message, so the two states don't contradict.
  const hasUpdate = isUpdateNagNeeded(info)
  const disabled = !!info?.disabled
  // The on-disk package was upgraded but the running process is still the old
  // build (in-app update applied, restart pending). Uses the same version
  // comparison as the server's `updateApplied` so the two ends agree — a
  // strict "installed is newer than running", NOT a bare inequality (which
  // would also fire on a downgrade and mislabel it "newer version").
  const restartPending =
    !!info?.installed && !!info.current && isVersionNewer(info.current, info.installed)
  const upToDate =
    !!info && !info.checking && !info.hasUpdate && info.latest && !displayError && !disabled
  // An in-app update can only replace a global install. For npx / dev runs
  // there's nothing to upgrade in place, so we show only the copy-command.
  const canUpdateInApp = hasUpdate && info?.installMethod === 'global' && !!onUpdate

  const runUpdate = async () => {
    if (!onUpdate) return
    setUpdateError(null)
    try {
      const res = await onUpdate()
      reportUpdateResult(toast, res, tRuntime)
      // Refresh the update-info snapshot either way (no-op installs still
      // refresh `checkedAt` / `installed` overlays) — preserves the old
      // About-tab behaviour of re-probing after any performed install.
      if (res.performed) onRefresh?.()
    } catch (e) {
      setUpdateError(formatError(e))
    }
  }

  // ── Version switcher ──────────────────────────────────────────────
  // Lets the user pin/roll back to any published stable version. Collapsible
  // so it doesn't clutter the normal About view; fetches the versions list
  // on first expand. For a global install the "Install" button runs the
  // pinned install in-app (with an explicit confirm — a downgrade replaces
  // the installed package). For npx/unknown there's no in-place install, so
  // we show the copy-command instead: that's the recovery command that works
  // from a terminal even when the app is bricked.
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [pickedVersion, setPickedVersion] = useState('')
  const [installVersionError, setInstallVersionError] = useState<string | null>(null)

  // The versions list comes from a separate endpoint (heavier packument
  // fetch), so we only hit it when the switcher is first opened.
  useEffect(() => {
    if (switcherOpen && onFetchVersions && !versions && !versionsLoading) {
      onFetchVersions()
    }
  }, [switcherOpen, onFetchVersions, versions, versionsLoading])

  // The selected version, defaulting to the newest published one until the
  // user picks something. Derived in render (not via a setState-in-effect)
  // so we don't trip cascading renders — the user's explicit pick, when
  // present, always wins.
  const effectivePicked = pickedVersion || versions?.versions[0] || ''

  const versionsDisabled = !!versions?.disabled
  const canInstallVersion =
    !!onUpdate &&
    !versionsLoading &&
    !updating &&
    !!effectivePicked &&
    !versionsDisabled

  const runInstallVersion = async () => {
    if (!onUpdate || !effectivePicked) return
    // Downgrade replaces the installed package — confirm explicitly, unlike
    // the no-confirm "Update now" (which only ever moves forward to latest).
    const isDowngrade = !!info?.current && effectivePicked !== info.current
    if (
      isDowngrade &&
      !window.confirm(
        t('global.updates.downgradeConfirm', {
          pkg: CLAUDE_REACT_WEB_NAME,
          version: effectivePicked,
          current: info?.current ?? '',
        }),
      )
    ) {
      return
    }
    setInstallVersionError(null)
    try {
      const res = await onUpdate(effectivePicked)
      if (res.performed) {
        if (res.versionChanged) {
          toast.success(
            t('global.updates.installedToast', {
              version: res.installedVersion ?? res.targetVersion ?? effectivePicked,
            }),
          )
        } else {
          toast.info(
            res.installedVersion
              ? t('global.updates.alreadyOn', { version: res.installedVersion })
              : t('global.updates.installUnconfirmed'),
          )
        }
        onFetchVersions?.(true)
        onRefresh?.()
      } else {
        toast.info(t('global.updates.noInAppInstall'))
      }
    } catch (e) {
      setInstallVersionError(formatError(e))
    }
  }

  return (
    <div className="settings-stack">
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.about.versionTitle')}</h4>
          <span className="settings-group-desc">{t('global.about.versionDesc')}</span>
        </div>
        <div className="settings-group-body">
      <Field label={t('global.about.fieldProject')}>
        <div className="u-fs-base">{CLAUDE_REACT_WEB_NAME}</div>
      </Field>
      {/* The URL is the server's — derived from package.json's `repository`, so it
          always names the repository the release notes beside it come from.
          A build-time constant here would be a second source of truth that
          diverges on a fork; the row waits for the first snapshot instead. */}
      {info?.repoUrl && (
        <Field label={t('global.about.fieldSource')} hint={t('global.about.sourceHint')}>
          <a
            href={info.repoUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="u-fs-base u-accent-text u-no-underline"
          >
            {info.repoUrl.replace(/^https?:\/\//, '')}
          </a>
        </Field>
      )}
      <Field
        label={t('global.about.fieldRunning')}
        hint={
          info?.deprecated
            ? typeof info.deprecated === 'string'
              ? info.deprecated
              : t('global.about.deprecatedByMaintainer')
            : restartPending
              ? undefined
              : t('global.about.runningHint')
        }
      >
        <div className="u-flex u-items-center u-gap-2">
          <span className="u-fs-base u-mono">
            {info?.current ?? '?'}
          </span>
          {info?.deprecated && (
            <span className="settings-pill settings-pill--danger">
              {t('global.about.deprecatedBadge')}
            </span>
          )}
        </div>
      </Field>
      {/* Release notes for the RUNNING version — the same dialog the update nag
          opens, in its read-only `current` mode. Gated four ways, each of which
          would otherwise leave a one-click dead end:
          - `current` present: a cold snapshot has no version to ask about;
          - update checks ON: the release-notes route refuses while the registry
            is unconfigured;
          - a `repoUrl`: the route's other unconditional refusal is a build with
            no parseable GitHub repository ("no GitHub repository configured in
            this build"), which only the server can see;
          - a STABLE version: the update stack is stable-only throughout, and
            compareSemver ignores prerelease suffixes — a `0.8.0-rc.1` build
            would otherwise be shown stable 0.8.0's notes as its own. */}
      {info?.current &&
        !disabled &&
        !!info.repoUrl &&
        isStableVersion(info.current) &&
        onOpenCurrentReleaseNotes && (
          <Field
            label={t('global.about.fieldReleaseNotes')}
            hint={t('global.about.releaseNotesHint')}
          >
            <button className="btn" type="button" onClick={onOpenCurrentReleaseNotes}>
              {t('global.about.whatsNew', { version: info.current })}
            </button>
          </Field>
        )}
      {restartPending && (
        <Field
          label={t('global.about.fieldInstalled')}
          hint={t('global.about.installedHint')}
        >
          <div className="u-flex u-items-center u-gap-2">
            <span className="u-fs-base u-mono">
              {info?.installed}
            </span>
            <span className="settings-pill settings-pill--ok">
              {t('global.about.restartToApply')}
            </span>
          </div>
        </Field>
      )}
        </div>
      </section>
      {/* Self-update block: the registry probe, the in-app npm install, and
          the version switcher. All of it is meaningless on the desktop build
          (updates ship as a new app bundle), so it is gated on `selfUpdate`.
          Everything above — running version, restart state — stays visible on
          every host. */}
      {selfUpdate && (
      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('global.updates.title')}</h4>
          <span className="settings-group-desc">{t('global.updates.desc')}</span>
        </div>
        <div className="settings-group-body">
      <Field
        label={t('global.updates.fieldRegistry')}
        hint={t('global.updates.registryHint')}
      >
        <input
          className="input"
          type="url"
          value={registry}
          onChange={(e) => onRegistryChange(e.target.value)}
          placeholder={NPM_REGISTRY_URL}
          spellCheck={false}
        />
      </Field>
      <Field label={t('global.updates.fieldLatest')} hint={t('global.updates.lastChecked', { when: checkedAtLabel })}>
        <div className="u-flex u-items-center u-gap-2">
          <span className="u-fs-base u-mono">
            {disabled
              ? '—'
              : info?.latest ?? (info?.checking ? t('global.updates.checking') : '?')}
          </span>
          {hasUpdate && (
            <span className="settings-pill settings-pill--accent">
              {t('global.updates.updateAvailable')}
            </span>
          )}
          {upToDate && (
            <span className="u-fs-sm u-ok-text u-inline-flex u-items-center u-gap-1"><IconCheck size={12} /> {t('global.updates.upToDate')}</span>
          )}
          {disabled && (
            <span className="u-fs-sm u-muted">
              {t('global.updates.checksDisabled')}
            </span>
          )}
        </div>
      </Field>
      {hasUpdate && info && (
        <Field
          label={t('global.updates.fieldUpgrade')}
          hint={t('global.updates.upgradeHint', { command: buildUpgradeCommand(info.packageName, info.registry, true) })}
        >
          <div className="u-mono u-fs-sm">
            {buildUpgradeCommand(info.packageName, info.registry)}
          </div>
        </Field>
      )}
      {displayError && !disabled && (
        <div className="modal-error">
          {t('global.updates.registryUnreachable', { error: displayError })}
        </div>
      )}
      {updateError && (
        <div className="modal-error">
          {t('global.updates.updateFailed', { error: updateError })}
        </div>
      )}
      <div className="u-flex u-gap-2 u-items-center">
        <HoverHint
          label={t('global.updates.registryFirst')}
          side="top"
          disabled={!!registry.trim()}
        >
          <button
            className="btn"
            // Probe the CURRENTLY-TYPED registry, not the saved value — the
            // user may be editing the field and wants to validate the new URL
            // before committing it with Save. We no longer gate on the saved
            // `disabled` snapshot; instead we gate on the live input being
            // empty (probing an empty registry just yields `disabled` again).
            onClick={() => onRefresh?.(registry)}
            disabled={refreshing || !onRefresh || !registry.trim() || updating}
          >
            {refreshing ? t('global.updates.checkingNow') : t('global.updates.checkNow')}
          </button>
        </HoverHint>
        {canUpdateInApp && (
          <HoverHint
            label={t('global.updates.updateNowHint')}
            side="top"
          >
            <button
              className="btn btn-primary"
              onClick={() => void runUpdate()}
              disabled={updating || refreshing}
            >
              {updating ? t('global.updates.updatingNow') : t('global.updates.updateNow')}
            </button>
          </HoverHint>
        )}
        {onOpenResetConfig && (
          <button
            className="btn btn-danger u-ml-auto"
            onClick={onOpenResetConfig}
          >
            {t('global.updates.clearConfig')}
          </button>
        )}
      </div>

      {/* Version switcher — pin/roll back to any published stable version.
          Collapsible; fetches the list on first expand. For global installs
          an in-app "Install" button runs the pinned install; for npx/unknown
          the copy-command is the recovery path that works from a terminal
          even when the app is bricked. */}
      <div>
        <HoverHint label={t('global.updates.switchVersionHint')} side="top">
          <button
            className="btn u-w-full u-justify-between"
            onClick={() => setSwitcherOpen((v) => !v)}
            aria-expanded={switcherOpen}
          >
            <span>{t('global.updates.switchVersion')}</span>
            <IconChevronDown
            size={14}
            className={switcherOpen ? 'settings-switcher-chev open' : 'settings-switcher-chev'}
          />
        </button>
        </HoverHint>
        {switcherOpen && (
          // Plain block (not a .settings-group-body), so spacing between the
          // Field / Install button / error strips comes from this flex gap —
          // Field itself carries no margin since it moved into group bodies.
          <div className="u-mt-2-5 u-flex u-col u-gap-2">
            {versionsDisabled ? (
              <div className="hint u-mt-0">
                {t('global.updates.versionsDisabledHint')}
              </div>
            ) : (
              <>
                <Field
                  label={t('global.updates.fieldPublished')}
                  hint={
                    versions?.checkedAt
                      ? t('global.updates.lastChecked', { when: formatRelativeFromMs(versions.checkedAt) })
                      : t('global.updates.stableNewest')
                  }
                >
                  <div className="u-flex u-gap-2 u-items-center">
                    <select
                      className="select u-grow"
                      value={effectivePicked}
                      onChange={(e) => setPickedVersion(e.target.value)}
                      disabled={versionsLoading || !versions?.versions.length}
                    >
                      {versionsLoading && !versions?.versions.length && (
                        <option value="">{t('state.loading')}</option>
                      )}
                      {versions?.versions.map((v) => {
                        const isCurrent = v === info?.current
                        const isInstalled = v === versions?.installed
                        const isLatest = v === versions?.latest
                        // A version is deprecated if it's in the published-versions'
                        // deprecated list, OR if it's the current version and
                        // UpdateInfo reports it as deprecated (fallback for stale
                        // versions-cache that predates the deprecatedVersions field).
                        const isDeprecated =
                          versions?.deprecatedVersions?.includes(v) ||
                          !!(isCurrent && info?.deprecated)
                        const tag = isCurrent
                          ? t('global.updates.tagCurrent')
                          : isInstalled
                            ? t('global.updates.tagInstalled')
                            : isLatest
                              ? t('global.updates.tagLatest')
                              : ''
                        const deprecatedTag = isDeprecated ? t('global.updates.tagDeprecated') : ''
                        return (
                          <option key={v} value={v}>
                            {v}
                            {tag ? ` ${tag}` : ''}
                            {deprecatedTag ? ` ${deprecatedTag}` : ''}
                          </option>
                        )
                      })}
                    </select>
                    {onFetchVersions && (
                      <HoverHint label={t('global.updates.forceFetch')} side="top">
                        <button
                          className="btn"
                          onClick={() => onFetchVersions(true)}
                          disabled={versionsLoading}
                          aria-label={t('global.updates.forceFetch')}
                        >
                          <IconRefresh size={14} />
                        </button>
                      </HoverHint>
                    )}
                  </div>
                </Field>
                <HoverHint label={t('global.updates.installSelectedHint')} side="top">
                  <button
                    className="btn btn-primary"
                    onClick={() => void runInstallVersion()}
                    disabled={!canInstallVersion}
                  >
                    {updating
                      ? t('global.updates.installing')
                      : t('global.updates.installVersion', { version: effectivePicked })}
                  </button>
                </HoverHint>
                {versionsError && (
                  <div className="modal-error">
                    {t('global.updates.versionsLoadFailed', { error: versionsError })}
                  </div>
                )}
                {installVersionError && (
                  <div className="modal-error">
                    {t('global.updates.installFailed', { error: installVersionError })}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
        </div>
      </section>
      )}
    </div>
  )
}
