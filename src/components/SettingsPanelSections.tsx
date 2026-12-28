// SettingsPanel leaf cards extracted from SettingsPanel.tsx:
// loaded-skill rows, session skill policy card, and MCP server card.

import { useMemo, useState, type CSSProperties } from 'react'
import { HoverHint } from './HoverHint'
import type { McpServerStatus, SessionInfo, SessionSkillOverride, SkillFrontmatter } from '../types'

import { skillScopePrecedence, type SkillRecord } from '../../shared/skills'
import { classifyControlError } from '../../shared/control-errors'
import { useControlErrorText } from '../i18n/errorText'
import { mcpDiagnostic } from '../../shared/mcp-types'
import { McpToolRow } from './McpToolsList'
import { CopyButton } from './ToolCard'
import { IconChevronUp, IconChevronDown, IconLoader, IconSparkles } from './icons/ToolIcons'
import { EmptyState } from './EmptyState'
import { AnimatedCollapse } from './AnimatedCollapse'
import { useT } from '../i18n/useT'
import type { TFunction } from '../i18n/useT'
import { SkillPreviewModal } from './settings/SkillPreviewModal'
import { useSkillPreview } from '../hooks/useSkillPreview'
import { useSkillList } from '../hooks/useSkillList'

import { formatTokens } from '../utils/format'
import { Checkbox, Radio } from './ui/FormControls'

// Session-scoped leaves only. Agent definitions and server performance
// metrics are app-wide and live in GlobalSettingsModal.

// ── Loaded-skill rows (Skills tab) ─────────────────────────────────
//
// The token breakdown's rows double as the entry point to the shared
// skill preview modal. Each row name is resolved against the filesystem
// skill list (useSkillList, same source the policy card's allowlist uses)
// to learn its scope for the content fetch. Plugin-bundled skills are
// not in that list — and must never borrow a same-named filesystem
// record's content, so rows the CLI marks as plugin skills (source
// 'plugin', or the pluginName sidecar) stay plain text. Same-name
// filesystem collisions resolve by the shared scope precedence, mirroring
// the policy card's de-dup rule (the provider loads the winning copy when
// one shadows the other); the opaque `source` value is otherwise unused — it
// is an SDK identifier like 'userSettings' / 'syncedSkills', not a scope.

export function LoadedSkillsRows({ rows, cwd }: { rows: SkillFrontmatter[]; cwd?: string }) {
  const t = useT('settingsPanel')
  const { skills: fsSkills, error: listError } = useSkillList(cwd)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const { preview, open: openRecord, close } = useSkillPreview(cwd)

  const byName = useMemo(() => {
    const map = new Map<string, SkillRecord>()
    for (const s of fsSkills) {
      // Mirroring the native catalog: invalid records never shadow valid ones.
      const existing = map.get(s.name)
      if (
        !existing
        || (s.valid && !existing.valid)
        || (s.valid === existing.valid && skillScopePrecedence(s.scope) > skillScopePrecedence(existing.scope))
      ) map.set(s.name, s)
    }
    return map
  }, [fsSkills])

  const openPreview = (record: SkillRecord) => {
    setPreviewError(null)
    // useSkillPreview already formats the failure message.
    openRecord(record).catch((e: unknown) => {
      setPreviewError((e as Error).message)
    })
  }

  return (
    <>
      {rows.map((s, i) => {
        const record = s.pluginName || s.source === 'plugin' ? undefined : byName.get(s.name)
        const cells = (
          <>
            <code>{s.name}</code>
            <span className="settings-kv-source">{s.source}</span>
            <span className="settings-kv-tokens">{formatTokens(s.tokens)}</span>
          </>
        )
        return record ? (
          <button
            key={`${s.name}:${s.source}:${i}`}
            type="button"
            className="settings-kv-row settings-kv-row-clickable"
            onClick={() => openPreview(record)}
          >
            {cells}
          </button>
        ) : (
          <div key={`${s.name}:${s.source}:${i}`} className="settings-kv-row">{cells}</div>
        )
      })}
      {listError && (
        <span className="hint">{t('panel.skills.listError', { error: listError })}</span>
      )}
      {previewError && <span className="hint">{previewError}</span>}
      <SkillPreviewModal skill={preview} onClose={close} />
    </>
  )
}

