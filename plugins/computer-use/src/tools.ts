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
}

interface ScrollToolArgs {
  dx?: number
  dy?: number
  at_element_id?: string
  at_x?: number
  at_y?: number
  at_capture_id?: string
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

export function formatObservation(result: RawObserve): string {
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
    lines.push(`${'  '.repeat(depth)}${parts.join(' ')}`)
  }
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
  async function inputResult(call: CuaCall, text: string): Promise<CallToolResult> {
    const frame = await service.actionFrame(call)
    const content: CallToolResult['content'] = [{
      type: 'text',
      text: frame ? `${text}\nPost-action frame ${frame.width}x${frame.height} attached.` : text,
    }]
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
        `Read UI Automation elements of a window and make it the active window. Optional query filters/sorts/projects elements server-side before returning them; element ids stay tied to the full snapshot so filtered elements remain operable. Element ids come from the latest observation. Results include display metadata (dpi, monitor); if the window's DPI or monitor changes, actions fail with DISPLAY_CHANGED and require a fresh observation. ${APPROVAL_NOTE}`,
      input: {
        window_id: windowIdParam,
        max_nodes: z.number().describe('Maximum elements to traverse (1-2000, default 500).').optional(),
        max_depth: z.number().describe('Maximum tree depth (1-32, default 12).').optional(),
        query: selectorSchema.describe(selectorDescription).optional(),
        fields: z.array(z.string()).describe('Optional element fields to project (elementId is always included).').optional(),
        detail: z.enum(['minimal', 'default', 'full']).describe('Projection preset; minimal returns elementId, parentId, role, name, password.').optional(),
      },
      annotations: readOnly,
      handler: async (args: ObserveToolArgs, ctx) =>
        run(
          ctx,
          'cua_observe',
          `window=${args.window_id}${args.max_nodes !== undefined ? ` max_nodes=${args.max_nodes}` : ''}${args.max_depth !== undefined ? ` max_depth=${args.max_depth}` : ''}${args.query ? ' query' : ''}${args.fields?.length ? ` fields=${args.fields.length}` : ''}${args.detail ? ` detail=${args.detail}` : ''}`,
          async (call) => {
            const observed = await service.observe(call, {
              windowId: args.window_id,
              maxNodes: args.max_nodes,
              maxDepth: args.max_depth,
              query: args.query,
              fields: args.fields,
              detail: args.detail,
            })
            return {
              result: { content: [{ type: 'text', text: formatObservation(observed) }] },
              summary: `${observed.matchedCount ?? observed.elements.length}/${observed.nodeCount ?? observed.elements.length} nodes${observed.truncated ? ' truncated' : ''}`,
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
        `Click in the active window with foreground pointer input, which brings the window to front and moves the pointer. ${APPROVAL_NOTE}`,
      input: {
        element_id: z.string().describe('Element id from the latest cua_observe; mutually exclusive with x/y.').optional(),
        x: z.number().describe('Horizontal point in the screenshot pixel coordinates; requires y.').optional(),
        y: z.number().describe('Vertical point in the screenshot pixel coordinates; requires x.').optional(),
        capture_id: z.string().describe('Optional capture id from a previous cua_screenshot (must belong to the active window); defaults to the latest screenshot.').optional(),
        button: buttonParam.optional(),
        count: z.number().describe('Number of clicks (1-3, default 1).').optional(),
        modifiers: z.array(z.enum(['ctrl', 'shift', 'alt', 'win'])).describe('Modifier keys held during the click.').optional(),
      },
      handler: async (args: ClickToolArgs, ctx) =>
        run(
          ctx,
          'cua_click',
          `target=${targetSummary(args.element_id, args.x, args.y)} button=${args.button ?? 'left'} count=${args.count ?? 1}${args.modifiers?.length ? ` modifiers=${args.modifiers.join('+')}` : ''}`,
          async (call) => {
            await service.click(call, {
              elementId: args.element_id,
              x: args.x,
              y: args.y,
              captureId: args.capture_id,
              button: args.button,
              count: args.count,
              modifiers: args.modifiers,
            })
            const where = args.element_id ? `element ${args.element_id}` : `(${args.x},${args.y})`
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
      },
      handler: async (args: DragToolArgs, ctx) =>
        run(
          ctx,
          'cua_drag',
          `from=${targetSummary(args.from_element_id, args.from_x, args.from_y)} to=${targetSummary(args.to_element_id, args.to_x, args.to_y)} button=${args.button ?? 'left'}`,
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
      },
      handler: async (args: ScrollToolArgs, ctx) =>
        run(
          ctx,
          'cua_scroll',
          `dx=${args.dx ?? 0} dy=${args.dy ?? 0}${args.at_element_id || args.at_x !== undefined || args.at_y !== undefined ? ` at=${targetSummary(args.at_element_id, args.at_x, args.at_y)}` : ''}`,
          async (call) => {
            const result = await service.scroll(call, {
              dx: args.dx,
              dy: args.dy,
              atElementId: args.at_element_id,
              atX: args.at_x,
              atY: args.at_y,
              atCaptureId: args.at_capture_id,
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
        `Set an element's value through UI Automation in the active window; only writable value controls are supported. ${APPROVAL_NOTE}`,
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
  ]
}