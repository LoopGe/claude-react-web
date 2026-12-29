// Leaf node renderers for the plugin panel tree (pure view components).

import type { ReactNode } from 'react'
import { Markdown } from '../../components/Markdown'
import { SettingsRow } from '../../components/SettingsRow'
import { Switch } from '../../components/Switch'
import { useCopy } from '../../hooks/useCopy'
import { useOverlayScrollbar } from '../../hooks/useOverlayScrollbar'
import { useSyncedCommitDraft } from '../../hooks/useSyncedCommitDraft'
import { useT } from '../../i18n/useT'
import type {
  PluginPanelChipItem,
  PluginPanelDistributionSegment,
  PluginPanelIconName,
  PluginPanelTone,
} from '../panel-ui-builders'
import { IconGlyph, usePanelRender } from './shared'

// ── Leaf components ──────────────────────────────────────────────────

export function CopyControl({
  value,
  label,
  copiedLabel,
  icon,
  focusId,
  className,
}: {
  value: string | (() => string)
  label: string
  copiedLabel?: string
  icon?: PluginPanelIconName
  focusId?: string
  className?: string
}) {
  const t = useT('pluginUi')
  const { copied, copy } = useCopy()
  const { recordFocus } = usePanelRender()
  const display = copied ? (copiedLabel ?? t('copy.done')) : label
  return (
    <span className="plugin-panel-copy-control">
      <button
        type="button"
        className={`btn-icon plugin-panel-icon-button${copied ? ' plugin-panel-copied' : ''}${className ? ` ${className}` : ''}`}
        aria-label={label}
        title={display}
        data-focus-id={focusId}
        onClick={() => {
          recordFocus(focusId)
          void copy(() => (typeof value === 'function' ? value() : value))
        }}
      >
        <IconGlyph name={copied ? 'check' : (icon ?? 'copy')} size={14} />
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {copied ? display : ''}
      </span>
    </span>
  )
}

export function CopyButtonNode({
  value,
  label,
  copiedLabel,
  icon,
  focusId,
}: {
  value: string | (() => string)
  label: string
  copiedLabel?: string
  icon?: PluginPanelIconName
  focusId?: string
}) {
  return (
    <CopyControl
      value={value}
      label={label}
      copiedLabel={copiedLabel}
      icon={icon}
      focusId={focusId}
    />
  )
}

export function PageNode({
  viewKey,
  label,
  children,
}: {
  viewKey?: string
  label?: string
  children: ReactNode
}) {
  const { recordScroll } = usePanelRender()
  const t = useT('pluginUi')
  const setOsRef = useOverlayScrollbar({ autoHide: 'leave' })
  return (
    <div
      className="side-page plugin-panel-page"
      role="region"
      aria-label={label ?? t('panel.label')}
      tabIndex={-1}
      data-view-key={viewKey}
      ref={setOsRef}
      onScroll={(event) => recordScroll(event.currentTarget.scrollTop)}
    >
      {children}
    </div>
  )
}

export function HeaderNode({
  title,
  count,
  subtitle,
  actions,
}: {
  title: string
  count?: number
  subtitle?: string
  actions?: ReactNode
}) {
  return (
    <header className="plugin-panel-header">
      <div className="plugin-panel-header-main">
        <div className="plugin-panel-title-row">
          <h2 className="plugin-panel-title">{title}</h2>
          {count !== undefined && <span className="plugin-panel-count">{count}</span>}
        </div>
        {subtitle !== undefined && subtitle !== '' && (
          <div className="plugin-panel-subtitle">{subtitle}</div>
        )}
      </div>
      {actions !== undefined && actions !== null && (
        <div className="plugin-panel-header-actions">{actions}</div>
      )}
    </header>
  )
}

export function IconButtonNode({
  icon,
  label,
  onClick,
  pressed,
  disabled,
  focusId,
}: {
  icon: PluginPanelIconName
  label: string
  onClick: () => void
  pressed?: boolean
  disabled?: boolean
  focusId?: string
}) {
  const { recordFocus } = usePanelRender()
  return (
    <button
      type="button"
      className="btn-icon plugin-panel-icon-button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      data-focus-id={focusId}
      onClick={() => {
        recordFocus(focusId)
        onClick()
      }}
    >
      <IconGlyph name={icon} size={14} />
    </button>
  )
}

