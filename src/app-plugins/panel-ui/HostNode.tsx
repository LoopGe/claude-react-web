// Plugin panel node tree dispatcher and child projections.

import { Fragment, type ReactNode } from 'react'
import type {
  PluginPanelChipItem,
  PluginPanelDistributionSegment,
  PluginPanelIconName,
  PluginPanelNode,
} from '../panel-ui-builders'
import { bool, childKey, fn, isNode, num, str, tone } from './shared'
import {
  BadgeNode,
  ButtonNode,
  CaptionNode,
  CardHeadNode,
  CardNode,
  ChipsNode,
  CopyButtonNode,
  CopyFieldNode,
  DetailHeaderNode,
  DistributionNode,
  EmptyStateNode,
  GroupNode,
  HeaderNode,
  IconButtonNode,
  IconNode,
  LinkButtonNode,
  ListNode,
  MarkdownNode,
  NoteNode,
  PageNode,
  RowNode,
  SearchFieldNode,
  SettingsGroupNode,
  SettingsRowNode,
  SkeletonNode,
  SwitchNode,
  TextFieldNode,
} from './leaf-nodes'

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

export function HostNode({ node }: { node: PluginPanelNode }) {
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
