// Host renderer for the plugin panel tree (plugin API 2.10).
//
// Plugins return plain `PluginPanelNode` trees (built by `panel-ui-builders.ts`).
// This module owns every React component those nodes map to: host Markdown,
// host icons, host clipboard (`useCopy`/`writeClipboard`), host i18n and the
// existing `.side-page` / `.side-card` / `.btn` / `.md` primitives. The plugin
// never touches DOM, CSS or SVG.

import {
  createContext,
  createElement,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type FocusEvent,
  type ReactNode,
} from 'react'
import { Markdown } from '../components/Markdown'
import { SettingsRow } from '../components/SettingsRow'
import { Switch } from '../components/Switch'
import { useCopy } from '../hooks/useCopy'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useSyncedCommitDraft } from '../hooks/useSyncedCommitDraft'
import { useT } from '../i18n/useT'
import { ResourceLinkProvider } from '../resources/ResourceLinkContext'
import type {
  PluginSessionSettingValue,
  PluginSessionSettingsMap,
} from '../../shared/app-plugins/session-settings.js'
import { effectivePluginSessionSettings } from '../../shared/app-plugins/session-settings.js'
import type { PluginSessionSettingsContribution } from '../../shared/app-plugins/contributions.js'
import type { PluginPanelServices } from './panel-registry'
import { usePluginRegistry } from './usePluginRegistry'
import type {
  PluginPanelChipItem,
  PluginPanelDistributionSegment,
  PluginPanelIconName,
  PluginPanelNode,
  PluginPanelTone,
  PluginPanelView,
  PluginPanelViewContext,
  PluginPanelViewDefinition,
} from './panel-ui-builders'
import {
  IconAlertCircle,
  IconArrowLeft,
  IconBrain,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconCopy,
  IconDownload,
  IconExternalLink,
  IconFileText,
  IconFolder,
  IconInfo,
  IconLayers,
  IconLock,
  IconMessageCircle,
  IconNotebook,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconTrash,
  IconUser,
  IconX,
} from '../components/icons/ToolIcons'

type IconComponent = ComponentType<{ size?: number }>

const ICONS: Record<PluginPanelIconName, IconComponent> = {
  book: IconNotebook,
  message: IconMessageCircle,
  brain: IconBrain,
  refresh: IconRefresh,
  copy: IconCopy,
  check: IconCheck,
  search: IconSearch,
  close: IconX,
  alert: IconAlertCircle,
  info: IconInfo,
  chevronLeft: IconChevronLeft,
  chevronRight: IconChevronRight,
  chevronDown: IconChevronDown,
  arrowLeft: IconArrowLeft,
  externalLink: IconExternalLink,
  file: IconFileText,
  folder: IconFolder,
  clock: IconClock,
  tag: IconLayers,
  lock: IconLock,
  layers: IconLayers,
  settings: IconSettings,
  trash: IconTrash,
  plus: IconPlus,
  download: IconDownload,
  edit: IconPencil,
  user: IconUser,
}

