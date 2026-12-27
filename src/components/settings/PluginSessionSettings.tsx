// Generic renderer for plugin-declared per-session settings
// (`contributes.sessionSettings`). Each enabled plugin's section renders as a
// settings group in Session Settings → General; values persist under
// `session.pluginSettings[pluginId]` and reset links clear back to the schema
// default.

import { useId, useMemo, useState } from 'react'
import type { SessionInfo } from '../../types'
import type {
  PluginSessionSettingsContribution,
  PluginSessionSettingsProperty,
} from '../../../shared/app-plugins/contributions'
import type { PluginSessionSettingValue } from '../../../shared/app-plugins/session-settings'
import { isPluginSessionSettingsEditable } from '../../../shared/app-plugins/session-settings'
import { usePluginRegistry } from '../../app-plugins/usePluginRegistry'
import { useLocalizedText } from '../../i18n/localizedText'
import { useT } from '../../i18n/useT'
import { api } from '../../hooks/useApi'
import { apiErrorToastOpts, useToast } from '../../hooks/useToast'
import { useSyncedCommitDraft } from '../../hooks/useSyncedCommitDraft'
import { SettingsRow } from '../SettingsRow'
import { Switch } from '../Switch'

export function PluginSessionSettingsSections({
  session,
  onSessionUpdate,
  disabled = false,
}: {
  session: SessionInfo
  onSessionUpdate: (s: SessionInfo) => void
  /** Extra host-level disable (e.g. the panel's busy state). */
  disabled?: boolean
}) {
  const { plugins } = usePluginRegistry()
  const sections = useMemo(
    () =>
      plugins.flatMap((plugin) => {
        if (!plugin.enabled || !plugin.compatible) return []
        return (plugin.contributions.sessionSettings ?? [])
          // Sections declared `location: 'panel'` render inside the plugin's
          // own panel (host.ui settings primitives); General omits them.
          .filter((section) => section.location !== 'panel')
          .map((section) => ({
            pluginId: plugin.id,
            section,
          }))
      }),
    [plugins],
  )
  if (sections.length === 0) return null
  return (
    <>
      {sections.map(({ pluginId, section }) => (
        <PluginSettingsSection
          key={`${pluginId}:${section.id}`}
          pluginId={pluginId}
          section={section}
          session={session}
          onSessionUpdate={onSessionUpdate}
          disabled={disabled}
        />
      ))}
    </>
  )
}

function PluginSettingsSection({
  pluginId,
  section,
  session,
  onSessionUpdate,
  disabled,
}: {
  pluginId: string
  section: PluginSessionSettingsContribution
  session: SessionInfo
  onSessionUpdate: (s: SessionInfo) => void
  disabled: boolean
}) {
  const t = useT('settingsPanel')
  const tRuntime = useT('runtime')
  const text = useLocalizedText()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const controlsDisabled =
    disabled || busy || !isPluginSessionSettingsEditable(session)

  const commit = async (key: string, value: PluginSessionSettingValue | null) => {
    setBusy(true)
    try {
      const res = await api.post<{ session: SessionInfo }>(
        `/sessions/${session.id}/plugin-settings/${encodeURIComponent(pluginId)}`,
        { [key]: value },
      )
      onSessionUpdate(res.session)
      toast.success(tRuntime('settings.applied'))
    } catch (e) {
      toast.error((e as Error).message, apiErrorToastOpts(e))
    } finally {
      setBusy(false)
    }
  }

  const title = text(section.title) ?? pluginId
  const description = text(section.description)
  return (
    <section className="settings-group">
      <div className="settings-group-head">
        <h4>{title}</h4>
        <span className="settings-group-desc">
          {!session.running && !session.terminated
            ? t('panel.pluginSettings.descResume')
            : description}
        </span>
      </div>
      {section.properties.map((prop) => (
        <PluginSettingRow
          key={prop.key}
          prop={prop}
          explicit={session.pluginSettings?.[pluginId]?.[prop.key]}
          disabled={controlsDisabled}
          onCommit={commit}
        />
      ))}
    </section>
  )
}

