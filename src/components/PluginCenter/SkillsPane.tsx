// Global Skills pane for the Extensions page.
//
// Owns the global skill library (install/search/update/preview) and the
// session skill-loading policy (`skillLoadMode` / `enabledSkills`). Moved out
// of Global Settings, so policy writes save immediately instead of riding the
// settings modal's unified Save footer.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../../hooks/useApi'
import { usePresenceValue } from '../../hooks/useExitPresence'
import { useRecentCwds } from '../../hooks/useRecentItems'
import { useSkillPreview } from '../../hooks/useSkillPreview'
import { useT } from '../../i18n/useT'
import {
  isProjectSkillScope,
  isUserSkillScope,
  projectRootOfSkill,
  WRITABLE_SKILL_SCOPES,
  type SkillLoadMode,
  type SkillRecord,
  type SkillsListResponse,
  type SkillUpdateStatus,
} from '../../../shared/skills'
import { basenameOf } from '../../utils/paths'
import { DirectoryPicker } from '../DirectoryPicker'
import { EmptyState } from '../EmptyState'
import { HoverHint } from '../HoverHint'
import { IconRefresh, IconSparkles } from '../icons/ToolIcons'
import { AddSkillCard, type SkillInstallScope } from '../settings/AddSkillCard'
import { PROJECT_SKILL_DIR } from '../settings/settings-copy'
import { SkillPreviewModal } from '../settings/SkillPreviewModal'
import { Checkbox, Radio } from '../ui/FormControls'

interface SkillsConfigResponse {
  skillLoadMode?: SkillLoadMode
  enabledSkills?: string[]
  defaults?: { cwd?: string }
}

