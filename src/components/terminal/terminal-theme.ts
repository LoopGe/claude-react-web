// Resolves the app's CSS colour tokens into concrete rgb()/rgba() strings for
// xterm's theme.
//
// xterm 6's theme parser only understands hex and rgb()/rgba(): a color-mix()
// value fails to parse and is silently replaced by xterm's default (white-30%
// selection blended over the terminal background, black background). On the
// light theme that default blends to white over the white terminal, so the
// selection highlight is completely invisible. Tokens like --term-selection
// (accent mixed with transparent) and --bg (surface-alpha color-mix) must
// therefore be resolved by the browser before they reach xterm.

export interface ThemeColorProbe {
  readonly element: HTMLElement
  readonly context: CanvasRenderingContext2D | null
}

export function createThemeColorProbe(): ThemeColorProbe {
  const element = document.createElement('span')
  element.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none'
  document.body.appendChild(element)
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  return { element, context: canvas.getContext('2d', { willReadFrequently: true }) }
}

export function disposeThemeColorProbe(probe: ThemeColorProbe): void {
  probe.element.remove()
}

/** Resolve a computed CSS colour (var()/color-mix() included) to an
 *  rgb()/rgba() string xterm's theme parser accepts. */
export function resolveThemeColor(probe: ThemeColorProbe, cs: CSSStyleDeclaration, name: string): string {
  const raw = cs.getPropertyValue(name).trim()
  // happy-dom (unit tests) loads no CSS, so tokens read as '' there.
  if (!raw) return ''
  // Reset first so an invalid value cannot leave the previous colour in place.
  probe.element.style.color = ''
  probe.element.style.color = raw
  const resolved = getComputedStyle(probe.element).color
  // rgb()/rgba() (browsers) and literal hex (happy-dom keeps the declared
  // hex instead of converting) are both accepted by xterm's theme parser.
  if (resolved.startsWith('rgb') || /^#[0-9a-f]{3,8}$/i.test(resolved)) return resolved
  // Chromium computes color-mix() to `color(srgb r g b / a)`. Canvas accepts
  // it and hands back unpremultiplied RGBA pixels, which xterm parses.
  const context = probe.context
  if (!context) throw new Error('terminal theme colour resolution needs a 2D canvas context')
  context.clearRect(0, 0, 1, 1)
  context.fillStyle = resolved
  context.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
  return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`
}