export function ButtonNode({
  label,
  variant,
  icon,
  onClick,
  disabled,
  focusId,
}: {
  label: string
  variant?: 'default' | 'primary' | 'danger'
  icon?: PluginPanelIconName
  onClick: () => void
  disabled?: boolean
  focusId?: string
}) {
  const { recordFocus } = usePanelRender()
  const variantClass = variant === 'primary'
    ? ' btn-primary'
    : variant === 'danger'
      ? ' btn-danger'
      : ''
  return (
    <button
      type="button"
      className={`btn btn-sm plugin-panel-button${variantClass}`}
      disabled={disabled}
      data-focus-id={focusId}
      onClick={() => {
        recordFocus(focusId)
        onClick()
      }}
    >
      {icon && <IconGlyph name={icon} size={14} />}
      <span>{label}</span>
    </button>
  )
}

export function CardNode({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <section className="side-card plugin-panel-card" aria-label={label}>
      {children}
    </section>
  )
}

export function CardHeadNode({
  icon,
  tone: cardTone,
  title,
  titleVariant,
  titleAs,
  meta,
  badges,
  actions,
}: {
  icon?: PluginPanelIconName
  tone?: PluginPanelTone
  title: string
  titleVariant?: 'default' | 'mono'
  titleAs?: 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  meta?: string
  badges?: ReactNode
  actions?: ReactNode
}) {
  const TagName = titleAs ?? 'h3'
  return (
    <div className="plugin-panel-card-head">
      {icon && (
        <span
          className="plugin-panel-card-tile"
          data-tone={cardTone ?? 'neutral'}
          aria-hidden="true"
        >
          <IconGlyph name={icon} size={16} />
        </span>
      )}
      <div className="plugin-panel-card-titles">
        <div className="plugin-panel-card-title-row">
          <TagName
            className={`plugin-panel-card-title${titleVariant === 'mono' ? ' plugin-panel-mono' : ''}`}
          >
            {title}
          </TagName>
          {badges !== undefined && badges !== null && (
            <span className="plugin-panel-badges">{badges}</span>
          )}
        </div>
        {meta !== undefined && meta !== '' && (
          <div className="plugin-panel-card-meta">{meta}</div>
        )}
      </div>
      {actions !== undefined && actions !== null && (
        <div className="plugin-panel-card-actions">{actions}</div>
      )}
    </div>
  )
}

export function BadgeNode({
  text,
  tone: badgeTone,
  icon,
}: {
  text: string
  tone?: PluginPanelTone
  icon?: PluginPanelIconName
}) {
  return (
    <span className="status-badge plugin-panel-badge" data-tone={badgeTone ?? 'neutral'}>
      {icon && <span className="plugin-panel-badge-icon"><IconGlyph name={icon} size={12} /></span>}
      <span>{text}</span>
    </span>
  )
}

export function NoteNode({
  tone: noteTone,
  icon,
  text,
}: {
  tone?: PluginPanelTone
  icon?: PluginPanelIconName
  text: string
}) {
  return (
    <div
      className="plugin-panel-note"
      data-tone={noteTone ?? 'neutral'}
      role={noteTone === 'danger' ? 'alert' : undefined}
    >
      {icon && <span className="plugin-panel-note-icon" aria-hidden="true"><IconGlyph name={icon} size={14} /></span>}
      <span>{text}</span>
    </div>
  )
}

export function CaptionNode({ icon, text }: { icon?: PluginPanelIconName; text: string }) {
  return (
    <div className="plugin-panel-caption">
      {icon && <span aria-hidden="true"><IconGlyph name={icon} size={12} /></span>}
      <span>{text}</span>
    </div>
  )
}

