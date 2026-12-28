// Memory plugin — client half.
//
// A `session.side` page that renders the memory audit panel through the host's
// plugin API 2.10 view API. The plugin owns RPC (`audit` / `file`), snapshot
// state, search/filter/detail selection and error/loading state; everything
// visual is a plain `host.ui` tree the host renders with its own React
// components (cards, rows, Markdown, icons, clipboard, focus/scroll).

import type {
  PluginClientHostApi,
  PluginPanelChild,
  PluginPanelChipItem,
  PluginPanelDistributionSegment,
  PluginPanelIconName,
  PluginPanelNode,
  PluginPanelTone,
  PluginPanelView,
  PluginPanelViewContext,
} from '../../../packages/plugin-api/src/client.js'
import type { PluginSessionSettingsContribution } from '../../../shared/app-plugins/contributions.js'
import manifest from '../crw-plugin.json'

/** English fallbacks for the plugin-panel dictionary keys used by this panel.
 *  The host translator wins when present; this table keeps the bundle
 *  standalone and is parity-tested against `shared/i18n` in `client.test.ts`. */
export const MEMORY_COPY = {
  'memory.title': 'Memory',
  'memory.refresh': 'Refresh',
  'memory.loading': 'Loading…',
  'memory.loadingSubtitle': 'Reading the memory store…',
  'memory.subtitle': 'Learned long-term memory',
  'memory.updatedAt': 'Updated {ago}',
  'memory.indexLabel': 'Memory index',
  'memory.indexBadge': 'Index',
  'memory.indexMeta': '{lines} lines · {bytes}',
  'memory.indexMissing': 'MEMORY.md — missing',
  'memory.truncated': 'truncated',
  'memory.pathOwn': 'This project',
  'memory.copyContent': 'Copy content',
  'memory.searchPlaceholder': 'Search file names or descriptions…',
  'memory.searchAria': 'Search memory',
  'memory.filterAria': 'Filter by type',
  'memory.filterAll': 'All',
  'memory.typeBreakdown': 'Memory types',
  'memory.type.project': 'Project',
  'memory.type.feedback': 'Feedback',
  'memory.type.reference': 'Reference',
  'memory.type.user': 'User',
  'memory.type.other': 'Other',
  'memory.filesTitle': 'Memory files',
  'memory.noMatch': 'No matching memories',
  'memory.noMatchDesc': 'Try another keyword, or clear the type filter.',
  'memory.emptyTitle': 'No memories yet',
  'memory.emptyDesc':
    'The assistant saves durable preferences, project conventions and references here during conversation, and recalls them in later sessions.',
  'memory.back': 'All memories',
  'memory.footer': 'Read-only view · Memories are written by the assistant in conversation',
  'memory.truncatedNote': 'Preview truncated ({bytes} total).',
  'memory.fileNotFound': 'File not found.',
  'memory.fileLoadError': 'Could not load this memory file.',
  'memory.loadError': 'Could not load the memory store.',
  'memory.retry': 'Retry',
  'memory.justNow': 'just now',
  'memory.settings.reset': 'Reset (use default)',
  'memory.settings.notSet': 'Not set (using default).',
  'memory.settings.isEnabled': 'Enabled.',
  'memory.settings.isDisabled': 'Disabled.',
  'memory.settings.descResume': 'Resume the session to change these settings.',
  'memory.settings.updateFailed': 'Could not update memory settings.',
} as const

type CopyKey = keyof typeof MEMORY_COPY
type CopyParams = Record<string, string | number>

type MemoryType = 'project' | 'feedback' | 'reference' | 'user'
type DisplayType = MemoryType | 'other'
type FilterId = 'all' | DisplayType

const MEMORY_TYPES: readonly MemoryType[] = ['project', 'feedback', 'reference', 'user']
const TYPE_ORDER: readonly DisplayType[] = [...MEMORY_TYPES, 'other']