function PluginSettingRow({
  prop,
  explicit,
  disabled,
  onCommit,
}: {
  prop: PluginSessionSettingsProperty
  explicit: unknown
  disabled: boolean
  onCommit: (key: string, value: PluginSessionSettingValue | null) => Promise<void>
}) {
  const t = useT('settingsPanel')
  const text = useLocalizedText()
  const uid = useId()
  const title = text(prop.title) ?? prop.key
  const description = text(prop.description)
  const placeholder = text(prop.placeholder)
  const explicitValue = typeof explicit === 'boolean' || typeof explicit === 'string' ? explicit : undefined

  if (prop.type === 'boolean') {
    const effective =
      typeof explicitValue === 'boolean'
        ? explicitValue
        : typeof prop.default === 'boolean'
          ? prop.default
          : false
    const status =
      explicitValue === undefined
        ? t('panel.pluginSettings.notSet')
        : effective
          ? t('panel.pluginSettings.isEnabled')
          : t('panel.pluginSettings.isDisabled')
    return (
      <SettingsRow
        title={title}
        hint={
          <>
            {description} {status}
            {explicitValue !== undefined && (
              <>
                {' '}
                <ResetDefaultLink disabled={disabled} onReset={() => void onCommit(prop.key, null)} />
              </>
            )}
          </>
        }
      >
        <Switch
          label={title}
          checked={effective}
          disabled={disabled}
          onChange={(next) => void onCommit(prop.key, next)}
        />
      </SettingsRow>
    )
  }

  if (prop.type === 'enum') {
    const effective =
      typeof explicitValue === 'string'
        ? explicitValue
        : typeof prop.default === 'string'
          ? prop.default
          : ''
    return (
      <SettingsRow
        stack
        title={<label htmlFor={uid}>{title}</label>}
        hint={
          <>
            {description}
            {explicitValue !== undefined && (
              <>
                {' '}
                <ResetDefaultLink disabled={disabled} onReset={() => void onCommit(prop.key, null)} />
              </>
            )}
          </>
        }
      >
        <select
          id={uid}
          className="select"
          disabled={disabled}
          value={effective}
          onChange={(e) => void onCommit(prop.key, e.target.value === '' ? null : e.target.value)}
        >
          {effective === '' && (
            <option value="" disabled>
              {t('panel.pluginSettings.enumPlaceholder')}
            </option>
          )}
          {(prop.enum ?? []).map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </SettingsRow>
    )
  }

  return (
    <PluginStringSettingRow
      prop={prop}
      uid={uid}
      title={title}
      description={description}
      placeholder={placeholder}
      explicitValue={explicitValue}
      disabled={disabled}
      onCommit={onCommit}
    />
  )
}

function PluginStringSettingRow({
  prop,
  uid,
  title,
  description,
  placeholder,
  explicitValue,
  disabled,
  onCommit,
}: {
  prop: PluginSessionSettingsProperty
  uid: string
  title: string
  description: string | undefined
  placeholder: string | undefined
  explicitValue: boolean | string | undefined
  disabled: boolean
  onCommit: (key: string, value: PluginSessionSettingValue | null) => Promise<void>
}) {
  const source = typeof explicitValue === 'string' ? explicitValue : ''
  const draft = useSyncedCommitDraft({
    source,
    onCommit: (value) => {
      const next = value.trim()
      if (next === source) {
        // A normalized no-op still restores the canonical value so trailing
        // whitespace does not linger in the field.
        draft.reset()
        return
      }
      return onCommit(prop.key, next === '' ? null : next)
    },
  })
  return (
    <SettingsRow
      stack
      title={<label htmlFor={uid}>{title}</label>}
      hint={
        <>
          {description}
          {explicitValue !== undefined && (
            <>
              {' '}
              <ResetDefaultLink disabled={disabled} onReset={() => void onCommit(prop.key, null)} />
            </>
          )}
        </>
      }
    >
      <input
        id={uid}
        type="text"
        className="input"
        placeholder={placeholder ?? (typeof prop.default === 'string' ? prop.default : '')}
        disabled={disabled}
        {...draft.inputProps}
      />
    </SettingsRow>
  )
}

function ResetDefaultLink({ disabled, onReset }: { disabled: boolean; onReset: () => void }) {
  const t = useT('settingsPanel')
  return (
    <button type="button" className="settings-reset-link" disabled={disabled} onClick={onReset}>
      {t('panel.pluginSettings.resetDefault')}
    </button>
  )
}