export function SearchFieldNode({
  value,
  placeholder,
  ariaLabel,
  onInput,
  focusId,
}: {
  value: string
  placeholder: string
  ariaLabel: string
  onInput: (value: string) => void
  focusId?: string
}) {
  const { recordFocus } = usePanelRender()
  return (
    <label className="plugin-panel-search">
      <span className="plugin-panel-search-icon" aria-hidden="true">
        <IconGlyph name="search" size={14} />
      </span>
      <input
        className="input plugin-panel-search-input"
        type="search"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        data-focus-id={focusId}
        onFocus={() => recordFocus(focusId)}
        onChange={(event) => onInput(event.currentTarget.value)}
      />
    </label>
  )
}

export function SettingsGroupNode({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section className="settings-group plugin-panel-settings-group">
      <div className="settings-group-head">
        <h4>{title}</h4>
        {description !== undefined && description !== '' && (
          <span className="settings-group-desc">{description}</span>
        )}
      </div>
      {children}
    </section>
  )
}

export function SettingsRowNode({
  title,
  hint,
  stack,
  children,
}: {
  title: string
  hint?: ReactNode
  stack?: boolean
  children: ReactNode
}) {
  return (
    <SettingsRow title={title} hint={hint} stack={stack}>
      {children}
    </SettingsRow>
  )
}

export function SwitchNode({
  checked,
  label,
  onChange,
  disabled,
  focusId,
}: {
  checked: boolean
  label: string
  onChange: (next: boolean) => void
  disabled?: boolean
  focusId?: string
}) {
  return (
    <Switch
      checked={checked}
      label={label}
      disabled={disabled}
      focusId={focusId}
      onChange={onChange}
    />
  )
}

export function TextFieldNode({
  value,
  label,
  placeholder,
  onCommit,
  disabled,
  focusId,
}: {
  value: string
  label: string
  placeholder?: string
  onCommit: (next: string) => void
  disabled?: boolean
  focusId?: string
}) {
  const { recordFocus } = usePanelRender()
  const draft = useSyncedCommitDraft({ source: value, onCommit })
  return (
    <input
      type="text"
      className="input"
      aria-label={label}
      placeholder={placeholder}
      disabled={disabled}
      data-focus-id={focusId}
      onFocus={() => recordFocus(focusId)}
      {...draft.inputProps}
    />
  )
}

export function LinkButtonNode({
  label,
  onClick,
  disabled,
  focusId,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  focusId?: string
}) {
  const { recordFocus } = usePanelRender()
  return (
    <button
      type="button"
      className="settings-reset-link"
      disabled={disabled}
      data-focus-id={focusId}
      onClick={() => {
        recordFocus(focusId)
        onClick()
      }}
    >
      {label}
    </button>
  )
}

export function ChipsNode({
  ariaLabel,
  items,
}: {
  ariaLabel: string
  items: readonly PluginPanelChipItem[]
}) {
  const { recordFocus } = usePanelRender()
  return (
    <div className="plugin-panel-chips" role="group" aria-label={ariaLabel}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="plugin-panel-chip"
          aria-pressed={item.pressed === true}
          data-tone={item.tone ?? 'neutral'}
          data-focus-id={item.focusId}
          onClick={() => {
            recordFocus(item.focusId)
            item.onClick()
          }}
        >
          <span>{item.label}</span>
          {item.count !== undefined && (
            <span className="plugin-panel-chip-count">{item.count}</span>
          )}
        </button>
      ))}
    </div>
  )
}

export function ListNode({
  title,
  count,
  label,
  children,
}: {
  title: string
  count?: number
  label?: string
  children: ReactNode
}) {
  return (
    <section className="side-card plugin-panel-list" aria-label={label ?? title}>
      <div className="side-card-head plugin-panel-list-head">
        <h3 className="plugin-panel-list-title">{title}</h3>
        {count !== undefined && <span className="side-card-count plugin-panel-count">{count}</span>}
      </div>
      <div className="side-card-body plugin-panel-list-body">{children}</div>
    </section>
  )
}