// ── Session skill policy card ─────────────────────────────────────
//
// Per-session override of the global skill loading policy. Mirrors the
// Extensions → Skills pane visually so both pages feel like one
// system, but adds two extra options that only make sense at the session
// scope:
//   - Inherit  : follow the server-wide config (the implicit default).
//   - Disabled : force every skill 'off' for this session, regardless of
//                the global mode.
// Plus the same default / all / allowlist trio as the global card.
//
// RAM-only by design (see shared/skills.ts SessionSkillOverride): pinning
// a session-level override is a "for the current run" gesture; it resets
// when the live Query is unloaded so multi-panel users can run two
// sessions side-by-side with different skill policies without having to
// remember to clear them.

import { SESSION_SKILL_OPTION_KINDS, overrideToKind, kindToOverride, type SessionSkillKind } from './settings/session-skill-helpers'

export function SessionSkillPolicyCard({
  session,
  disabled,
  onApply,
}: {
  session: SessionInfo
  disabled: boolean
  onApply: (override: SessionSkillOverride) => Promise<void>
}) {
  const t = useT('settingsPanel')
  // The skill set + current global policy, scoped to session.cwd so
  // project-only skills surface in the allowlist for the right workspace.
  // Shared read via useSkillList (re-runs when cwd changes).
  const {
    skills: allSkills,
    policy: globalPolicy,
    loaded,
    error,
  } = useSkillList(session.cwd)
  // The allowlist only offers valid skills; the loaded-rows copy keeps invalid
  // ones previewable on purpose (the modal shows why). Native discovers every
  // writable root plus plugin skills, so no scope filter is needed.
  const skills = useMemo(
    () => allSkills.filter((s) => s.valid),
    [allSkills],
  )

  const override = session.skillOverride
  const kind = overrideToKind(override)
  const currentAllowlist = useMemo(() => {
    if (override?.kind === 'mode' && override.mode === 'allowlist') {
      return override.allowlist ?? []
    }
    return []
  }, [override])
  const allowlistSet = useMemo(() => new Set(currentAllowlist), [currentAllowlist])

  // Skill names ordered by scope precedence (project-level first — the more
  // local / opinionated surface) then alpha, mirroring the global Skills tab.
  const skillNames = useMemo(() => {
    const names = skills
      .slice()
      .sort((a, b) => {
        if (a.scope !== b.scope) return skillScopePrecedence(b.scope) - skillScopePrecedence(a.scope)
        return a.name.localeCompare(b.name)
      })
      .map((s) => s.name)
    // De-duplicate (a project skill can shadow a user skill of the same
    // name; the SDK uses one of them but the user only needs one checkbox).
    return [...new Set(names)]
  }, [skills])

  const onPickKind = (next: SessionSkillKind) => {
    if (next === kind) return
    void onApply(kindToOverride(next, currentAllowlist))
  }

  const toggleAllow = (name: string) => {
    const set = new Set(currentAllowlist)
    if (set.has(name)) set.delete(name); else set.add(name)
    void onApply(kindToOverride('allowlist', [...set]))
  }

  // Effective hint — what the SDK is actually loading right now. Mirrors
  // the resolveEffectiveSkillPolicy logic used on the server (inherit ⇒
  // follow global; everything else ⇒ this session's pin).
  const effectiveHint = useMemo(() => {
    if (kind === 'disabled') return t('panel.effective.disabled')
    if (kind === 'inherit') {
      if (!globalPolicy) return t('panel.effective.inheritLoading')
      const m = globalPolicy.mode
      if (m === 'allowlist') return t('panel.effective.inheritAllowlist', { count: globalPolicy.enabledSkills.length })
      if (m === 'all') return t('panel.effective.inheritAll')
      return t('panel.effective.inheritDefault')
    }
    if (kind === 'allowlist') {
      return t('panel.effective.allowlist', { count: currentAllowlist.length, total: skillNames.length })
    }
    if (kind === 'all') return t('panel.effective.all')
    return t('panel.effective.default')
  }, [kind, globalPolicy, currentAllowlist, skillNames, t])

  return (
    // Plain wrapper — the Skills tab's .settings-group provides the card
    // chrome (border/background/head) and the title now lives in its
    // settings-group-head. The old .settings-skill-policy-card class is gone:
    // the global settings modal's Skills tab converted to groups too.
    <div>
      <div className="settings-skill-mode-grid">
        {SESSION_SKILL_OPTION_KINDS.map((option) => (
          <label
            key={option}
            className={`settings-skill-mode-card${kind === option ? ' active' : ''}`}
          >
            <Radio
              name={`session-skill-${session.id}`}
              checked={kind === option}
              disabled={disabled}
              onChange={() => onPickKind(option)}
            />
            <span>
              <strong>{t(`panel.skillOpt.${option}`)}</strong>
              <small>{t(`panel.skillOpt.${option}Desc`)}</small>
            </span>
          </label>
        ))}
      </div>
      <span className="hint u-block u-mt-2">{effectiveHint}</span>
      {kind === 'allowlist' && (
        <div className="settings-skill-allowlist">
          {!loaded && <div className="settings-empty-note">{t('panel.skillPolicy.loading')}</div>}
          {loaded && error && <div className="settings-empty-note">{t('panel.skillPolicy.loadError', { error })}</div>}
          {loaded && !error && skillNames.length === 0 && (
            <EmptyState icon={<IconSparkles size={16} />} title={t('panel.skillPolicy.noneForWorkspace')} />
          )}
          {skillNames.map((name) => (
            <label
              key={name}
              className={`settings-skill-check${allowlistSet.has(name) ? ' active' : ''}`}
            >
              <Checkbox
                checked={allowlistSet.has(name)}
                disabled={disabled}
                onChange={() => toggleAllow(name)}
              />
              <span>{name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

// Map MCP server status to existing semantic theme tokens. Keeps light/dark
// parity (CLAUDE.md forbids hardcoded hex in components — every colour must
// resolve via a CSS variable defined in both :root and [data-theme="light"]).
const STATUS_COLORS: Record<string, string> = {
  connected: 'var(--ok)',
  failed: 'var(--danger)',
  'needs-auth': 'var(--warn)',
  disabled: 'var(--fg-muted)',
  pending: 'var(--accent)',
}

/** Provenance badge for one MCP server card: tone class + tooltip. The boxed
 *  groups on the tab are the primary distinction; this badge marks a
 *  host-registered in-process server (`source: 'sdk'`) with the same green
 *  tone the built-in tool servers use elsewhere. Null for a spawned or
 *  remote server, which carries no source marker. */
function sourceBadgeOf(
  server: McpServerStatus,
  t: TFunction<'settingsPanel'>,
): { className: string; text: string; title: string } | null {
  if (server.source !== 'sdk') return null
  return {
    className: 'settings-card-badge built-in',
    text: t('panel.mcp.inProcess'),
    title: t('panel.mcp.inProcessTitle'),
  }
}

/** Failed-state panel for McpServerCard. Layers three kinds of guidance over
 *  the raw CLI error, which is transport-level text ("Connection closed") and
 *  never carries the real cause (the CLI swallows MCP-server stderr):
 *  1. The shared classifier's title/hint when the message matches a known
 *     pattern — unknown messages keep the raw text only, no invented reasons.
 *  2. The raw error itself, always.
 *  3. A self-diagnosis block — the runnable start command (stdio) or the
 *     endpoint URL (http/sse) — since running it in a terminal is how the
 *     real cause (npm E401, crash on boot, unreachable host …) shows. */
function McpFailedPanel({ error, config }: { error: string; config?: unknown }) {
  const t = useT('settingsPanel')
  const info = classifyControlError(error)
  const text = useControlErrorText(info)
  const diag = mcpDiagnostic(config)
  return (
    <>
      {text && <div className="settings-card-error-title">{text.title}</div>}
      <div className="settings-card-error">{error}</div>
      {text && <div className="settings-card-error-hint">{text.hint}</div>}
      {diag && (
        <>
          <div className="settings-mcp-diagnostic">
            <code>{diag.value}</code>
            <CopyButton getValue={() => diag.value} label={t('panel.mcp.copy')} />
          </div>
          <div className="settings-mcp-diagnostic-hint">
            {diag.kind === 'command'
              ? t('panel.mcp.runInTerminal')
              : t('panel.mcp.checkEndpoint')}
          </div>
        </>
      )}
    </>
  )
}

export function McpServerCard({
  server,
  isGlobal,
  provenanceKnown = true,
  onReconnect,
  onToggle,
  disabled,
  pending,
}: {
  server: McpServerStatus
  isGlobal: boolean
  /** False only in the store-error fallback box, where global membership is
   *  unknown — the by-elimination "session" badge would then be a guess. */
  provenanceKnown?: boolean
  onReconnect: (name: string) => void
  onToggle: (name: string, enabled: boolean) => void
  disabled: boolean
  pending: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const t = useT('settingsPanel')
  const color = STATUS_COLORS[server.status] ?? 'var(--fg-muted)'
  const sourceBadge = sourceBadgeOf(server, t)
  // Allow reconnecting any server that isn't disabled — even a healthy
  // `connected` one, since users sometimes need to force a refresh (e.g. the
  // upstream server changed its tool set). Disabled servers use Enable instead.
  const canReconnect = server.status !== 'disabled'
  const canDisable = server.status !== 'disabled'
  const canEnable = server.status === 'disabled'
  const inert = disabled || pending

  return (
    <div className="settings-card">
      <div className="settings-card-head">
        <span className="settings-card-dot" style={{ '--dot': color } as CSSProperties} />
        <span className="settings-card-name">
          {server.name}
          {isGlobal && (
            <HoverHint label={t('panel.mcp.globalBadgeHint')} side="top">
              <span className="settings-card-badge global">{t('panel.mcp.globalBadge')}</span>
            </HoverHint>
          )}
          {sourceBadge && (
            <HoverHint label={sourceBadge.title} side="top" disabled={!sourceBadge.title}>
              <span className={sourceBadge.className}>{sourceBadge.text}</span>
            </HoverHint>
          )}
          {provenanceKnown && !isGlobal && !server.source && (
            // No global-membership and no SDK-reported scope: the card can
            // only come from a session-inline injection (dynamic set or an
            // agent definition's inline servers). By-elimination, but a
            // deterministic bucket — see the partition memo above.
            <HoverHint label={t('panel.mcp.sessionBadgeHint')} side="top">
              <span className="settings-card-badge session">{t('panel.mcp.sessionBadge')}</span>
            </HoverHint>
          )}
        </span>
        {server.tools && (
          <span className="settings-card-meta">{server.tools.length} {t.plural('panel.mcp.toolSuffix', server.tools.length)}</span>
        )}
        {canReconnect && (
          <button className="btn btn-xs" onClick={() => onReconnect(server.name)} disabled={inert}>
            {t('panel.mcp.reconnect')}
          </button>
        )}
        {pending ? (
          // While a toggle or reconnect is in flight, hide both Disable/Enable
          // and show a spinner. Re-rendering the *other* button (status flips
          // optimistically) would be confusing — e.g. clicking Disable then
          // seeing a spinning Enable. A dedicated spinner avoids that ambiguity.
          <span className="settings-card-pending" aria-label={t('panel.updating')}>
            <IconLoader size={12} className="settings-card-spin" />
          </span>
        ) : (
          <>
            {canDisable && (
              <button className="btn btn-xs" onClick={() => onToggle(server.name, false)} disabled={inert}>
                {t('panel.mcp.disable')}
              </button>
            )}
            {canEnable && (
              <button className="btn btn-xs" onClick={() => onToggle(server.name, true)} disabled={inert}>
                {t('panel.mcp.enable')}
              </button>
            )}
          </>
        )}
        {server.tools && server.tools.length > 0 && (
          <button className="btn btn-xs" onClick={() => setExpanded(!expanded)} aria-label={expanded ? t('panel.collapse') : t('panel.expand')} aria-expanded={expanded}>
            {expanded ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
          </button>
        )}
      </div>
      {server.status === 'failed' && server.error ? (
        <McpFailedPanel error={server.error} config={server.config} />
      ) : (
        server.error && <div className="settings-card-error">{server.error}</div>
      )}
      {server.status === 'needs-auth' && (
        <div className="settings-card-desc">
          {t('panel.mcp.authorizationRequired')}
        </div>
      )}
      <AnimatedCollapse open={expanded && !!server.tools}>
        <div className="settings-card-body">
          {server.tools?.map((t) => (
            <McpToolRow key={t.name} tool={t} />
          ))}
        </div>
      </AnimatedCollapse>
    </div>
  )
}

