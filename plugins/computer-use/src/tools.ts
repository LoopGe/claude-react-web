import type {
  CallToolResult,
  PluginToolContext,
  PluginToolDefinition,
} from '@claude-react-web/plugin-api'
import type { CuaCall } from './app-permissions.js'
import { CuaHelperError } from './helper-client.js'
import {
  WATCH_DEFAULT_DURATION_MS,
  WATCH_DEFAULT_FPS,
  WATCH_DEFAULT_MAX_FRAMES,
  type AnnotateItem,
  type ComputerUseService,
  type ModifierName,
  type MouseButton,
  type RawObserve,
  type WindowsResult,
} from './computer-use-service.js'

type DefineTool = <Input extends Record<string, unknown>>(
  def: PluginToolDefinition<Input>,
) => PluginToolDefinition<Input>

interface ListWindowsArgs {
  query?: unknown
}

interface ObserveToolArgs {
  window_id: string
  max_nodes?: number
  max_depth?: number
  query?: unknown
  fields?: string[]
  detail?: 'minimal' | 'default' | 'full'
  show_diff?: boolean
}

interface ScreenshotToolArgs {
  window_id?: string
  max_side?: number
}

interface ClickToolArgs {
  element_id?: string
  x?: number
  y?: number
  capture_id?: string
  button?: MouseButton
  count?: number
  modifiers?: ModifierName[]
  hold_ms?: number
  relative?: boolean
}

interface DragToolArgs {
  from_element_id?: string
  from_x?: number
  from_y?: number
  from_capture_id?: string
  to_element_id?: string
  to_x?: number
  to_y?: number
  to_capture_id?: string
  button?: MouseButton
  duration_ms?: number
  relative?: boolean
}

interface ScrollToolArgs {
  dx?: number
  dy?: number
  at_element_id?: string
  at_x?: number
  at_y?: number
  at_capture_id?: string
  relative?: boolean
}

interface MoveToolArgs {
  element_id?: string
  x?: number
  y?: number
  capture_id?: string
  relative?: boolean
}

interface ToggleMouseToolArgs {
  button?: MouseButton
  state: 'down' | 'up'
}

interface KeyEventToolArgs {
  key: string
  state: 'down' | 'up'
}

interface ShowToolArgs {
  window_id?: string
}

interface ListActionsToolArgs {
  element_id: string
}

interface PerformActionToolArgs {
  element_id: string
  action: string
  argument?: Record<string, unknown>
}

interface SelectTextToolArgs {
  element_id: string
  text: string
  prefix?: string
  suffix?: string
  selection_type?: 'text' | 'cursor_before' | 'cursor_after'
}

interface TypeToolArgs {
  text: string
}

interface KeyToolArgs {
  chord: string
}

interface InvokeToolArgs {
  element_id: string
}

interface SetValueToolArgs {
  element_id: string
  value: string | number
}

interface ActivateToolArgs {
  window_id?: string
}

interface LaunchToolArgs {
  path: string
  args?: string[]
  cwd?: string
}

interface AnnotateToolArgs {
  items: Array<Record<string, unknown>>
  ttl_ms?: number
  capture_id?: string
}

interface WatchToolArgs {
  target?: 'window' | 'desktop' | 'monitor'
  window_id?: string
  monitor_id?: string
  fps?: number
  duration_ms?: number
  max_frames?: number
  max_side?: number
}

function toAnnotateItem(raw: Record<string, unknown>): AnnotateItem {
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  if (kind === 'rect' || kind === 'ellipse') {
    return {
      kind: kind === 'rect' ? 'rect' : 'ellipse',
      x: Number(raw.x),
      y: Number(raw.y),
      width: Number(raw.width),
      height: Number(raw.height),
      ...(typeof raw.color === 'string' ? { color: raw.color } : {}),
      ...(typeof raw.stroke_width === 'number' ? { strokeWidth: raw.stroke_width } : {}),
      ...(typeof raw.fill === 'boolean' ? { fill: raw.fill } : {}),
    }
  }
  if (kind === 'line' || kind === 'arrow') {
    return {
      kind: kind === 'line' ? 'line' : 'arrow',
      x1: Number(raw.x1),
      y1: Number(raw.y1),
      x2: Number(raw.x2),
      y2: Number(raw.y2),
      ...(typeof raw.color === 'string' ? { color: raw.color } : {}),
      ...(typeof raw.stroke_width === 'number' ? { strokeWidth: raw.stroke_width } : {}),
    }
  }
  if (kind === 'text') {
    return {
      kind: 'text',
      x: Number(raw.x),
      y: Number(raw.y),
      text: typeof raw.text === 'string' ? raw.text : '',
      ...(typeof raw.color === 'string' ? { color: raw.color } : {}),
      ...(typeof raw.font_size === 'number' ? { fontSize: raw.font_size } : {}),
    }
  }
  throw new CuaHelperError('INVALID_ARGUMENT', 'items[].kind must be one of: rect, ellipse, arrow, line, text')
}

const SUMMARY_MAX = 200

const APPROVAL_NOTE =
  'First use of an application requires the user\'s approval in a dialog; if a call fails with APP_ACCESS_DENIED, stop and do not bypass the decision.'

function summarize(value: string): string {
  return value.length > SUMMARY_MAX ? `${value.slice(0, SUMMARY_MAX)}…` : value
}

function formatError(error: unknown): string {
  if (error instanceof CuaHelperError) return `${error.code}: ${error.message}`
  if (error instanceof Error) return error.message || 'Unexpected error'
  return String(error)
}

function callFor(ctx: PluginToolContext): CuaCall {
  return {
    sessionId: ctx.sessionId,
    signal: ctx.signal,
    approve: (request) => ctx.dialogs.approve(request),
  }
}