export function GroupNode({
  title,
  count,
  tone: groupTone,
  children,
}: {
  title: string
  count?: number
  tone?: PluginPanelTone
  children: ReactNode
}) {
  return (
    <section className="plugin-panel-group">
      <div className="plugin-panel-group-head" data-tone={groupTone ?? 'neutral'}>
        <h4 className="plugin-panel-group-title">{title}</h4>
        {count !== undefined && <span className="plugin-panel-count">{count}</span>}
      </div>
      <div className="plugin-panel-group-rows">{children}</div>
    </section>
  )
}

export function RowPrimary({
  icon,
  rowTone,
  title,
  titleVariant,
  description,
  meta,
  badges,
}: {
  icon?: PluginPanelIconName
  rowTone?: PluginPanelTone
  title: string
  titleVariant?: 'default' | 'mono'
  description?: string
  meta?: readonly string[]
  badges?: ReactNode
}) {
  return (
    <>
      {icon && (
        <span className="plugin-panel-row-icon" data-tone={rowTone ?? 'neutral'} aria-hidden="true">
          <IconGlyph name={icon} size={14} />
        </span>
      )}
      <span className="plugin-panel-row-text">
        <span className="plugin-panel-row-title-row">
          <span className={`plugin-panel-row-title${titleVariant === 'mono' ? ' plugin-panel-mono' : ''}`}>
            {title}
          </span>
          {badges !== undefined && badges !== null && (
            <span className="plugin-panel-badges">{badges}</span>
          )}
        </span>
        {description !== undefined && description !== '' && (
          <span className="plugin-panel-row-desc">{description}</span>
        )}
        {meta !== undefined && meta.length > 0 && (
          <span className="plugin-panel-row-meta">{meta.join(' · ')}</span>
        )}
      </span>
    </>
  )
}

export function RowNode({
  icon,
  rowTone,
  title,
  titleVariant,
  description,
  meta,
  badges,
  trailing,
  chevron,
  onClick,
  selected,
  disabled,
  focusId,
}: {
  icon?: PluginPanelIconName
  rowTone?: PluginPanelTone
  title: string
  titleVariant?: 'default' | 'mono'
  description?: string
  meta?: readonly string[]
  badges?: ReactNode
  trailing?: ReactNode
  chevron?: boolean
  onClick?: () => void
  selected?: boolean
  disabled?: boolean
  focusId?: string
}) {
  const { recordFocus } = usePanelRender()
  const clickable = typeof onClick === 'function'
  const showChevron = chevron !== undefined ? chevron : clickable
  const primary = (
    <RowPrimary
      icon={icon}
      rowTone={rowTone}
      title={title}
      titleVariant={titleVariant}
      description={description}
      meta={meta}
      badges={badges}
    />
  )
  if (clickable) {
    return (
      <button
        type="button"
        className="plugin-panel-row plugin-panel-row-clickable"
        aria-current={selected ? 'true' : undefined}
        disabled={disabled}
        data-focus-id={focusId}
        onClick={() => {
          recordFocus(focusId)
          onClick()
        }}
      >
        {primary}
        {showChevron && (
          <span className="plugin-panel-row-chevron" aria-hidden="true">
            <IconGlyph name="chevronRight" size={14} />
          </span>
        )}
      </button>
    )
  }
  return (
    <div
      className="plugin-panel-row"
      data-selected={selected ? 'true' : undefined}
      aria-disabled={disabled ? 'true' : undefined}
      data-focus-id={focusId}
    >
      {primary}
      {trailing !== undefined && trailing !== null && (
        <span className="plugin-panel-row-trailing">{trailing}</span>
      )}
      {showChevron && (
        <span className="plugin-panel-row-chevron" aria-hidden="true">
          <IconGlyph name="chevronRight" size={14} />
        </span>
      )}
    </div>
  )
}