function IconGlyph({ name, size = 14 }: { name: unknown; size?: number }) {
  const key = typeof name === 'string' && name in ICONS
    ? (name as PluginPanelIconName)
    : 'info'
  return createElement(ICONS[key], { size })
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function tone(value: unknown): PluginPanelTone | undefined {
  return value === 'neutral' || value === 'accent' || value === 'ok'
    || value === 'warn' || value === 'danger' || value === 'alt'
    ? (value as PluginPanelTone)
    : undefined
}

function fn(value: unknown): (() => void) | undefined {
  return typeof value === 'function' ? (value as () => void) : undefined
}

function isNode(value: unknown): value is PluginPanelNode {
  return !!value && typeof value === 'object'
    && typeof (value as { type?: unknown }).type === 'string'
    && !!(value as { props?: unknown }).props
    && typeof (value as { props?: unknown }).props === 'object'
}

/** Stable React key for a child: explicit node `key`, then `focusId`, then
 *  array index. */
function childKey(child: unknown, index: number): string {
  if (isNode(child)) {
    const key = str(child.props.key)
    if (key !== undefined) return key
    const focusId = str(child.props.focusId)
    if (focusId !== undefined) return focusId
  }
  return `i${index}`
}

interface PanelRenderActions {
  recordFocus(focusId?: string): void
  recordScroll(top: number): void
}

const PanelRenderContext = createContext<PanelRenderActions>({
  recordFocus: () => {},
  recordScroll: () => {},
})

function usePanelRender(): PanelRenderActions {
  return useContext(PanelRenderContext)
}

// ── Leaf components ──────────────────────────────────────────────────

function CopyControl({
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

function CopyButtonNode({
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

function PageNode({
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

function HeaderNode({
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

function IconButtonNode({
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

function ButtonNode({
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

function CardNode({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <section className="side-card plugin-panel-card" aria-label={label}>
      {children}
    </section>
  )
}

function CardHeadNode({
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

function BadgeNode({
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

function NoteNode({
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

function CaptionNode({ icon, text }: { icon?: PluginPanelIconName; text: string }) {
  return (
    <div className="plugin-panel-caption">
      {icon && <span aria-hidden="true"><IconGlyph name={icon} size={12} /></span>}
      <span>{text}</span>
    </div>
  )
}

function SearchFieldNode({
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

function SettingsGroupNode({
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

function SettingsRowNode({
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

function SwitchNode({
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

function TextFieldNode({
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

function LinkButtonNode({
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

function ChipsNode({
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

function ListNode({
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

function GroupNode({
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

function RowPrimary({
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

function RowNode({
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

function DistributionNode({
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

function CopyFieldNode({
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

function DetailHeaderNode({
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

function MarkdownNode({ text }: { text: string }) {
  return (
    <div className="plugin-panel-markdown">
      <Markdown text={text} />
    </div>
  )
}

function EmptyStateNode({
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

function SkeletonNode({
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

function IconNode({ name, label }: { name: PluginPanelIconName; label?: string }) {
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

// ── Tree switcher ────────────────────────────────────────────────────

function renderChildren(child: unknown): ReactNode {
  if (child === null || child === undefined || child === false) return null
  if (typeof child === 'string' || typeof child === 'number') return String(child)
  if (Array.isArray(child)) {
    return child.map((item, index) => (
      <Fragment key={childKey(item, index)}>{renderChildren(item)}</Fragment>
    ))
  }
  if (isNode(child)) return <HostNode node={child} />
  return null
}

function parseChipItems(raw: unknown): PluginPanelChipItem[] {
  if (!Array.isArray(raw)) return []
  const out: PluginPanelChipItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const id = str(record.id)
    if (!id) continue
    out.push({
      id,
      label: str(record.label) ?? id,
      count: num(record.count),
      tone: tone(record.tone),
      pressed: bool(record.pressed),
      onClick: fn(record.onClick) ?? (() => {}),
      focusId: str(record.focusId),
    })
  }
  return out
}

function parseSegments(raw: unknown): PluginPanelDistributionSegment[] {
  if (!Array.isArray(raw)) return []
  const out: PluginPanelDistributionSegment[] = []
  for (const segment of raw) {
    if (!segment || typeof segment !== 'object') continue
    const record = segment as Record<string, unknown>
    const label = str(record.label)
    const count = num(record.count)
    if (label === undefined || count === undefined) continue
    out.push({
      key: str(record.key),
      label,
      count: Math.max(0, count),
      tone: tone(record.tone),
    })
  }
  return out
}

function parseMeta(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
}

function HostNode({ node }: { node: PluginPanelNode }) {
  const props = node.props
  switch (node.type) {
    case 'page':
      return (
        <PageNode viewKey={str(props.viewKey)} label={str(props.label)}>
          {renderChildren(node.children)}
        </PageNode>
      )
    case 'header':
      return (
        <HeaderNode
          title={str(props.title) ?? ''}
          count={num(props.count)}
          subtitle={str(props.subtitle)}
          actions={renderChildren(props.actions)}
        />
      )
    case 'iconButton':
      return (
        <IconButtonNode
          icon={(str(props.icon) ?? 'info') as PluginPanelIconName}
          label={str(props.label) ?? ''}
          onClick={fn(props.onClick) ?? (() => {})}
          pressed={bool(props.pressed)}
          disabled={bool(props.disabled)}
          focusId={str(props.focusId)}
        />
      )
    case 'button':
      return (
        <ButtonNode
          label={str(props.label) ?? ''}
          variant={props.variant === 'primary' || props.variant === 'danger' ? props.variant : 'default'}
          icon={str(props.icon) as PluginPanelIconName | undefined}
          onClick={fn(props.onClick) ?? (() => {})}
          disabled={bool(props.disabled)}
          focusId={str(props.focusId)}
        />
      )
    case 'copyButton': {
      const value = typeof props.value === 'function'
        ? (props.value as () => string)
        : (str(props.value) ?? '')
      return (
        <CopyButtonNode
          value={value}
          label={str(props.label) ?? ''}
          copiedLabel={str(props.copiedLabel)}
          icon={str(props.icon) as PluginPanelIconName | undefined}
          focusId={str(props.focusId)}
        />
      )
    }
    case 'card':
      return <CardNode label={str(props.label)}>{renderChildren(node.children)}</CardNode>
    case 'cardHead':
      return (
        <CardHeadNode
          icon={str(props.icon) as PluginPanelIconName | undefined}
          tone={tone(props.tone)}
          title={str(props.title) ?? ''}
          titleVariant={props.titleVariant === 'mono' ? 'mono' : 'default'}
          titleAs={
            props.titleAs === 'h2' || props.titleAs === 'h4' || props.titleAs === 'h5' || props.titleAs === 'h6'
              ? props.titleAs
              : 'h3'
          }
          meta={str(props.meta)}
          badges={renderChildren(props.badges)}
          actions={renderChildren(props.actions)}
        />
      )
    case 'badge':
      return (
        <BadgeNode
          text={str(props.text) ?? ''}
          tone={tone(props.tone)}
          icon={str(props.icon) as PluginPanelIconName | undefined}
        />
      )
    case 'dot':
      return (
        <span
          className="plugin-panel-dot"
          data-tone={tone(props.tone) ?? 'neutral'}
          aria-hidden="true"
        />
      )
    case 'note':
      return (
        <NoteNode
          tone={tone(props.tone)}
          icon={str(props.icon) as PluginPanelIconName | undefined}
          text={str(props.text) ?? ''}
        />
      )
    case 'caption':
      return (
        <CaptionNode
          icon={str(props.icon) as PluginPanelIconName | undefined}
          text={str(props.text) ?? ''}
        />
      )
    case 'divider':
      return <div className="plugin-panel-divider" role="separator" />
    case 'searchField':
      return (
        <SearchFieldNode
          value={str(props.value) ?? ''}
          placeholder={str(props.placeholder) ?? ''}
          ariaLabel={str(props.ariaLabel) ?? ''}
          onInput={(typeof props.onInput === 'function' ? props.onInput : () => {}) as (value: string) => void}
          focusId={str(props.focusId)}
        />
      )
    case 'settingsGroup':
      return (
        <SettingsGroupNode
          title={str(props.title) ?? ''}
          description={str(props.description)}
        >
          {renderChildren(node.children)}
        </SettingsGroupNode>
      )
    case 'settingsRow':
      return (
        <SettingsRowNode
          title={str(props.title) ?? ''}
          hint={props.hint === undefined ? undefined : renderChildren(props.hint)}
          stack={bool(props.stack)}
        >
          {renderChildren(node.children)}
        </SettingsRowNode>
      )
    case 'switch':
      return (
        <SwitchNode
          checked={props.checked === true}
          label={str(props.label) ?? ''}
          onChange={(typeof props.onChange === 'function' ? props.onChange : () => {}) as (next: boolean) => void}
          disabled={bool(props.disabled)}
          focusId={str(props.focusId)}
        />
      )
    case 'textField':
      return (
        <TextFieldNode
          value={str(props.value) ?? ''}
          label={str(props.label) ?? ''}
          placeholder={str(props.placeholder)}
          onCommit={(typeof props.onCommit === 'function' ? props.onCommit : () => {}) as (next: string) => void}
          disabled={bool(props.disabled)}
          focusId={str(props.focusId)}
        />
      )
    case 'linkButton':
      return (
        <LinkButtonNode
          label={str(props.label) ?? ''}
          onClick={fn(props.onClick) ?? (() => {})}
          disabled={bool(props.disabled)}
          focusId={str(props.focusId)}
        />
      )
    case 'chips':
      return (
        <ChipsNode
          ariaLabel={str(props.ariaLabel) ?? ''}
          items={parseChipItems(props.items)}
        />
      )
    case 'list':
      return (
        <ListNode
          title={str(props.title) ?? ''}
          count={num(props.count)}
          label={str(props.label)}
        >
          {renderChildren(node.children)}
        </ListNode>
      )
    case 'group':
      return (
        <GroupNode
          title={str(props.title) ?? ''}
          count={num(props.count)}
          tone={tone(props.tone)}
        >
          {renderChildren(node.children)}
        </GroupNode>
      )
    case 'row':
      return (
        <RowNode
          icon={str(props.icon) as PluginPanelIconName | undefined}
          rowTone={tone(props.tone)}
          title={str(props.title) ?? ''}
          titleVariant={props.titleVariant === 'mono' ? 'mono' : 'default'}
          description={str(props.description)}
          meta={parseMeta(props.meta)}
          badges={renderChildren(props.badges)}
          trailing={renderChildren(props.trailing)}
          chevron={bool(props.chevron)}
          onClick={fn(props.onClick)}
          selected={bool(props.selected)}
          disabled={bool(props.disabled)}
          focusId={str(props.focusId)}
        />
      )
    case 'distribution':
      return (
        <DistributionNode
          segments={parseSegments(props.segments)}
          ariaLabel={str(props.ariaLabel)}
        />
      )
    case 'copyField':
      return (
        <CopyFieldNode
          label={str(props.label) ?? ''}
          value={str(props.value) ?? ''}
          badges={renderChildren(props.badges)}
          copyable={bool(props.copyable)}
          focusId={str(props.focusId)}
        />
      )
    case 'detailHeader':
      return (
        <DetailHeaderNode
          backLabel={str(props.backLabel) ?? ''}
          onBack={fn(props.onBack) ?? (() => {})}
          actions={renderChildren(props.actions)}
          focusId={str(props.focusId)}
        />
      )
    case 'markdown':
      return <MarkdownNode text={str(props.text) ?? ''} />
    case 'emptyState':
      return (
        <EmptyStateNode
          icon={str(props.icon) as PluginPanelIconName | undefined}
          title={str(props.title) ?? ''}
          description={str(props.description)}
          action={renderChildren(props.action)}
        />
      )
    case 'skeleton':
      return (
        <SkeletonNode
          variant={props.variant === 'detail' ? 'detail' : 'list'}
          label={str(props.label)}
        />
      )
    case 'icon':
      return (
        <IconNode
          name={(str(props.name) ?? 'info') as PluginPanelIconName}
          label={str(props.label)}
        />
      )
    default:
      console.warn(`[plugin-ui] unknown panel node type: ${String(node.type)}`)
      return null
  }
}

// ── View mount (lifecycle + focus/scroll restore) ────────────────────

export interface PluginPanelViewMountProps {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  services?: PluginPanelServices
  /** The session's explicit per-plugin settings map (`SessionInfo.pluginSettings`). */
  pluginSettings?: PluginSessionSettingsMap
  /** Whether the session accepts settings writes (running, not terminated). */
  settingsEditable?: boolean
  close: () => void
  definition: PluginPanelViewDefinition
}

const EMPTY_SESSION_SETTINGS_SECTIONS: readonly PluginSessionSettingsContribution[] = []

interface LiveSettings {
  readonly effective: Readonly<Record<string, PluginSessionSettingValue>>
  readonly explicit: Readonly<Record<string, PluginSessionSettingValue>>
}

interface ViewRuntime {
  view: PluginPanelView | null
  active: boolean
  render: () => void
}

function findFocusTarget(container: HTMLElement, remembered?: string): HTMLElement | null {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>('[data-focus-id]'))
  if (remembered !== undefined) {
    const match = candidates.find((el) => el.getAttribute('data-focus-id') === remembered)
    if (match) return match
    // The remembered control is gone: fall back to the page root rather than
    // stealing focus onto an unrelated button.
    return container.querySelector<HTMLElement>('.plugin-panel-page')
  }
  if (candidates.length > 0) return candidates[0]
  const fallback = container.querySelector<HTMLElement>(
    '.plugin-panel-back, button:not(:disabled), input, [href], [tabindex]:not([tabindex="-1"])',
  )
  if (fallback) return fallback
  return container.querySelector<HTMLElement>('.plugin-panel-page')
}

export function PluginPanelViewMount({
  pluginId,
  panelId,
  sessionId,
  cwd,
  services,
  pluginSettings,
  settingsEditable,
  close,
  definition,
}: PluginPanelViewMountProps) {
  const t = useT('pluginUi')
  const registry = usePluginRegistry()
  // Read the reactive list (not the ref-backed `get`, which lags one effect
  // behind a snapshot/contributions change) so a plugin toggle or a shadowed
  // memory-provider suppression updates the view's settings immediately.
  const pluginInfo = useMemo(
    () => registry.plugins.find((p) => p.id === pluginId),
    [registry.plugins, pluginId],
  )
  const sections = useMemo(
    () =>
      pluginInfo?.enabled && pluginInfo.compatible
        ? pluginInfo.contributions.sessionSettings
        : EMPTY_SESSION_SETTINGS_SECTIONS,
    [pluginInfo],
  )
  const liveSettings = useMemo<LiveSettings | undefined>(() => {
    if (sections.length === 0) return undefined
    const explicit = pluginSettings?.[pluginId] ?? {}
    return {
      effective: effectivePluginSessionSettings(sections, explicit),
      explicit: { ...explicit },
    }
  }, [sections, pluginSettings, pluginId])
  const editable = settingsEditable === true
  const liveRef = useRef({
    cwd,
    services,
    close,
    sessionSettings: liveSettings,
    settingsEditable: editable,
  })

  const [tree, setTree] = useState<PluginPanelNode | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [version, setVersion] = useState(0)
  const runtimeRef = useRef<ViewRuntime | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const scrollByKeyRef = useRef(new Map<string, number>())
  const focusByKeyRef = useRef(new Map<string, string>())
  const activeViewKeyRef = useRef<string | undefined>(undefined)
  const seenViewKeyRef = useRef(false)

  const invalidate = useCallback(() => {
    if (runtimeRef.current?.active) setVersion((v) => v + 1)
  }, [])

  // Create/dispose the plugin view per (plugin, panel, session, registration).
  // `services`/`cwd` are deliberately NOT dependencies: they are live getters.
  useLayoutEffect(() => {
    let active = true
    scrollByKeyRef.current.clear()
    focusByKeyRef.current.clear()
    activeViewKeyRef.current = undefined
    seenViewKeyRef.current = false
    const runtime: ViewRuntime = {
      view: null,
      active: true,
      render: () => {},
    }
    runtimeRef.current = runtime
    const context: PluginPanelViewContext = {
      pluginId,
      panelId,
      sessionId,
      get cwd() {
        return liveRef.current.cwd
      },
      get services() {
        return liveRef.current.services
      },
      get sessionSettings() {
        return liveRef.current.sessionSettings?.effective
      },
      get explicitSessionSettings() {
        return liveRef.current.sessionSettings?.explicit
      },
      get sessionSettingsEditable() {
        return liveRef.current.settingsEditable
      },
      invalidate,
      close() {
        liveRef.current.close()
      },
    }
    runtime.render = () => {
      if (!active) return
      const view = runtime.view
      if (!view) return
      try {
        const next = view.render()
        if (!isNode(next)) throw new Error('panel view render() must return a tree node')
        if (active) {
          setTree(next)
          setError(null)
        }
      } catch (err) {
        console.error(`[plugin:${pluginId}] panel view '${panelId}' render failed`, err)
        if (active) setError(err)
      }
    }
    try {
      runtime.view = definition.create(context)
      runtime.render()
    } catch (err) {
      console.error(`[plugin:${pluginId}] panel view '${panelId}' create failed`, err)
      // Report create failures asynchronously so the effect body itself stays
      // side-effect-only (and a mount/unmount race cannot set state on a gone
      // component).
      if (active) {
        queueMicrotask(() => {
          if (active) setError(err)
        })
      }
    }
    return () => {
      active = false
      runtime.active = false
      if (runtimeRef.current === runtime) runtimeRef.current = null
      try {
        runtime.view?.dispose?.()
      } catch (err) {
        console.error(`[plugin:${pluginId}] panel view '${panelId}' dispose failed`, err)
      }
    }
  }, [pluginId, panelId, sessionId, definition, invalidate])

  // Invalidate requests re-run render() without recreating the view.
  useEffect(() => {
    if (version === 0) return
    runtimeRef.current?.render()
  }, [version])

  // Live services/cwd/settings changes (locale, toast, cwd relocation, a
  // session-settings write broadcast) re-render the tree through the same
  // view; state/focus/IME are retained.
  useEffect(() => {
    const prev = liveRef.current
    const changed =
      prev.cwd !== cwd ||
      prev.services !== services ||
      prev.sessionSettings !== liveSettings ||
      prev.settingsEditable !== editable
    liveRef.current = {
      cwd,
      services,
      close,
      sessionSettings: liveSettings,
      settingsEditable: editable,
    }
    if (changed) runtimeRef.current?.render()
  }, [cwd, services, close, liveSettings, editable])

  const pageViewKey = useMemo(() => {
    if (!tree || tree.type !== 'page') return undefined
    return str(tree.props.viewKey)
  }, [tree])

  // Save/restore scroll and move focus when the page viewKey changes. The
  // first observed view is the initial view and does not steal focus.
  useLayoutEffect(() => {
    const next = pageViewKey
    if (!seenViewKeyRef.current) {
      if (next !== undefined) {
        seenViewKeyRef.current = true
        activeViewKeyRef.current = next
      }
      return
    }
    if (next === activeViewKeyRef.current) return
    const root = rootRef.current
    const pageEl = root?.querySelector<HTMLElement>('.plugin-panel-page') ?? null
    // The page element is reused across viewKey swaps, so its scrollTop after
    // React commits belongs to the NEW view (and may be clamped). The outgoing
    // view's scroll is recorded by PageNode's onScroll handler; never re-read
    // the post-commit element to save it.
    activeViewKeyRef.current = next
    if (!pageEl) return
    if (next !== undefined) {
      pageEl.scrollTop = scrollByKeyRef.current.get(next) ?? 0
      const remembered = focusByKeyRef.current.get(next)
      const target = findFocusTarget(pageEl, remembered) ?? pageEl
      try {
        target.focus({ preventScroll: true })
      } catch {
        // focus can refuse while the panel is hidden; scroll restore still ran
      }
    }
  }, [pageViewKey])

  const recordFocus = useCallback((focusId?: string) => {
    if (focusId === undefined) return
    const key = activeViewKeyRef.current
    if (key === undefined) return
    focusByKeyRef.current.set(key, focusId)
  }, [])

  const recordScroll = useCallback((top: number) => {
    const key = activeViewKeyRef.current
    if (key === undefined) return
    scrollByKeyRef.current.set(key, top)
  }, [])

  const actions = useMemo<PanelRenderActions>(
    () => ({ recordFocus, recordScroll }),
    [recordFocus, recordScroll],
  )

  const handleFocusCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const target = event.target as Element | null
    const focusEl = target?.closest?.('[data-focus-id]')
    const focusId = focusEl?.getAttribute('data-focus-id') ?? undefined
    recordFocus(focusId)
  }, [recordFocus])

  return (
    <ResourceLinkProvider
      sessionId={sessionId}
      baseDir={cwd ?? undefined}
      openExternalLinksInBrowser
    >
      <PanelRenderContext.Provider value={actions}>
        <div
          ref={rootRef}
          className="plugin-panel-view"
          onFocusCapture={handleFocusCapture}
        >
          {error
            ? (
              <div className="plugin-panel-error" role="alert">
                {t('state.error')}
              </div>
            )
            : tree
              ? <HostNode node={tree} />
              : null}
        </div>
      </PanelRenderContext.Provider>
    </ResourceLinkProvider>
  )
}