export function SkillsPane({ onConfigChanged }: {
  /** Called after a global skill-policy write so host-level caches refetch. */
  onConfigChanged?: () => void
}) {
  const t = useT('pluginCenter')
  const [defaultCwd, setDefaultCwd] = useState('')
  const [skillLoadMode, setSkillLoadMode] = useState<SkillLoadMode>('default')
  const [enabledSkills, setEnabledSkills] = useState<string[]>([])
  const [configReady, setConfigReady] = useState(false)
  const [savingConfig, setSavingConfig] = useState(false)
  const [configError, setConfigError] = useState<string | null>(null)
  const [skills, setSkills] = useState<SkillRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Installs default to the cross-client shared roots (.agents/skills); the
  // Project/User toggle picks the level, not the root family.
  const [importScope, setImportScope] = useState<SkillInstallScope>('agents-project')
  // Target project for project-scope installs. `defaultCwd` is the server
  // default (config `defaults.cwd`); the override is what the user picked
  // here. Null until an explicit pick, so a config reload still wins until
  // then.
  const [cwdOverride, setCwdOverride] = useState<string | null>(null)
  const cwd = cwdOverride ?? defaultCwd
  const { preview: previewSkill, open: openPreviewRecord, close: closePreview } = useSkillPreview(cwd)
  // The row highlight must outlive the close click for the modal's exit
  // fade — hold the record the way SkillPreviewModal holds its content.
  const previewPresence = usePresenceValue(previewSkill)
  // Recent projects — the SAME MRU list the New Session dialog offers, so a
  // project used there is pickable here and vice versa. Threaded through the
  // shared `useRecentCwds` adapter so every call site (New Session, ChatPanel
  // relocation, Skills tab) converges on one list.
  const { recents: recentCwds, remember: rememberCwd, forget: forgetCwd } = useRecentCwds()
  // Browse dialog for choosing an arbitrary project directory as target.
  const [showTargetPicker, setShowTargetPicker] = useState(false)

  useEffect(() => {
    const ac = new AbortController()
    let alive = true
    ;(async () => {
      try {
        const cfg = await api.get<SkillsConfigResponse>('/config/full', { signal: ac.signal })
        if (!alive) return
        setDefaultCwd(cfg.defaults?.cwd ?? '')
        setSkillLoadMode(cfg.skillLoadMode ?? 'default')
        setEnabledSkills(cfg.enabledSkills ?? [])
      } catch (e) {
        if (!alive || (e as Error).name === 'AbortError') return
        setConfigError((e as Error).message)
      } finally {
        if (alive) setConfigReady(true)
      }
    })()
    return () => {
      alive = false
      ac.abort()
    }
  }, [])

  const saveSkillConfig = useCallback(async (patch: {
    skillLoadMode?: SkillLoadMode
    enabledSkills?: string[]
  }) => {
    if (savingConfig) return
    setSavingConfig(true)
    setConfigError(null)
    try {
      const body: Record<string, unknown> = {}
      if (patch.skillLoadMode !== undefined) body.skillLoadMode = patch.skillLoadMode
      if (patch.enabledSkills !== undefined) {
        // An empty allowlist deletes the key (the server default is []),
        // matching the old settings modal's Save encoding.
        body.enabledSkills = patch.enabledSkills.length > 0 ? patch.enabledSkills : null
      }
      await api.put('/config', body)
      // Re-read rather than trusting the optimistic value: another surface
      // may have written between our read and this PUT.
      const cfg = await api.get<SkillsConfigResponse>('/config/full')
      setDefaultCwd(cfg.defaults?.cwd ?? '')
      setSkillLoadMode(cfg.skillLoadMode ?? 'default')
      setEnabledSkills(cfg.enabledSkills ?? [])
      onConfigChanged?.()
    } catch (e) {
      setConfigError((e as Error).message)
    } finally {
      setSavingConfig(false)
    }
  }, [savingConfig, onConfigChanged])

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
      const res = await api.get<SkillsListResponse>(`/skills${query}`)
      setSkills(res.skills ?? [])
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [cwd])

  useEffect(() => {
    if (!configReady) return
    const timer = window.setTimeout(() => void refresh(), 0)
    return () => window.clearTimeout(timer)
  }, [refresh, configReady])

  // Every install path funnels success here: refresh the installed list AND
  // remember the project it landed in (project scope only — user scope has
  // no cwd to remember).
  const handleInstalled = useCallback(() => {
    if (isProjectSkillScope(importScope) && cwd) rememberCwd(cwd)
    void refresh()
  }, [importScope, cwd, rememberCwd, refresh])

  const skillNames = useMemo(() => Array.from(new Set(skills.map((s) => s.name))).sort((a, b) => a.localeCompare(b)), [skills])
  const userSkills = skills.filter((skill) => isUserSkillScope(skill.scope))
  const projectSkills = skills.filter((skill) => isProjectSkillScope(skill.scope))
  const invalidCount = skills.filter((skill) => !skill.valid).length

  const toggleEnabled = (name: string) => {
    const exists = enabledSkills.includes(name)
    const next = exists
      ? enabledSkills.filter((s) => s !== name)
      : [...enabledSkills, name].sort((a, b) => a.localeCompare(b))
    void saveSkillConfig({ enabledSkills: next })
  }

  const openSkill = (skill: SkillRecord) => {
    setError(null)
    // useSkillPreview is last-click-wins; only the current request's failure
    // reaches this catch (a superseded one is dropped inside the hook).
    openPreviewRecord(skill).catch((e: unknown) => setError((e as Error).message))
  }

  // Update-check results for GitHub-installed skills, keyed `${scope}:${name}`
  // so a same-named skill in project and user scope never crosses state.
  const [updateStatus, setUpdateStatus] = useState<Record<string, SkillUpdateStatus>>({})
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [updatingSkills, setUpdatingSkills] = useState<ReadonlySet<string>>(() => new Set())

  const checkUpdates = async () => {
    setCheckingUpdates(true)
    // The Installed Skills list shows every scope, so one click covers all
    // four roots in parallel; a scope whose request fails only marks its own
    // rows (functional setState keeps the concurrent merges safe).
    await Promise.all(WRITABLE_SKILL_SCOPES.map(async (scope) => {
      try {
        const res = await api.post<{ updates: SkillUpdateStatus[] }>('/skills/check-updates', {
          scope,
          cwd: isProjectSkillScope(scope) ? cwd : undefined,
        })
        setUpdateStatus((prev) => {
          const next = { ...prev }
          for (const u of res.updates) next[`${u.scope}:${u.name}`] = u
          return next
        })
      } catch (e) {
        const message = (e as Error).message
        setUpdateStatus((prev) => {
          const next = { ...prev }
          for (const s of skills) {
            if (s.scope === scope && s.source) {
              next[`${s.scope}:${s.name}`] = { scope, name: s.name, hasUpdate: false, error: message }
            }
          }
          return next
        })
      }
    }))
    setCheckingUpdates(false)
  }

  const updateSkill = async (skill: SkillRecord) => {
    const key = `${skill.scope}:${skill.name}`
    setUpdatingSkills((prev) => new Set(prev).add(key))
    try {
      await api.post('/skills/remote/update', {
        scope: skill.scope,
        cwd: isProjectSkillScope(skill.scope) ? cwd : undefined,
        name: skill.name,
      })
      setUpdateStatus((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      handleInstalled()
    } catch (e) {
      setUpdateStatus((prev) => ({
        ...prev,
        [key]: { scope: skill.scope, name: skill.name, hasUpdate: false, error: (e as Error).message },
      }))
    } finally {
      setUpdatingSkills((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }

  if (!configReady) {
    return <div className="settings-loading">{t('state.loading')}</div>
  }

  const loadModeOptions: Array<{ mode: SkillLoadMode; title: string; desc: string }> = [
    { mode: 'default', title: t('skills.modeDefault'), desc: t('skills.modeDefaultDesc') },
    { mode: 'all', title: t('skills.modeAll'), desc: t('skills.modeAllDesc') },
    { mode: 'allowlist', title: t('skills.modeAllowlist'), desc: t('skills.modeAllowlistDesc') },
  ]

  return (
    <div className="settings-stack">
      {configError && <div className="modal-error">{configError}</div>}
      <div className="settings-tab-head">
        <h4>{t('tab.skills')}</h4>
        <div className="settings-skill-stats">
          <span><strong>{skills.length}</strong> {t('skills.statTotal')}</span>
          <span><strong>{projectSkills.length}</strong> {t('skills.statProject')}</span>
          <span><strong>{userSkills.length}</strong> {t('skills.statUser')}</span>
          {invalidCount > 0 && <span className="warn"><strong>{invalidCount}</strong> {t('skill.invalid')}</span>}
        </div>
      </div>

      <section className="settings-group">
        <div className="settings-group-head">
          <h4>{t('skills.sessionLoading')}</h4>
          <span className="settings-group-desc">{t('skills.sessionLoadingDesc')}</span>
        </div>
        <div className="settings-group-body">
          <div className="settings-skill-mode-grid">
            {loadModeOptions.map((option) => (
              <label key={option.mode} className={`settings-skill-mode-card${skillLoadMode === option.mode ? ' active' : ''}`}>
                <Radio
                  checked={skillLoadMode === option.mode}
                  disabled={savingConfig}
                  onChange={() => void saveSkillConfig({ skillLoadMode: option.mode })}
                />
                <span>
                  <strong>{option.title}</strong>
                  <small>{option.desc}</small>
                </span>
              </label>
            ))}
          </div>
          {skillLoadMode === 'allowlist' && (
            <div className="settings-skill-allowlist">
              {skillNames.length === 0 && <EmptyState icon={<IconSparkles size={16} />} title={t('skills.noneYet')} />}
              {skillNames.map((name) => (
                <label key={name} className={`settings-skill-check${enabledSkills.includes(name) ? ' active' : ''}`}>
                  <Checkbox
                    checked={enabledSkills.includes(name)}
                    disabled={savingConfig}
                    onChange={() => toggleEnabled(name)}
                  />
                  <span>{name}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      </section>

      <AddSkillCard
        skills={skills}
        cwd={cwd}
        recentCwds={recentCwds}
        importScope={importScope}
        onScopeChange={setImportScope}
        onPickTarget={setCwdOverride}
        onForgetTarget={forgetCwd}
        onInstalled={handleInstalled}
        onRefresh={() => void refresh()}
        onImported={(skill) => void openSkill(skill)}
        onBrowseTarget={() => setShowTargetPicker(true)}
      />

      <section className="settings-group">
        <div className="settings-group-head">
          <div className="settings-group-head-row">
            <h4>{t('skills.installed')}</h4>
            <div className="settings-skill-head-actions">
              <button className="btn" onClick={() => void checkUpdates()} disabled={checkingUpdates}>
                {checkingUpdates ? t('skills.checkingUpdates') : t('skills.checkUpdates')}
              </button>
              <button className="btn" onClick={() => void refresh()} disabled={loading}><IconRefresh size={14} /> {loading ? t('skills.refreshing') : t('skills.refresh')}</button>
            </div>
          </div>
          <span className="settings-group-desc">
            {skills.length} {t.plural('skills.fsSkillSuffix', skills.length)}
            {t('skills.installedSuffix')}
          </span>
        </div>
        <div className="settings-group-body">
          {error && <div className="settings-error">{error}</div>}
          <div className="settings-skill-grid">
            <div className="settings-skill-list">
              {skills.length === 0 && <EmptyState icon={<IconSparkles size={16} />} title={t('skills.emptyInstalled')} />}
              {skills.map((skill) => {
                const key = `${skill.scope}:${skill.name}`
                const status = updateStatus[key]
                const projectRoot = projectRootOfSkill(skill)
                const projectName = projectRoot ? basenameOf(projectRoot) : null
                return (
                  <div key={key} className="settings-skill-item">
                    <button
                      className={`settings-skill-row${previewPresence.value?.scope === skill.scope && previewPresence.value?.name === skill.name ? ' active' : ''}${!skill.valid ? ' invalid' : ''}`}
                      onClick={() => void openSkill(skill)}
                    >
                      <span className="settings-skill-name">{skill.name}</span>
                      <span className="settings-card-badge">{skill.scope}</span>
                      {projectName && (
                        <HoverHint label={projectRoot} side="top" disabled={!projectRoot}>
                          <span className="settings-card-badge settings-skill-project-badge">
                            {projectName}
                          </span>
                        </HoverHint>
                      )}
                      {!skill.valid && <span className="settings-card-badge warn">{t('skill.invalid')}</span>}
                      <span className="settings-skill-desc">{skill.description || skill.errors[0] || t('skills.noDescription')}</span>
                      <span className="settings-skill-path-mini">{skill.relativePath || skill.path}</span>
                    </button>
                    {skill.source && (
                      <div className="settings-skill-update-row">
                        <HoverHint label={skill.source.source} side="top">
                          <span className="settings-skill-source">{skill.source.source}</span>
                        </HoverHint>
                        {status?.hasUpdate && (
                          <>
                            <span className="settings-card-badge warn">{t('skills.updateAvailable')}</span>
                            <button
                              type="button"
                              className="btn"
                              disabled={updatingSkills.has(key)}
                              onClick={() => void updateSkill(skill)}
                            >
                              {updatingSkills.has(key) ? t('skills.updating') : t('skills.update')}
                            </button>
                          </>
                        )}
                        {status?.error && <span className="settings-skill-row-error">{status.error}</span>}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </section>

      <SkillPreviewModal skill={previewSkill} onClose={closePreview} />

      {showTargetPicker && (
        <DirectoryPicker
          title={t('skills.pickProject')}
          selectLabel={t('skills.installHere')}
          footerHint={t('skills.installHereHint', { path: PROJECT_SKILL_DIR })}
          initialPath={cwd}
          onPick={(path) => {
            setCwdOverride(path)
            rememberCwd(path)
            setShowTargetPicker(false)
          }}
          onClose={() => setShowTargetPicker(false)}
        />
      )}
    </div>
  )
}