export function formatWindows(result: WindowsResult): string {
  if (result.windows.length === 0) {
    return result.truncated ? 'No windows listed (window list truncated).' : 'No visible windows.'
  }
  const lines = result.windows.map((window) => {
    const parts = [window.windowId, JSON.stringify(window.title ?? '')]
    if (window.processName) {
      parts.push(`(${window.processName}${window.pid ? ` pid ${window.pid}` : ''})`)
    } else if (window.pid) {
      parts.push(`(pid ${window.pid})`)
    }
    if (window.bounds) {
      parts.push(`at ${window.bounds.x},${window.bounds.y} ${window.bounds.width}x${window.bounds.height}`)
    }
    if (window.ownerWindowId) parts.push(`owner=${window.ownerWindowId}`)
    if (
      typeof window.rootOwnerWindowId === 'string'
      && window.rootOwnerWindowId.length > 0
      && window.rootOwnerWindowId !== window.ownerWindowId
    ) {
      parts.push(`rootOwner=${window.rootOwnerWindowId}`)
    }
    if (window.modal === true) parts.push('modal')
    if (window.foreground) parts.push('foreground')
    if (window.minimized) parts.push('minimized')
    if (window.maximized) parts.push('maximized')
    if (window.elevated === true) parts.push('elevated')
    else if (window.elevated === null) parts.push('integrity=unknown')
    else if (window.integrity && window.integrity !== 'medium') parts.push(`integrity=${window.integrity}`)
    return parts.join(' ')
  })
  if (result.truncated) lines.push('(window list truncated)')
  return lines.join('\n')
}

interface ObserveDiffUpdated {
  elementId: string
  changes: Record<string, { from?: unknown; to?: unknown }>
}

interface ObserveDiff {
  full?: boolean
  reason?: string
  baselineSnapshotId?: string
  added?: string[]
  updated?: ObserveDiffUpdated[]
  removed?: string[]
  moved?: Array<{ elementId: string; fromParentId?: string | null; toParentId?: string | null }>
  unchangedCount?: number
}

function asObserveDiff(value: unknown): ObserveDiff | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as ObserveDiff
}

function elementParts(element: RawObserve['elements'][number]): string[] {
  const parts: string[] = [element.elementId, element.role]
  if (element.name) parts.push(JSON.stringify(element.name))
  if (!element.password && element.value !== undefined && element.value !== null) {
    parts.push(`value=${JSON.stringify(element.value)}`)
  }
  if (element.password) parts.push('password')
  if (element.enabled === false) parts.push('disabled')
  if (element.focused) parts.push('focused')
  if (element.offscreen) parts.push('offscreen')
  if (element.patterns && element.patterns.length > 0) parts.push(`[${element.patterns.join(',')}]`)
  if (element.bounds) {
    parts.push(`@${element.bounds.x},${element.bounds.y} ${element.bounds.width}x${element.bounds.height}`)
  }
  return parts
}

function formatDiffValue(value: unknown): string {
  if (value === undefined || value === null) return 'none'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function formatFullObservation(result: RawObserve, showDiffRequested: boolean, diffNote?: string): string {
  const size = result.width && result.height ? ` · ${result.width}x${result.height}` : ''
  const truncated = result.truncated ? ' · truncated' : ''
  const header = `snapshot ${result.snapshotId} · window ${result.windowId} ${JSON.stringify(result.title ?? '')}${size} · ${result.nodeCount ?? result.elements.length} nodes${result.matchedCount !== undefined ? ` · ${result.matchedCount} matched` : ''}${truncated}`
  const lines = [header]
  const byId = new Map(result.elements.map((element) => [element.elementId, element]))
  for (const element of result.elements) {
    let depth = 0
    let parentId = element.parentId
    const seen = new Set<string>()
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      depth += 1
      parentId = byId.get(parentId)?.parentId
      if (depth > 32) break
    }
    lines.push(`${'  '.repeat(depth)}${elementParts(element).join(' ')}`)
  }
  if (showDiffRequested) {
    lines.push(diffNote ?? '(diff unavailable: this helper does not support show_diff; full tree returned)')
  }
  if (result.hasUnreadableElements) lines.push('(some elements could not be read)')
  if (result.truncated) lines.push('(truncated: increase max_nodes or max_depth for more)')
  return lines.join('\n')
}

export function formatObservation(result: RawObserve, options: { showDiffRequested?: boolean } = {}): string {
  const showDiffRequested = options.showDiffRequested === true
  const diff = asObserveDiff(result.diff)
  if (!diff) return formatFullObservation(result, showDiffRequested)
  if (diff.full === true) {
    const reason = typeof diff.reason === 'string' && diff.reason.length > 0 ? diff.reason : 'unavailable'
    return formatFullObservation(result, true, `(diff unavailable: ${reason}; full tree returned)`)
  }
  const added = new Set(Array.isArray(diff.added) ? diff.added : [])
  const updated = new Map<string, Record<string, { from?: unknown; to?: unknown }>>()
  if (Array.isArray(diff.updated)) {
    for (const entry of diff.updated) {
      if (entry && typeof entry.elementId === 'string' && entry.changes && typeof entry.changes === 'object') {
        updated.set(entry.elementId, entry.changes)
      }
    }
  }
  const removed = Array.isArray(diff.removed) ? diff.removed : []
  const moved = Array.isArray(diff.moved) ? diff.moved : []
  const size = result.width && result.height ? ` · ${result.width}x${result.height}` : ''
  const truncated = result.truncated ? ' · truncated' : ''
  const baseline = typeof diff.baselineSnapshotId === 'string' ? diff.baselineSnapshotId : 'previous'
  const counts = `+${added.size} ~${updated.size} -${removed.length}${moved.length > 0 ? ` >${moved.length}` : ''}`
  const header = `snapshot ${result.snapshotId} · window ${result.windowId} ${JSON.stringify(result.title ?? '')}${size} · ${result.nodeCount ?? result.elements.length} nodes · diff ${baseline}→${result.snapshotId} (${counts}, ${diff.unchangedCount ?? 0} unchanged)${truncated}`
  const lines = [header]
  for (const element of result.elements) {
    const isAdded = added.has(element.elementId)
    const changes = updated.get(element.elementId)
    const parts = elementParts(element)
    if (changes) {
      const described = Object.entries(changes).map(([field, change]) => {
        const from = formatDiffValue(change?.from)
        const to = formatDiffValue(change?.to)
        return `${field}: ${from} → ${to}`
      })
      parts.push(`changes: { ${described.join('; ')} }`)
    }
    if (isAdded && element.parentId) parts.push(`parent=${element.parentId}`)
    lines.push(`${isAdded ? '+' : '~'}${parts.join(' ')}`)
  }
  for (const move of moved) {
    const from = move.fromParentId ?? 'root'
    const to = move.toParentId ?? 'root'
    lines.push(`>${move.elementId} parent ${from} → ${to}`)
  }
  for (const id of removed) lines.push(`-${id}`)
  if (result.hasUnreadableElements) lines.push('(some elements could not be read)')
  if (result.truncated) lines.push('(truncated: increase max_nodes or max_depth for more)')
  return lines.join('\n')
}