const TYPE_META: Record<DisplayType, { icon: PluginPanelIconName; tone: PluginPanelTone }> = {
  project: { icon: 'folder', tone: 'accent' },
  feedback: { icon: 'message', tone: 'warn' },
  reference: { icon: 'book', tone: 'alt' },
  user: { icon: 'user', tone: 'ok' },
  other: { icon: 'file', tone: 'neutral' },
}

interface MemoryFileEntry {
  filename: string
  path: string
  source: string
  bytes: number
  mtimeMs: number
  description: string | null
  memoryType: string | null
}

interface ExternalStore {
  id: string
  title: unknown
  dir: string
}

interface MemoryStoreSnapshot {
  ownDir: string
  externalStores: ExternalStore[]
  index: { path: string; bytes: number; lines: number; truncated: boolean; mtimeMs: number } | null
  files: MemoryFileEntry[]
}

interface MemoryFileResponse {
  source: string
  name: string
  content: string
  truncated: boolean
  bytes: number
}

type PanelView = { kind: 'list' } | { kind: 'detail'; file: MemoryFileEntry }

interface DetailState {
  status: 'loading' | 'ready' | 'missing' | 'error'
  content: string | null
  truncated: boolean
  bytes: number
  error: string | null
}

/** Settings schema read from the plugin's own manifest — single source for
 *  keys, types, defaults, titles, descriptions and placeholders. The host
 *  still owns validation and persistence for these declared values. */
const SETTINGS_SECTIONS: readonly PluginSessionSettingsContribution[] =
  ((manifest as unknown as { contributes?: { sessionSettings?: PluginSessionSettingsContribution[] } })
    .contributes?.sessionSettings ?? [])

function isMemoryType(value: unknown): value is MemoryType {
  return typeof value === 'string' && (MEMORY_TYPES as readonly string[]).includes(value)
}

function displayTypeOf(file: MemoryFileEntry): DisplayType {
  return isMemoryType(file.memoryType) ? file.memoryType : 'other'
}

function typeCounts(files: readonly MemoryFileEntry[]): Record<FilterId, number> {
  const counts: Record<FilterId, number> = { all: files.length, project: 0, feedback: 0, reference: 0, user: 0, other: 0 }
  for (const file of files) counts[displayTypeOf(file)] += 1
  return counts
}

function filterFiles(
  files: readonly MemoryFileEntry[],
  filter: FilterId,
  query: string,
): { filtered: MemoryFileEntry[]; groups: Array<{ type: DisplayType; files: MemoryFileEntry[] }> } {
  const q = query.trim().toLowerCase()
  const filtered = files.filter((file) => {
    if (filter !== 'all' && displayTypeOf(file) !== filter) return false
    if (q === '') return true
    return `${file.filename} ${file.description ?? ''}`.toLowerCase().includes(q)
  })
  const groups: Array<{ type: DisplayType; files: MemoryFileEntry[] }> = []
  for (const type of TYPE_ORDER) {
    const group = filtered.filter((file) => displayTypeOf(file) === type)
    if (group.length > 0) groups.push({ type, files: group })
  }
  return { filtered, groups }
}

function interpolate(template: string, params?: CopyParams): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })
}

function translate(context: PluginPanelViewContext, key: CopyKey, params?: CopyParams): string {
  const translated = context.services?.translate?.(key, params)
  const template = translated && translated !== key ? translated : MEMORY_COPY[key]
  return interpolate(template, params)
}

function typeLabel(context: PluginPanelViewContext, type: DisplayType): string {
  return translate(context, `memory.type.${type}` as CopyKey)
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/** Resolve a manifest `LocalizedText` value for the active app locale. */
function localizedText(value: unknown, locale: string): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  if (!value || typeof value !== 'object') return undefined
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '',
  )
  if (entries.length === 0) return undefined
  const lang = locale.split('-')[0].toLowerCase()
  const exact = entries.find(([tag]) => tag.toLowerCase() === locale.toLowerCase())
  if (exact) return exact[1]
  const sameLanguage = entries.find(([tag]) => tag.split('-')[0].toLowerCase() === lang)
  if (sameLanguage) return sameLanguage[1]
  const base = entries.find(([tag]) => tag.toLowerCase() === 'en')
  return base ? base[1] : entries[0][1]
}