export function DistributionNode({
  segments,
  ariaLabel,
}: {
  segments: readonly PluginPanelDistributionSegment[]
  ariaLabel?: string
}) {
  const visible = segments.filter((segment) => segment.count > 0)
  return (
    <div className="plugin-panel-distribution" role="group" aria-label={ariaLabel}>
      <div className="plugin-panel-dist-bar" aria-hidden="true">
        {visible.map((segment, index) => (
          <span
            key={segment.key ?? `${segment.label}-${index}`}
            className="plugin-panel-dist-seg"
            data-tone={segment.tone ?? 'neutral'}
            style={{ flexGrow: segment.count }}
          />
        ))}
      </div>
      <ul className="plugin-panel-legend">
        {segments.map((segment, index) => (
          <li key={segment.key ?? `${segment.label}-${index}`} className="plugin-panel-legend-item">
            <span className="plugin-panel-dot" data-tone={segment.tone ?? 'neutral'} aria-hidden="true" />
            <span className="plugin-panel-legend-label">{segment.label}</span>
            <span className="plugin-panel-legend-count">{segment.count}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function CopyFieldNode({
  label,
  value,
  badges,
  copyable,
  focusId,
}: {
  label: string
  value: string
  badges?: ReactNode
  copyable?: boolean
  focusId?: string
}) {
  const t = useT('pluginUi')
  return (
    <div className="plugin-panel-copy-field">
      <span className="plugin-panel-copy-label">
        <span>{label}</span>
        {badges !== undefined && badges !== null && (
          <span className="plugin-panel-badges">{badges}</span>
        )}
      </span>
      <code className="plugin-panel-copy-value">{value}</code>
      {copyable !== false && (
        <CopyControl
          value={value}
          label={t('copy.aria', { label })}
          icon="copy"
          focusId={focusId}
          className="plugin-panel-copy-button"
        />
      )}
    </div>
  )
}

export function DetailHeaderNode({
  backLabel,
  onBack,
  actions,
  focusId,
}: {
  backLabel: string
  onBack: () => void
  actions?: ReactNode
  focusId?: string
}) {
  const { recordFocus } = usePanelRender()
  const resolvedFocusId = focusId ?? 'plugin-panel-back'
  return (
    <div className="plugin-panel-detail-header">
      <button
        type="button"
        className="btn btn-sm plugin-panel-back"
        data-focus-id={resolvedFocusId}
        onClick={() => {
          recordFocus(resolvedFocusId)
          onBack()
        }}
      >
        <IconGlyph name="chevronLeft" size={14} />
        <span>{backLabel}</span>
      </button>
      {actions !== undefined && actions !== null && (
        <div className="plugin-panel-detail-actions">{actions}</div>
      )}
    </div>
  )
}

export function MarkdownNode({ text }: { text: string }) {
  return (
    <div className="plugin-panel-markdown">
      <Markdown text={text} />
    </div>
  )
}

export function EmptyStateNode({
  icon,
  title,
  description,
  action,
}: {
  icon?: PluginPanelIconName
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="plugin-panel-empty" role="status">
      {icon && (
        <span className="plugin-panel-empty-icon" aria-hidden="true">
          <IconGlyph name={icon} size={20} />
        </span>
      )}
      <div className="plugin-panel-empty-title">{title}</div>
      {description !== undefined && description !== '' && (
        <div className="plugin-panel-empty-desc">{description}</div>
      )}
      {action !== undefined && action !== null && (
        <div className="plugin-panel-empty-action">{action}</div>
      )}
    </div>
  )
}

export function SkeletonNode({
  variant,
  label,
}: {
  variant?: 'list' | 'detail'
  label?: string
}) {
  const t = useT('pluginUi')
  const isDetail = variant === 'detail'
  return (
    <div
      className="plugin-panel-skeleton"
      role="status"
      aria-busy="true"
      aria-label={label ?? t('state.loading')}
    >
      {isDetail ? (
        <>
          <div className="skeleton-row plugin-panel-skeleton-head" />
          <div className="skeleton-row plugin-panel-skeleton-tall" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </>
      ) : (
        <div className="skeleton-group plugin-panel-skeleton-list">
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      )}
    </div>
  )
}

export function IconNode({ name, label }: { name: PluginPanelIconName; label?: string }) {
  return (
    <span
      className="plugin-panel-icon"
      role={label !== undefined ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
    >
      <IconGlyph name={name} size={14} />
    </span>
  )
}