function targetSummary(elementId?: string, x?: number, y?: number): string {
  if (elementId) return `element=${elementId}`
  if (x !== undefined || y !== undefined) return `${x ?? '?'},${y ?? '?'}`
  return 'none'
}

export function buildComputerUseTools(
  z: typeof import('zod'),
  defineTool: DefineTool,
  service: ComputerUseService,
): PluginToolDefinition[] {
  const readOnly = { readOnlyHint: true } as const

  async function run(
    ctx: PluginToolContext,
    tool: string,
    argsSummary: string,
    body: (call: CuaCall) => Promise<{ result: CallToolResult; summary: string }>,
  ): Promise<CallToolResult> {
    const started = Date.now()
    const call = callFor(ctx)
    const appBefore = service.activeAppName(ctx.sessionId)
    const record = (ok: boolean, resultSummary: string): void => {
      const appName = service.activeAppName(ctx.sessionId) ?? appBefore
      service.recordActivity(ctx.sessionId, {
        tool,
        argsSummary: summarize(argsSummary),
        durationMs: Date.now() - started,
        ok,
        resultSummary: summarize(resultSummary),
        ts: Date.now(),
        ...(appName ? { appName } : {}),
      })
    }
    try {
      const { result, summary } = await body(call)
      if (tool !== 'cua_list_windows') service.noteDesktopAvailability(true)
      record(true, summary)
      return result
    } catch (error) {
      if (error instanceof CuaHelperError && error.code === 'NO_INTERACTIVE_DESKTOP') {
        service.noteDesktopAvailability(false)
      }
      service.recordError(error)
      const message = formatError(error)
      record(false, message)
      return { isError: true, content: [{ type: 'text', text: message }] }
    }
  }

  // Input tool result: optional post-action frame when the actionFrame config
  // is enabled (best effort, never fails the action).
  function heldSuffix(call: CuaCall): string {
    const held = service.heldInputs(call.sessionId)
    return held.length > 0 ? `\nHeld down: ${held.join(', ')}.` : ''
  }

  async function inputResult(call: CuaCall, text: string): Promise<CallToolResult> {
    const frame = await service.actionFrame(call)
    const lines = [text]
    if (frame) lines.push(`Post-action frame ${frame.width}x${frame.height} attached.`)
    const held = heldSuffix(call)
    if (held.length > 0) lines.push(held.slice(1))
    const content: CallToolResult['content'] = [{ type: 'text', text: lines.join('\n') }]
    if (frame) content.push({ type: 'image', data: frame.data, mimeType: frame.mimeType })
    return { content }
  }

  const windowIdParam = z.string().describe('Window id from cua_list_windows (for example "w3").')
  const elementIdParam = z.string().describe('Element id from the latest cua_observe.')
  const buttonParam = z.enum(['left', 'right', 'middle']).describe('Mouse button (default left).')
  const scalarParam = z.union([z.string(), z.number(), z.boolean()])
  const conditionSchema = z.object({
    field: z.string().describe('Whitelisted field name (dotted paths like bounds.x are allowed).'),
    op: z.enum(['eq', 'ne', 'in', 'contains', 'startsWith', 'matches']).describe('Comparison operator; matches is case-insensitive.'),
    value: z.union([scalarParam, z.array(scalarParam)]).describe('Comparison value (array for in).'),
  })
  const selectorSchema = z.object({
    where: z.array(conditionSchema).describe('AND-combined conditions.').optional(),
    orderBy: z.object({
      field: z.string(),
      desc: z.boolean().optional(),
    }).optional(),
    limit: z.number().describe('Maximum records to return.').optional(),
    offset: z.number().describe('Records to skip.').optional(),
  })
  const selectorDescription =
    'Optional data selector: where[] conditions over whitelisted fields (windows: windowId, title, processName, executablePath, aumid, ownerWindowId, rootOwnerWindowId, modal, dpi, monitor.id, monitor.deviceName, monitor.bounds.x/y/width/height, monitor.dpi, monitor.scale, monitor.primary, bounds.x/y/width/height, foreground, minimized, maximized, elevated, integrity, pid, className; elements: elementId, parentId, role, name, value, automationId, className, enabled, focused, password, offscreen, patterns, bounds.x/y/width/height), optional orderBy, offset, limit.'
  const annotateColorParam = z
    .string()
    .describe('Optional #rrggbb color (defaults: shapes amber #ffb300, text white #ffffff).')
  const annotateItemSchema = z
    .union([
      z.object({
        kind: z.enum(['rect', 'ellipse']).describe('Outline rectangle or ellipse.'),
        x: z.number().describe('Left edge x in the latest screenshot pixel coordinates.'),
        y: z.number().describe('Top edge y in the latest screenshot pixel coordinates.'),
        width: z.number().describe('Width in screenshot pixels.'),
        height: z.number().describe('Height in screenshot pixels.'),
        color: annotateColorParam.optional(),
        stroke_width: z.number().describe('Stroke width 1-16 (default 3).').optional(),
        fill: z.boolean().describe('Also fill the shape with a translucent tint.').optional(),
      }),
      z.object({
        kind: z.enum(['arrow', 'line']).describe('Straight line; arrow adds a head at (x2,y2).'),
        x1: z.number().describe('Start x in the latest screenshot pixel coordinates.'),
        y1: z.number().describe('Start y in the latest screenshot pixel coordinates.'),
        x2: z.number().describe('End x in the latest screenshot pixel coordinates.'),
        y2: z.number().describe('End y in the latest screenshot pixel coordinates.'),
        color: annotateColorParam.optional(),
        stroke_width: z.number().describe('Stroke width 1-16 (default 3).').optional(),
      }),
      z.object({
        kind: z.literal('text').describe('One-line text on a dark background pill.'),
        x: z.number().describe('Text box left edge x in the latest screenshot pixel coordinates.'),
        y: z.number().describe('Text box top edge y in the latest screenshot pixel coordinates.'),
        text: z.string().describe('Text to show (1-200 characters).'),
        color: annotateColorParam.optional(),
        font_size: z.number().describe('Font size in pixels 10-48 (default 16).').optional(),
      }),
    ])
    .describe('One annotation item, positioned in the latest screenshot pixel coordinates.')

  return [
    defineTool({
      name: 'cua_list_windows',
      description:
        'List visible top-level desktop windows with ids, titles, apps, owner/root owner window ids (ownerWindowId, rootOwnerWindowId), bounds, focus/elevation flags, modal flags (modal), and display/DPI metadata (dpi, monitor). Optional query filters/sorts/limits windows server-side (see field list in query description). Windows owned by another window show owner=<id> (and rootOwner=<id> when rootOwnerWindowId differs); operate an owned dialog as its own window (when the dialog\'s own metadata cannot identify an application, it shares the owning application\'s consent). A visible modal dialog (modal=true) blocks its owner: operating the owner fails with OWNED_MODAL_OPEN naming the dialog to operate instead. Listing is metadata only and does not grant access to operate a window.',
      input: {
        query: selectorSchema.describe(selectorDescription).optional(),
      },
      annotations: readOnly,
      handler: async (args: ListWindowsArgs, ctx) =>
        run(ctx, 'cua_list_windows', `list${args.query ? ' query' : ''}`, async () => {
          const result = await service.listWindows(ctx.signal, args.query)
          return { result: { content: [{ type: 'text', text: formatWindows(result) }] }, summary: `${result.windows.length} window(s)` }
        }),
    }),

    defineTool({
      name: 'cua_observe',
      description:
        `Read UI Automation elements of a window and make it the active window. Optional query filters/sorts/projects elements server-side before returning them; element ids stay tied to the full snapshot so filtered elements remain operable. Element ids come from the latest observation. Set show_diff: true after an earlier observation of the same window to return only what changed since it (added, updated fields, moved and removed ids); the diff series keeps matched element ids stable, while a full observation (show_diff omitted or false) renumbers from e1. Diff falls back to a full tree when there is no comparable baseline (first read, window/display change, different limits, truncated or unreadable tree). Results include display metadata (dpi, monitor); if the window's DPI or monitor changes, actions fail with DISPLAY_CHANGED and require a fresh observation. ${APPROVAL_NOTE}`,
      input: {
        window_id: windowIdParam,
        max_nodes: z.number().describe('Maximum elements to traverse (1-2000, default 500).').optional(),
        max_depth: z.number().describe('Maximum tree depth (1-32, default 12).').optional(),
        query: selectorSchema.describe(selectorDescription).optional(),
        fields: z.array(z.string()).describe('Optional element fields to project (elementId is always included).').optional(),
        detail: z.enum(['minimal', 'default', 'full']).describe('Projection preset; minimal returns elementId, parentId, role, name, password.').optional(),
        show_diff: z.boolean().describe('Return only changes since the previous observation of this window (added/updated/moved/removed) when comparable; falls back to the full tree otherwise.').optional(),
      },
      annotations: readOnly,
      handler: async (args: ObserveToolArgs, ctx) =>
        run(
          ctx,
          'cua_observe',
          `window=${args.window_id}${args.max_nodes !== undefined ? ` max_nodes=${args.max_nodes}` : ''}${args.max_depth !== undefined ? ` max_depth=${args.max_depth}` : ''}${args.query ? ' query' : ''}${args.fields?.length ? ` fields=${args.fields.length}` : ''}${args.detail ? ` detail=${args.detail}` : ''}${args.show_diff ? ' show_diff' : ''}`,
          async (call) => {
            const observed = await service.observe(call, {
              windowId: args.window_id,
              maxNodes: args.max_nodes,
              maxDepth: args.max_depth,
              query: args.query,
              fields: args.fields,
              detail: args.detail,
              showDiff: args.show_diff === true,
            })
            return {
              result: { content: [{ type: 'text', text: formatObservation(observed, { showDiffRequested: args.show_diff === true }) }] },
              summary: observed.diff && (observed.diff as { full?: boolean }).full !== true
                ? 'diff'
                : `${observed.matchedCount ?? observed.elements.length}/${observed.nodeCount ?? observed.elements.length} nodes${observed.truncated ? ' truncated' : ''}`,
            }
          },
        ),
    }),

    defineTool({
      name: 'cua_screenshot',
      description:
        `Capture the active window (or window_id) as an image and make it the active window. Coordinates for cua_click, cua_drag, and cua_scroll target this screenshot. Results include display metadata (dpi, monitor); a display change invalidates the capture with DISPLAY_CHANGED. ${APPROVAL_NOTE}`,
      input: {
        window_id: z.string().describe('Window id from cua_list_windows; defaults to the active window.').optional(),
        max_side: z.number().describe('Longest image side in pixels; clamped to the configured max side.').optional(),
      },
      annotations: readOnly,
      handler: async (args: ScreenshotToolArgs, ctx) =>
        run(ctx, 'cua_screenshot', `window=${args.window_id ?? 'active'}${args.max_side !== undefined ? ` max_side=${args.max_side}` : ''}`, async (call) => {
          const shot = await service.screenshot(call, {
            windowId: args.window_id,
            maxSide: args.max_side,
          })
          const scale = Number(shot.scale.toFixed(3))
          const text = `Screenshot ${shot.pixelWidth}x${shot.pixelHeight} of window ${shot.windowId} (${shot.mimeType}, scale ${scale}; window ${shot.windowWidth}x${shot.windowHeight}). Point coordinates use this ${shot.pixelWidth}x${shot.pixelHeight} image.`
          const content: CallToolResult['content'] = [
            { type: 'text', text },
            { type: 'image', data: shot.data, mimeType: shot.mimeType },
          ]
          return { result: { content }, summary: `${shot.pixelWidth}x${shot.pixelHeight} ${shot.mimeType}` }
        }),
    }),

    defineTool({
      name: 'cua_click',
      description:
        `Click in the active window with foreground pointer input, which brings the window to front and moves the pointer. hold_ms holds each press down for that many milliseconds (click and hold); relative: true treats x/y as integers 0-999 across the window's width/height. ${APPROVAL_NOTE}`,
      input: {
        element_id: z.string().describe('Element id from the latest cua_observe; mutually exclusive with x/y.').optional(),
        x: z.number().describe('Horizontal point in the screenshot pixel coordinates (or 0-999 when relative is true); requires y.').optional(),
        y: z.number().describe('Vertical point in the screenshot pixel coordinates (or 0-999 when relative is true); requires x.').optional(),
        capture_id: z.string().describe('Optional capture id from a previous cua_screenshot (must belong to the active window); defaults to the latest screenshot.').optional(),
        button: buttonParam.optional(),
        count: z.number().describe('Number of clicks (1-3, default 1).').optional(),
        modifiers: z.array(z.enum(['ctrl', 'shift', 'alt', 'win'])).describe('Modifier keys held during the click.').optional(),
        hold_ms: z.number().describe('Hold each press down for this many milliseconds (0-5000, default 0).').optional(),
        relative: z.boolean().describe('Treat x/y as integers 0-999 thousandths of the window size (requires a screenshot of the window; cannot be used with element_id).').optional(),
      },
      handler: async (args: ClickToolArgs, ctx) =>
        run(
          ctx,
          'cua_click',
          `target=${targetSummary(args.element_id, args.x, args.y)} button=${args.button ?? 'left'} count=${args.count ?? 1}${args.modifiers?.length ? ` modifiers=${args.modifiers.join('+')}` : ''}${args.hold_ms !== undefined ? ` hold_ms=${args.hold_ms}` : ''}${args.relative ? ' relative' : ''}`,
          async (call) => {
            await service.click(call, {
              elementId: args.element_id,
              x: args.x,
              y: args.y,
              captureId: args.capture_id,
              button: args.button,
              count: args.count,
              modifiers: args.modifiers,
              holdMs: args.hold_ms,
              relative: args.relative,
            })
            const where = args.element_id
              ? `element ${args.element_id}`
              : `(${args.x},${args.y}${args.relative ? ' relative' : ''})`
            const result = await inputResult(call, `Clicked ${args.button ?? 'left'} on ${where}.`)
            return { result, summary: 'clicked' }
          },
        ),
    }),

    defineTool({
      name: 'cua_drag',
      description: `Drag in the active window with foreground pointer input. ${APPROVAL_NOTE}`,
      input: {
        from_element_id: z.string().describe('Element id from the latest cua_observe for the drag start.').optional(),
        from_x: z.number().describe('Start x in the screenshot pixel coordinates; requires from_y.').optional(),
        from_y: z.number().describe('Start y in the screenshot pixel coordinates; requires from_x.').optional(),
        from_capture_id: z.string().describe('Optional capture id for the drag start point; defaults to the latest screenshot.').optional(),
        to_element_id: z.string().describe('Element id from the latest cua_observe for the drag end.').optional(),
        to_x: z.number().describe('End x in the screenshot pixel coordinates; requires to_y.').optional(),
        to_y: z.number().describe('End y in the screenshot pixel coordinates; requires to_x.').optional(),
        to_capture_id: z.string().describe('Optional capture id for the drag end point; defaults to the latest screenshot.').optional(),
        button: buttonParam.optional(),
        duration_ms: z.number().describe('Drag duration in milliseconds (50-5000, default 400).').optional(),
        relative: z.boolean().describe('Treat point coordinates as integers 0-999 thousandths of the window size (cannot be used with element targets).').optional(),
      },
      handler: async (args: DragToolArgs, ctx) =>
        run(
          ctx,
          'cua_drag',
          `from=${targetSummary(args.from_element_id, args.from_x, args.from_y)} to=${targetSummary(args.to_element_id, args.to_x, args.to_y)} button=${args.button ?? 'left'}${args.relative ? ' relative' : ''}`,
          async (call) => {
            await service.drag(call, {
              fromElementId: args.from_element_id,
              fromX: args.from_x,
              fromY: args.from_y,
              fromCaptureId: args.from_capture_id,
              toElementId: args.to_element_id,
              toX: args.to_x,
              toY: args.to_y,
              toCaptureId: args.to_capture_id,
              button: args.button,
              durationMs: args.duration_ms,
              relative: args.relative,
            })
            const result = await inputResult(
              call,
              `Dragged ${args.button ?? 'left'} from ${targetSummary(args.from_element_id, args.from_x, args.from_y)} to ${targetSummary(args.to_element_id, args.to_x, args.to_y)}.`,
            )
            return { result, summary: 'dragged' }
          },
        ),
    }),

    defineTool({
      name: 'cua_scroll',
      description: `Scroll the active window with the mouse wheel at a point, element, or the window center. ${APPROVAL_NOTE}`,
      input: {
        dx: z.number().describe('Horizontal notches (positive scrolls right, -50..50); at least one of dx or dy must be non-zero.').optional(),
        dy: z.number().describe('Vertical notches (positive scrolls down, -50..50); at least one of dx or dy must be non-zero.').optional(),
        at_element_id: z.string().describe('Element id from the latest cua_observe to scroll over.').optional(),
        at_x: z.number().describe('X in the screenshot pixel coordinates; requires at_y.').optional(),
        at_y: z.number().describe('Y in the screenshot pixel coordinates; requires at_x.').optional(),
        at_capture_id: z.string().describe('Optional capture id for the scroll point; defaults to the latest screenshot.').optional(),
        relative: z.boolean().describe('Treat at_x/at_y as integers 0-999 thousandths of the window size (cannot be used with at_element_id).').optional(),
      },
      handler: async (args: ScrollToolArgs, ctx) =>
        run(
          ctx,
          'cua_scroll',
          `dx=${args.dx ?? 0} dy=${args.dy ?? 0}${args.at_element_id || args.at_x !== undefined || args.at_y !== undefined ? ` at=${targetSummary(args.at_element_id, args.at_x, args.at_y)}` : ''}${args.relative ? ' relative' : ''}`,
          async (call) => {
            const result = await service.scroll(call, {
              dx: args.dx,
              dy: args.dy,
              atElementId: args.at_element_id,
              atX: args.at_x,
              atY: args.at_y,
              atCaptureId: args.at_capture_id,
              relative: args.relative,
            })
            const toolResult = await inputResult(
              call,
              `Scrolled dx=${String(result.dx ?? args.dx ?? 0)} dy=${String(result.dy ?? args.dy ?? 0)}.`,
            )
            return { result: toolResult, summary: 'scrolled' }
          },
        ),
    }),

    defineTool({
      name: 'cua_type',
      description:
        `Type Unicode text into the focused control of the active window. Click a field first; direct Unicode injection does not drive IME composition — prefer cua_set_value for writable controls. Clipboard paste is not available. ${APPROVAL_NOTE}`,
      input: {
        text: z.string().describe('Text to type (1-8000 characters per call).'),
      },
      handler: async (args: TypeToolArgs, ctx) =>
        run(ctx, 'cua_type', `text(${args.text.length} chars)`, async (call) => {
          const result = await service.typeText(call, args.text)
          const base = `Typed ${String(result.typed ?? args.text.length)} characters.`
          const hint = typeof result.hint === 'string' && result.hint.trim().length > 0 ? result.hint : ''
          const toolResult = await inputResult(call, hint ? `${base}\n${hint}` : base)
          return { result: toolResult, summary: `${args.text.length} chars` }
        }),
    }),

    defineTool({
      name: 'cua_key',
      description: `Press a key or key combination in the active window. ${APPROVAL_NOTE}`,
      input: {
        chord: z.string().describe('Chord such as "enter", "ctrl+a", "shift+tab", or "alt+f4".'),
      },
      handler: async (args: KeyToolArgs, ctx) =>
        run(ctx, 'cua_key', `chord=${args.chord}`, async (call) => {
          await service.pressKey(call, args.chord)
          const toolResult = await inputResult(call, `Pressed ${args.chord}.`)
          return { result: toolResult, summary: `pressed ${args.chord}` }
        }),
    }),

    defineTool({
      name: 'cua_invoke',
      description:
        `Perform an element's default UI Automation action (invoke, toggle, select, or expand) in the active window. ${APPROVAL_NOTE}`,
      input: { element_id: elementIdParam },
      handler: async (args: InvokeToolArgs, ctx) =>
        run(ctx, 'cua_invoke', `element=${args.element_id}`, async (call) => {
          const result = await service.invoke(call, args.element_id)
          const performed = typeof result.performed === 'string' ? result.performed : 'action'
          return {
            result: { content: [{ type: 'text', text: `Performed ${performed} on ${args.element_id}.` }] },
            summary: performed,
          }
        }),
    }),

    defineTool({
      name: 'cua_set_value',
      description:
        `Set an element's value through UI Automation in the active window. Writable value controls are set through ValuePattern; range controls (sliders, spinners) accept a finite numeric value within their range via RangeValuePattern. ${APPROVAL_NOTE}`,
      input: {
        element_id: elementIdParam,
        value: z.union([z.string(), z.number()]).describe('Replacement value (string up to 10000 characters, or finite number).'),
      },
      handler: async (args: SetValueToolArgs, ctx) =>
        run(ctx, 'cua_set_value', `element=${args.element_id}`, async (call) => {
          await service.setValue(call, args.element_id, args.value)
          return {
            result: { content: [{ type: 'text', text: `Set value on ${args.element_id}.` }] },
            summary: 'value set',
          }
        }),
    }),

    defineTool({
      name: 'cua_activate',
      description:
        `Bring a window to the foreground (restoring it if minimized) and make it the active window. ${APPROVAL_NOTE}`,
      input: {
        window_id: z.string().describe('Window id from cua_list_windows; defaults to the active window.').optional(),
      },
      handler: async (args: ActivateToolArgs, ctx) =>
        run(ctx, 'cua_activate', `window=${args.window_id ?? 'active'}`, async (call) => {
          await service.activate(call, args.window_id)
          return {
            result: {
              content: [{ type: 'text', text: `Activated window ${args.window_id ?? 'active'}.` }],
            },
            summary: 'activated',
          }
        }),
    }),

    defineTool({
      name: 'cua_launch',
      description:
        `Launch an executable on the desktop and return its PID; use cua_list_windows to find its window. ${APPROVAL_NOTE}`,
      input: {
        path: z.string().describe('Fully qualified path to an .exe file.'),
        args: z.array(z.string()).describe('Command-line arguments (up to 64).').optional(),
        cwd: z.string().describe('Absolute working directory.').optional(),
      },
      handler: async (args: LaunchToolArgs, ctx) =>
        run(ctx, 'cua_launch', `path=${args.path}${args.args?.length ? ` args=${args.args.length}` : ''}`, async (call) => {
          const result = await service.launch(call, {
            path: args.path,
            args: args.args,
            cwd: args.cwd,
          })
          const pid = typeof result.pid === 'number' ? result.pid : null
          const launchedPath = typeof result.path === 'string' ? result.path : args.path
          return {
            result: {
              content: [{ type: 'text', text: `Launched ${launchedPath}${pid !== null ? ` (pid ${pid})` : ''}.` }],
            },
            summary: 'launched',
          }
        }),
    }),

    defineTool({
      name: 'cua_annotate',
      description:
        'Draw temporary annotations over the screen (rectangle, ellipse, line, arrow, or one-line text) to show the user what you mean, for example circling where to click. Coordinates use the latest screenshot\'s pixel coordinates (the same space as cua_click); take a screenshot of the active window first. Annotations are click-through, never intercept input, stay visible for ttl_ms (default 10 s, max 60 s), and do not appear in later screenshots.',
      input: {
        items: z.array(annotateItemSchema).describe('Annotations to draw (1-16 items).'),
        ttl_ms: z.number().describe('How long the annotations stay on screen in milliseconds (200-60000, default 10000).').optional(),
        capture_id: z.string().describe('Optional capture id from a previous cua_screenshot of the active window; defaults to the latest screenshot.').optional(),
      },
      handler: async (args: AnnotateToolArgs, ctx) =>
        run(
          ctx,
          'cua_annotate',
          `items=${Array.isArray(args.items) ? args.items.length : 0}${args.ttl_ms !== undefined ? ` ttl_ms=${args.ttl_ms}` : ''}`,
          async (call) => {
            const items = (Array.isArray(args.items) ? args.items : []).map((item) =>
              toAnnotateItem(item && typeof item === 'object' ? item : {}),
            )
            const result = await service.annotate(call, {
              items,
              ...(args.ttl_ms !== undefined ? { ttlMs: args.ttl_ms } : {}),
              ...(args.capture_id !== undefined ? { captureId: args.capture_id } : {}),
            })
            const ttl = args.ttl_ms ?? 10_000
            return {
              result: {
                content: [{
                  type: 'text',
                  text: `Annotated ${items.length} item(s) on screen for ${ttl} ms${result.ids.length > 0 ? ` (ids: ${result.ids.join(', ')})` : ''}.`,
                }],
              },
              summary: `${items.length} annotation(s)`,
            }
          },
        ),
    }),

    defineTool({
      name: 'cua_watch',
      description:
        'Sample a short, bounded burst of screen frames so you can see change over time (the model has no continuous screen input; this is the closest to live viewing). Returns a JSON summary text block followed by up to max_frames image blocks in time order (JPEG for desktop/monitor streams; the helper\'s PNG or JPEG for window screenshots). target "window" (default) samples the active window (or window_id) and uses that application\'s approval; target "desktop" samples all monitors and target "monitor" one monitor (monitor_id from cua_list_windows; must be a reported monitor id) — the first desktop/monitor call asks the user to approve screen viewing. fps 1-4 (default 2), duration_ms 500-5000 (default 1500), max_frames 1-8 distinct frames (default 4), max_side 160-960 (default 480). The call returns after roughly duration_ms and the frames appear in your next turn; identical consecutive samples are skipped (frames[].skipped and the summary skipped total). A window burst takes at most 12 screenshots; summary reason is max_frames, duration, stream_stopped, or sample_limit. Coordinates in each frame use that frame\'s width x height. Frames count toward the session image budget; call it again for a fresh burst rather than expecting a persistent stream.',
      input: {
        target: z.enum(['window', 'desktop', 'monitor']).describe('What to sample: "window" (default), "desktop" (all monitors), or "monitor" (one monitor).').optional(),
        window_id: z.string().describe('Window id from cua_list_windows; defaults to the active window. Only for target "window".').optional(),
        monitor_id: z.string().describe('Monitor id from cua_list_windows monitor metadata; required for target "monitor".').optional(),
        fps: z.number().describe('Sampling rate in frames per second (1-4, default 2).').optional(),
        duration_ms: z.number().describe('Sampling window in milliseconds (500-5000, default 1500).').optional(),
        max_frames: z.number().describe('Maximum distinct frames to return (1-8, default 4).').optional(),
        max_side: z.number().describe('Longest frame side in pixels (160-960, default 480).').optional(),
      },
      annotations: readOnly,
      handler: async (args: WatchToolArgs, ctx) =>
        run(
          ctx,
          'cua_watch',
          `target=${args.target ?? 'window'}${args.window_id ? ` window=${args.window_id}` : ''}${args.monitor_id ? ` monitor=${args.monitor_id}` : ''} fps=${args.fps ?? WATCH_DEFAULT_FPS} duration_ms=${args.duration_ms ?? WATCH_DEFAULT_DURATION_MS} max_frames=${args.max_frames ?? WATCH_DEFAULT_MAX_FRAMES}`,
          async (call) => {
            const result = await service.watch(call, {
              target: args.target,
              windowId: args.window_id,
              monitorId: args.monitor_id,
              fps: args.fps,
              durationMs: args.duration_ms,
              maxFrames: args.max_frames,
              maxSide: args.max_side,
            })
            const summary = {
              target: result.target,
              ...(result.windowId ? { windowId: result.windowId } : {}),
              ...(result.monitorId ? { monitorId: result.monitorId } : {}),
              fps: result.fps,
              durationMs: result.durationMs,
              skipped: result.skipped,
              reason: result.reason,
              frames: result.frames.map((frame) => ({
                index: frame.index,
                tMs: frame.tMs,
                width: frame.width,
                height: frame.height,
                capturedAt: frame.capturedAt,
                mimeType: frame.mimeType,
                skipped: frame.skipped,
              })),
            }
            const content: CallToolResult['content'] = [
              { type: 'text', text: JSON.stringify(summary) },
              ...result.frames.map((frame) => ({
                type: 'image' as const,
                data: frame.data,
                mimeType: frame.mimeType,
              })),
            ]
            return {
              result: { content },
              summary: `${result.target} ${result.frames.length} frame(s)`,
            }
          },
        ),
    }),

    defineTool({
      name: 'cua_move',
      description:
        `Move the pointer to an element or point in the active window without clicking. Foreground pointer input: brings the active window to front. Coordinates use the latest screenshot (or 0-999 thousandths with relative: true). ${APPROVAL_NOTE}`,
      input: {
        element_id: z.string().describe('Element id from the latest cua_observe; mutually exclusive with x/y.').optional(),
        x: z.number().describe('Horizontal point in the screenshot pixel coordinates (or 0-999 when relative is true); requires y.').optional(),
        y: z.number().describe('Vertical point in the screenshot pixel coordinates (or 0-999 when relative is true); requires x.').optional(),
        capture_id: z.string().describe('Optional capture id from a previous cua_screenshot (must belong to the active window); defaults to the latest screenshot.').optional(),
        relative: z.boolean().describe('Treat x/y as integers 0-999 thousandths of the window size (requires a screenshot of the window).').optional(),
      },
      handler: async (args: MoveToolArgs, ctx) =>
        run(
          ctx,
          'cua_move',
          `target=${targetSummary(args.element_id, args.x, args.y)}${args.relative ? ' relative' : ''}`,
          async (call) => {
            const result = await service.move(call, {
              elementId: args.element_id,
              x: args.x,
              y: args.y,
              captureId: args.capture_id,
              relative: args.relative,
            })
            const x = typeof result.x === 'number' ? result.x : '?'
            const y = typeof result.y === 'number' ? result.y : '?'
            return {
              result: { content: [{ type: 'text', text: `Moved pointer to (${x},${y}).${heldSuffix(call)}` }] },
              summary: 'moved',
            }
          },
        ),
    }),

    defineTool({
      name: 'cua_toggle_mouse',
      description:
        `Press or release one mouse button at the current pointer position without moving it. A down is held across calls until the matching up; another action that needs the held button fails with INPUT_BUSY, and the plugin releases held buttons on session revocation, eviction, or dispose. ${APPROVAL_NOTE}`,
      input: {
        button: buttonParam.optional(),
        state: z.enum(['down', 'up']).describe('Press (down) or release (up) the button.'),
      },
      handler: async (args: ToggleMouseToolArgs, ctx) =>
        run(
          ctx,
          'cua_toggle_mouse',
          `button=${args.button ?? 'left'} state=${args.state}`,
          async (call) => {
            await service.toggleMouse(call, { button: args.button ?? 'left', state: args.state })
            return {
              result: {
                content: [{
                  type: 'text',
                  text: `Mouse button ${args.button ?? 'left'} ${args.state}.${heldSuffix(call)}`,
                }],
              },
              summary: `mouse ${args.state}`,
            }
          },
        ),
    }),

    defineTool({
      name: 'cua_key_event',
      description:
        `Send one key-down or key-up event for a single key (including modifier keys such as shift, ctrl, alt, or win) to the active window. Held keys stay down across calls until the matching up and are reported; release them explicitly (the plugin also releases them on session cleanup). For complete keystrokes prefer cua_key. ${APPROVAL_NOTE}`,
      input: {
        key: z.string().describe('Single key name such as "shift", "ctrl", "enter" or "a" (modifiers are their own key events).'),
        state: z.enum(['down', 'up']).describe('Press (down) or release (up) the key.'),
      },
      handler: async (args: KeyEventToolArgs, ctx) =>
        run(
          ctx,
          'cua_key_event',
          `key=${args.key} state=${args.state}`,
          async (call) => {
            await service.keyEvent(call, { key: args.key, state: args.state })
            return {
              result: {
                content: [{
                  type: 'text',
                  text: `Key ${args.key.trim().toLowerCase()} ${args.state}.${heldSuffix(call)}`,
                }],
              },
              summary: `key ${args.state}`,
            }
          },
        ),
    }),

    defineTool({
      name: 'cua_show',
      description:
        `Restore or show a window in the background without activating it or taking focus (ShowWindowAsync SW_SHOWNOACTIVATE). Use it to bring back a minimized window before a screenshot or an action; use cua_activate when foreground input is needed. ${APPROVAL_NOTE}`,
      input: {
        window_id: z.string().describe('Window id from cua_list_windows; defaults to the active window.').optional(),
      },
      handler: async (args: ShowToolArgs, ctx) =>
        run(ctx, 'cua_show', `window=${args.window_id ?? 'active'}`, async (call) => {
          const result = await service.show(call, args.window_id)
          const shownId = typeof result.windowId === 'string' ? result.windowId : (args.window_id ?? 'active')
          const changed = result.foregroundChanged === true ? ' (foreground changed)' : ''
          return {
            result: {
              content: [{ type: 'text', text: `Showed window ${shownId} without activating it${changed}.` }],
            },
            summary: 'shown',
          }
        }),
    }),

    defineTool({
      name: 'cua_list_actions',
      description:
        `List the named UI Automation actions an element supports (Invoke.Invoke, Toggle.Toggle, SelectionItem.*, ExpandCollapse.*, ScrollItem.ScrollIntoView, Value.SetValue, RangeValue.SetValue, Scroll.SetScrollPercent, Scroll.Scroll), each with its argument schema when it takes one. Read-only; use cua_perform_action to run an action. ${APPROVAL_NOTE}`,
      input: { element_id: elementIdParam },
      annotations: readOnly,
      handler: async (args: ListActionsToolArgs, ctx) =>
        run(ctx, 'cua_list_actions', `element=${args.element_id}`, async (call) => {
          const result = await service.listActions(call, { elementId: args.element_id })
          const rawActions = Array.isArray(result.actions) ? result.actions : []
          const lines: string[] = []
          for (const item of rawActions) {
            if (!item || typeof item !== 'object') continue
            const record = item as { name?: unknown; schema?: unknown }
            if (typeof record.name !== 'string') continue
            lines.push(record.schema !== undefined ? `- ${record.name} ${JSON.stringify(record.schema)}` : `- ${record.name}`)
          }
          const text = lines.length > 0
            ? `Actions for ${args.element_id}:\n${lines.join('\n')}`
            : `No named actions for ${args.element_id} (it may still support cua_invoke or cua_set_value).`
          return {
            result: { content: [{ type: 'text', text }] },
            summary: `${lines.length} action(s)`,
          }
        }),
    }),

    defineTool({
      name: 'cua_perform_action',
      description:
        `Perform a named UI Automation action on an element from the latest observation. Use cua_list_actions for action names and argument schemas; actions with required fields take an argument object matching the schema (for example Value.SetValue {"value":"hello"}). Validates the element, action and argument before dispatch and never falls back to pointer input. ${APPROVAL_NOTE}`,
      input: {
        element_id: elementIdParam,
        action: z.string().describe('Action name from cua_list_actions, for example "ExpandCollapse.Expand" or "Scroll.SetScrollPercent".'),
        argument: z.record(z.string(), z.unknown()).describe('Optional argument object matching the action schema.').optional(),
      },
      handler: async (args: PerformActionToolArgs, ctx) =>
        run(ctx, 'cua_perform_action', `element=${args.element_id} action=${args.action}`, async (call) => {
          const result = await service.performAction(call, {
            elementId: args.element_id,
            action: args.action,
            argument: args.argument,
          })
          const performed = typeof result.performed === 'string' ? result.performed : args.action
          return {
            result: { content: [{ type: 'text', text: `Performed ${performed} on ${args.element_id}.` }] },
            summary: performed,
          }
        }),
    }),

    defineTool({
      name: 'cua_select_text',
      description:
        `Select a literal occurrence of text in an element that supports the UI Automation TextPattern, or place the cursor before/after it (selection_type). When the text occurs more than once, pass prefix and/or suffix to pick the occurrence; the control must retain the requested selection (SELECTION_CHANGED otherwise). ${APPROVAL_NOTE}`,
      input: {
        element_id: elementIdParam,
        text: z.string().describe('Literal text to find and select (1-2000 characters).'),
        prefix: z.string().describe('Optional text immediately before the occurrence to disambiguate repeated matches (up to 500 characters).').optional(),
        suffix: z.string().describe('Optional text immediately after the occurrence to disambiguate repeated matches (up to 500 characters).').optional(),
        selection_type: z.enum(['text', 'cursor_before', 'cursor_after']).describe('Select the text (default) or place the cursor before/after it.').optional(),
      },
      handler: async (args: SelectTextToolArgs, ctx) =>
        run(
          ctx,
          'cua_select_text',
          `element=${args.element_id} text(${args.text.length} chars)${args.selection_type ? ` ${args.selection_type}` : ''}`,
          async (call) => {
            await service.selectText(call, {
              elementId: args.element_id,
              text: args.text,
              prefix: args.prefix,
              suffix: args.suffix,
              selectionType: args.selection_type,
            })
            const mode = args.selection_type ?? 'text'
            const text = mode === 'text'
              ? `Selected ${JSON.stringify(args.text)} in ${args.element_id}.`
              : `Placed the cursor ${mode === 'cursor_before' ? 'before' : 'after'} ${JSON.stringify(args.text)} in ${args.element_id}.`
            return { result: { content: [{ type: 'text', text }] }, summary: mode }
          },
        ),
    }),
  ]
}