function relativeTime(context: PluginPanelViewContext, ms: number, now: number, locale: string): string {
  const diff = Math.max(0, now - ms)
  if (diff < 60_000) return translate(context, 'memory.justNow')
  try {
    const rtf = new Intl.RelativeTimeFormat(locale || 'en', { numeric: 'auto' })
    const minutes = Math.floor(diff / 60_000)
    if (minutes < 60) return rtf.format(-minutes, 'minute')
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return rtf.format(-hours, 'hour')
    const days = Math.floor(hours / 24)
    if (days < 30) return rtf.format(-days, 'day')
    const months = Math.floor(days / 30)
    if (months < 12) return rtf.format(-months, 'month')
    return rtf.format(-Math.floor(months / 12), 'year')
  } catch {
    return new Date(ms).toLocaleDateString(locale || 'en')
  }
}

/** Strip a leading YAML frontmatter block before rendering the body as
 *  Markdown. Leaves content untouched when there is no complete fence. */
export function stripFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, '')
  if (!/^---\s*\r?\n/.test(normalized)) return content
  const lines = normalized.split(/\r?\n/)
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (line === '---' || line === '...') {
      return lines.slice(i + 1).join('\n').replace(/^\n+/, '')
    }
  }
  return content
}

async function rpc<T>(host: PluginClientHostApi, sessionId: string, op: string, params?: unknown): Promise<T> {
  const data = await host.sessionRpc(sessionId, op, params)
  if (data && typeof data === 'object' && 'error' in data) {
    throw new Error(String((data as { error: unknown }).error))
  }
  return data as T
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function rowFocusId(file: MemoryFileEntry): string {
  return `memory-file:${file.source}:${file.filename}`
}

function createMemoryView(host: PluginClientHostApi, context: PluginPanelViewContext): PluginPanelView {
  const ui = host.ui
  let disposed = false
  let snapshot: MemoryStoreSnapshot | null = null
  let auditLoading = true
  let auditError: string | null = null
  let query = ''
  let filter: FilterId = 'all'
  let view: PanelView = { kind: 'list' }
  let detail: DetailState = { status: 'loading', content: null, truncated: false, bytes: 0, error: null }
  let auditSeq = 0
  let fileSeq = 0
  let settingsBusy = false

  const invalidate = (): void => {
    if (!disposed) context.invalidate()
  }

  const locale = (): string => {
    const value = context.services?.locale
    return typeof value === 'string' && value.trim() !== '' ? value : 'en'
  }

  const sourceLabel = (file: MemoryFileEntry, loc: string): string => {
    if (file.source === 'own') return translate(context, 'memory.pathOwn')
    const store = snapshot?.externalStores.find((entry) => entry.id === file.source)
    return (store && localizedText(store.title, loc)) || store?.id || file.source
  }

  const isCurrentDetail = (file: MemoryFileEntry): boolean =>
    view.kind === 'detail' && view.file.source === file.source && view.file.filename === file.filename

  async function loadAudit(): Promise<void> {
    const seq = ++auditSeq
    auditLoading = true
    auditError = null
    invalidate()
    try {
      const next = await rpc<MemoryStoreSnapshot>(host, context.sessionId, 'audit')
      if (disposed || seq !== auditSeq) return
      snapshot = next
      auditLoading = false
      auditError = null
      if (filter !== 'all' && (typeCounts(next.files)[filter] ?? 0) === 0) filter = 'all'
      invalidate()
    } catch (err) {
      if (disposed || seq !== auditSeq) return
      auditLoading = false
      auditError = errorMessage(err)
      invalidate()
    }
  }

  async function loadFile(file: MemoryFileEntry): Promise<void> {
    const seq = ++fileSeq
    detail = { status: 'loading', content: null, truncated: false, bytes: file.bytes, error: null }
    invalidate()
    try {
      const response = await rpc<MemoryFileResponse | null>(host, context.sessionId, 'file', {
        source: file.source,
        name: file.filename,
      })
      if (disposed || seq !== fileSeq || !isCurrentDetail(file)) return
      if (response == null) {
        detail = { status: 'missing', content: null, truncated: false, bytes: file.bytes, error: null }
      } else {
        detail = {
          status: 'ready',
          content: response.content,
          truncated: response.truncated,
          bytes: response.bytes,
          error: null,
        }
      }
      invalidate()
    } catch (err) {
      if (disposed || seq !== fileSeq || !isCurrentDetail(file)) return
      detail = { status: 'error', content: null, truncated: false, bytes: file.bytes, error: errorMessage(err) }
      invalidate()
    }
  }

  function openDetail(file: MemoryFileEntry): void {
    view = { kind: 'detail', file }
    void loadFile(file)
  }

  function backToList(): void {
    fileSeq += 1
    view = { kind: 'list' }
    invalidate()
  }

  function setQuery(value: string): void {
    if (query === value) return
    query = value
    invalidate()
  }

  function setFilter(next: FilterId): void {
    if (filter === next) return
    filter = next
    invalidate()
  }

  async function commitSetting(key: string, value: boolean | string | null): Promise<void> {
    if (settingsBusy || context.sessionSettingsEditable === false) return
    settingsBusy = true
    invalidate()
    try {
      await host.updateSessionSettings(context.sessionId, { [key]: value })
    } catch (err) {
      const prefix = translate(context, 'memory.settings.updateFailed')
      const message = errorMessage(err)
      context.services?.notify?.('error', message ? `${prefix} ${message}` : prefix)
    } finally {
      settingsBusy = false
      invalidate()
    }
  }

  function renderSettings(): PluginPanelChild {
    const effective = context.sessionSettings
    if (!effective || SETTINGS_SECTIONS.length === 0) return null
    const explicit = context.explicitSessionSettings ?? {}
    const editableFlag = context.sessionSettingsEditable !== false
    const disabled = !editableFlag || settingsBusy
    const loc = locale()
    const groups: PluginPanelNode[] = []

    for (const section of SETTINGS_SECTIONS) {
      const rows: PluginPanelChild[] = []
      for (const prop of section.properties) {
        if (prop.type !== 'boolean' && prop.type !== 'string') continue
        const title = localizedText(prop.title, loc) ?? prop.key
        const description = localizedText(prop.description, loc)
        const isExplicit = explicit[prop.key] !== undefined
        const raw = effective[prop.key]
        const boolValue = typeof raw === 'boolean' ? raw : prop.default === true
        const stringValue = typeof raw === 'string'
          ? raw
          : typeof prop.default === 'string'
            ? prop.default
            : ''
        const hint: PluginPanelChild[] = []
        if (description) hint.push(description, ' ')
        if (!editableFlag) hint.push(translate(context, 'memory.settings.descResume'))
        else if (prop.type === 'boolean') {
          hint.push(
            !isExplicit
              ? translate(context, 'memory.settings.notSet')
              : boolValue
                ? translate(context, 'memory.settings.isEnabled')
                : translate(context, 'memory.settings.isDisabled'),
          )
        }
        if (isExplicit) {
          hint.push(' ', ui.linkButton({
            key: `reset-${prop.key}`,
            label: translate(context, 'memory.settings.reset'),
            onClick: () => {
              void commitSetting(prop.key, null)
            },
            disabled,
            focusId: `memory-reset-${prop.key}`,
          }))
        }

        if (prop.type === 'boolean') {
          rows.push(ui.settingsRow({
            key: prop.key,
            title,
            hint,
            children: ui.switch({
              key: `switch-${prop.key}`,
              checked: boolValue,
              label: title,
              disabled,
              focusId: `memory-switch-${prop.key}`,
              onChange: (next) => {
                void commitSetting(prop.key, next)
              },
            }),
          }))
          continue
        }

        const placeholder = localizedText(prop.placeholder, loc)
          ?? (typeof prop.default === 'string' ? prop.default : '')
        rows.push(ui.settingsRow({
          key: prop.key,
          stack: true,
          title,
          hint,
          children: ui.textField({
            key: `field-${prop.key}`,
            value: stringValue,
            label: title,
            placeholder,
            disabled,
            focusId: `memory-field-${prop.key}`,
            onCommit: (next) => {
              const trimmed = next.trim()
              if (trimmed === stringValue) return
              void commitSetting(prop.key, trimmed === '' ? null : trimmed)
            },
          }),
        }))
      }
      if (rows.length === 0) continue
      groups.push(ui.settingsGroup({
        key: section.id,
        title: localizedText(section.title, loc) ?? section.id,
        description: localizedText(section.description, loc),
        children: rows,
      }))
    }
    return groups
  }

  function renderList(): PluginPanelNode {
    const now = Date.now()
    const loc = locale()
    const total = snapshot?.files.length ?? 0
    const index = snapshot?.index ?? null
    const subtitle = snapshot
      ? [
          translate(context, 'memory.subtitle'),
          index ? translate(context, 'memory.updatedAt', { ago: relativeTime(context, index.mtimeMs, now, loc) }) : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(' · ')
      : auditError
        ? translate(context, 'memory.subtitle')
        : translate(context, 'memory.loadingSubtitle')

    const header = ui.header({
      key: 'header',
      title: translate(context, 'memory.title'),
      count: snapshot ? total : undefined,
      subtitle,
      actions: ui.iconButton({
        icon: 'refresh',
        label: translate(context, 'memory.refresh'),
        onClick: () => {
          void loadAudit()
        },
        disabled: auditLoading,
        focusId: 'memory-refresh',
      }),
    })

    const children: PluginPanelChild[] = [header, renderSettings()]
    if (auditError) {
      children.push(
        ui.note({
          key: 'audit-error',
          tone: 'danger',
          icon: 'alert',
          text: `${translate(context, 'memory.loadError')} ${auditError}`.trim(),
        }),
        ui.button({
          key: 'audit-retry',
          label: translate(context, 'memory.retry'),
          onClick: () => {
            void loadAudit()
          },
          focusId: 'memory-retry',
        }),
      )
    }

    if (!snapshot) {
      if (auditLoading && !auditError) {
        children.push(
          ui.skeleton({ key: 'list-loading', variant: 'list', label: translate(context, 'memory.loading') }),
        )
      }
      return ui.page({ viewKey: 'list', label: translate(context, 'memory.title'), children })
    }

    if (total === 0) {
      children.push(
        ui.card({
          key: 'empty-card',
          label: translate(context, 'memory.indexLabel'),
          children: ui.emptyState({
            key: 'empty-state',
            icon: 'brain',
            title: translate(context, 'memory.emptyTitle'),
            description: translate(context, 'memory.emptyDesc'),
          }),
        }),
        ui.card({
          key: 'empty-paths',
          label: translate(context, 'memory.pathOwn'),
          children: ui.copyField({
            key: 'empty-path-own',
            label: translate(context, 'memory.pathOwn'),
            value: snapshot.ownDir,
            copyable: true,
            focusId: 'memory-path-own',
          }),
        }),
      )
      return ui.page({ viewKey: 'list', label: translate(context, 'memory.title'), children })
    }

    const counts = typeCounts(snapshot.files)
    const { filtered, groups } = filterFiles(snapshot.files, filter, query)

    const indexChildren: PluginPanelChild[] = []
    let indexMeta = translate(context, 'memory.indexMissing')
    if (index) {
      indexMeta = [
        translate(context, 'memory.indexMeta', { lines: index.lines, bytes: formatBytes(index.bytes) }),
        translate(context, 'memory.updatedAt', { ago: relativeTime(context, index.mtimeMs, now, loc) }),
      ].join(' · ')
      if (index.truncated) indexMeta += ` (${translate(context, 'memory.truncated')})`
    }
    indexChildren.push(
      ui.cardHead({
        key: 'index-head',
        icon: 'book',
        tone: 'accent',
        title: 'MEMORY.md',
        titleVariant: 'mono',
        meta: indexMeta,
        badges: index ? [ui.badge({ text: translate(context, 'memory.indexBadge'), tone: 'ok' })] : undefined,
      }),
    )
    const segments: PluginPanelDistributionSegment[] = TYPE_ORDER.filter((type) => (counts[type] ?? 0) > 0).map(
      (type) => ({
        key: type,
        label: typeLabel(context, type),
        count: counts[type],
        tone: TYPE_META[type].tone,
      }),
    )
    if (segments.length > 0) {
      indexChildren.push(
        ui.distribution({
          key: 'distribution',
          segments,
          ariaLabel: translate(context, 'memory.typeBreakdown'),
        }),
      )
    }
    const pathFields: PluginPanelNode[] = [
      ui.copyField({
        key: 'path-own',
        label: translate(context, 'memory.pathOwn'),
        value: snapshot.ownDir,
        copyable: true,
        focusId: 'memory-path-own',
      }),
      ...snapshot.externalStores.map((store) =>
        ui.copyField({
          key: `path-${store.id}`,
          label: localizedText(store.title, loc) ?? store.id,
          value: store.dir,
          copyable: true,
          focusId: `memory-path-${store.id}`,
        }),
      ),
    ]
    indexChildren.push(ui.divider(), ...pathFields)
    children.push(ui.card({ key: 'index-card', label: translate(context, 'memory.indexLabel'), children: indexChildren }))

    const chipItems: PluginPanelChipItem[] = [
      {
        id: 'all',
        label: translate(context, 'memory.filterAll'),
        count: total,
        pressed: filter === 'all',
        onClick: () => setFilter('all'),
        focusId: 'memory-chip-all',
      },
      ...TYPE_ORDER.filter((type) => (counts[type] ?? 0) > 0).map((type) => ({
        id: type,
        label: typeLabel(context, type),
        count: counts[type],
        tone: TYPE_META[type].tone,
        pressed: filter === type,
        onClick: () => setFilter(type),
        focusId: `memory-chip-${type}`,
      })),
    ]

    children.push(
      ui.searchField({
        key: 'search',
        value: query,
        placeholder: translate(context, 'memory.searchPlaceholder'),
        ariaLabel: translate(context, 'memory.searchAria'),
        onInput: setQuery,
        focusId: 'memory-search',
      }),
      ui.chips({ key: 'chips', ariaLabel: translate(context, 'memory.filterAria'), items: chipItems }),
    )

    const listChildren: PluginPanelChild[] = []
    if (groups.length === 0) {
      listChildren.push(
        ui.emptyState({
          key: 'no-match',
          icon: 'folder',
          title: translate(context, 'memory.noMatch'),
          description: translate(context, 'memory.noMatchDesc'),
        }),
      )
    } else {
      for (const group of groups) {
        const meta = TYPE_META[group.type]
        const rows = group.files.map((file) =>
          ui.row({
            key: `${file.source}:${file.filename}`,
            focusId: rowFocusId(file),
            icon: meta.icon,
            tone: meta.tone,
            title: file.filename,
            titleVariant: 'mono',
            description: file.description ?? undefined,
            meta: [formatBytes(file.bytes), relativeTime(context, file.mtimeMs, now, loc)],
            badges:
              file.source !== 'own'
                ? [ui.badge({ text: sourceLabel(file, loc), tone: 'neutral', icon: 'lock' })]
                : undefined,
            chevron: true,
            onClick: () => openDetail(file),
          }),
        )
        listChildren.push(
          ui.group({
            key: group.type,
            title: typeLabel(context, group.type),
            count: group.files.length,
            tone: meta.tone,
            children: rows,
          }),
        )
      }
    }
    children.push(
      ui.list({
        key: 'list',
        title: translate(context, 'memory.filesTitle'),
        count: filtered.length,
        label: translate(context, 'memory.filesTitle'),
        children: listChildren,
      }),
      ui.caption({ key: 'footer', icon: 'lock', text: translate(context, 'memory.footer') }),
    )
    return ui.page({ viewKey: 'list', label: translate(context, 'memory.title'), children })
  }

  function renderDetail(): PluginPanelNode {
    if (view.kind !== 'detail') return renderList()
    const entry = view.file
    const now = Date.now()
    const loc = locale()
    const type = displayTypeOf(entry)
    const meta = TYPE_META[type]
    const badges = [
      ui.badge({ text: typeLabel(context, type), tone: meta.tone }),
      ui.badge({
        text: sourceLabel(entry, loc),
        tone: 'neutral',
        icon: entry.source === 'own' ? undefined : 'lock',
      }),
    ]
    const actions =
      detail.status === 'ready' && detail.content !== null
        ? ui.copyButton({
            key: 'detail-copy',
            icon: 'copy',
            label: translate(context, 'memory.copyContent'),
            value: () => detail.content ?? '',
            focusId: 'memory-copy-content',
          })
        : undefined
    const cardChildren: PluginPanelChild[] = [
      ui.cardHead({
        key: 'detail-head',
        icon: meta.icon,
        tone: meta.tone,
        title: entry.filename,
        titleVariant: 'mono',
        titleAs: 'h2',
        meta: `${formatBytes(entry.bytes)} · ${relativeTime(context, entry.mtimeMs, now, loc)}`,
        badges,
      }),
    ]
    if (entry.description && entry.description.trim() !== '') {
      cardChildren.push(ui.note({ key: 'detail-desc', tone: meta.tone, text: entry.description }))
    }
    if (detail.status === 'loading') {
      cardChildren.push(
        ui.skeleton({ key: 'detail-loading', variant: 'detail', label: translate(context, 'memory.loading') }),
      )
    } else if (detail.status === 'missing') {
      cardChildren.push(
        ui.note({ key: 'detail-missing', tone: 'neutral', icon: 'file', text: translate(context, 'memory.fileNotFound') }),
      )
    } else if (detail.status === 'error') {
      cardChildren.push(
        ui.note({
          key: 'detail-error',
          tone: 'danger',
          icon: 'alert',
          text: `${translate(context, 'memory.fileLoadError')} ${detail.error ?? ''}`.trim(),
        }),
        ui.button({
          key: 'detail-retry',
          label: translate(context, 'memory.retry'),
          onClick: () => {
            void loadFile(entry)
          },
          focusId: 'memory-file-retry',
        }),
      )
    } else {
      if (detail.truncated) {
        cardChildren.push(
          ui.note({
            key: 'detail-truncated',
            tone: 'warn',
            icon: 'alert',
            text: translate(context, 'memory.truncatedNote', { bytes: formatBytes(detail.bytes) }),
          }),
        )
      }
      cardChildren.push(ui.markdown({ key: 'detail-body', text: stripFrontmatter(detail.content ?? '') }))
    }
    return ui.page({
      viewKey: `detail:${entry.source}:${entry.filename}`,
      label: entry.filename,
      children: [
        ui.detailHeader({
          key: 'detail-header',
          backLabel: translate(context, 'memory.back'),
          onBack: backToList,
          actions,
          focusId: 'memory-back',
        }),
        ui.card({ key: 'detail-card', label: entry.filename, children: cardChildren }),
      ],
    })
  }

  const viewHandle: PluginPanelView = {
    render(): PluginPanelNode {
      return view.kind === 'detail' ? renderDetail() : renderList()
    },
    dispose(): void {
      disposed = true
      auditSeq += 1
      fileSeq += 1
    },
  }

  void loadAudit()
  return viewHandle
}

export default {
  activate(host: PluginClientHostApi): () => void {
    const disposeView = host.registerPanelView('memory', {
      create(context) {
        return createMemoryView(host, context)
      },
    })
    return () => {
      disposeView()
    }
  },
}
