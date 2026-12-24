// Unified "Appearance" popover — one entry point for skin, light/dark mode,
// accent colour, and the four global display presets (transcript spacing,
// message text density, font size, animation speed). Replaces the old
// standalone ThemeToggle (cycle button) + AccentPicker (swatch trigger) in
// the toolbar.
//
// Reuses the project's established popover conventions:
//   - AccentPicker: uncontrolled trigger button → getBoundingClientRect()
//     anchor → portal-to-body panel (here we portal the panel too).
//   - ModelPicker / ContextMenu: fixed positioning, viewport clamp,
//     mousedown-outside + capture-phase Escape dismissal.
//
// The accent section embeds the already-exported <AccentSwatchGrid> so the
// swatch/custom/recents behaviour stays identical to the old picker.

import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'
import type { RefObject } from 'react'
import { FloatingSurfaceProvider, useFloatingSurface } from '../hooks/useFloatingSurface'
import type { FloatingDismissReason } from '../hooks/floating-surface-registry'
import type { ContrastLevel, Skin, Theme, TransparencyMode } from '../utils/theme'
import { ACCENT_COLORS, markPortaledSurface } from '../theme'
import { useOutsideMouseDown } from '../hooks/useOutsideMouseDown'
import type { BackgroundSetting } from '../theme'
import type { DisplayPresetPrefs } from '../types/config'
import { useT } from '../i18n/useT'
import type { SettingsKey } from '../../shared/i18n/dictionaries/en/settings'
import { ROW_GAP_LABEL_KEYS, ROW_GAP_PRESETS } from '../../shared/row-gap'
import { TEXT_SPACING_LABEL_KEYS, TEXT_SPACING_PRESETS } from '../../shared/text-spacing'
import { FONT_SIZE_LABEL_KEYS, FONT_SIZE_PRESETS } from '../../shared/font-size'
import { ANIMATION_SPEED_LABEL_KEYS, ANIMATION_SPEED_PRESETS } from '../../shared/animation-speed'
import { AccentSwatchGrid } from './AccentPicker'
import { HoverHint } from './HoverHint'
import { BackgroundPicker } from './BackgroundPicker'
import { HoverPopover } from './HoverPopover'
import { Segmented } from './Segmented'
import { IconSparkles, IconSun, IconMoon, IconMonitor, IconCheck } from './icons/ToolIcons'

interface Props {
  skin: Skin
  mode: Theme
  accentColor: string
  onSkin: (skin: Skin) => void
  onMode: (mode: Theme) => void
  onAccent: (color: string) => void
  background?: BackgroundSetting
  onBackgroundChange?: (next: BackgroundSetting) => void
  transparency?: TransparencyMode
  onTransparency?: (mode: TransparencyMode) => void
  /** Material skin contrast level; hidden on the default skin. */
  contrast?: ContrastLevel
  onContrast?: (level: ContrastLevel) => void
  /** The four global display presets this popover now owns (moved here from
   *  Global Settings → Appearance). Saved immediately by the parent. */
  displayPrefs: DisplayPresetPrefs
  onDisplayPrefChange: (patch: Partial<DisplayPresetPrefs>) => void
  className?: string
}

const SKIN_OPTIONS: { value: Skin; labelKey: SettingsKey; descKey: SettingsKey }[] = [
  {
    value: 'default',
    labelKey: 'appearance.skin.default.label',
    descKey: 'appearance.skin.default.desc',
  },
  {
    value: 'material',
    labelKey: 'appearance.skin.material.label',
    descKey: 'appearance.skin.material.desc',
  },
]

const BACKGROUND_DEFAULT: BackgroundSetting = { pref: { kind: 'none' }, opacity: 0.85 }

const MODE_OPTIONS: { value: Theme; labelKey: SettingsKey; icon: ReactNode }[] = [
  { value: 'light', labelKey: 'appearance.mode.light', icon: <IconSun size={16} /> },
  { value: 'dark', labelKey: 'appearance.mode.dark', icon: <IconMoon size={16} /> },
  { value: 'system', labelKey: 'appearance.mode.system', icon: <IconMonitor size={16} /> },
]

const TRANSPARENCY_MODES: readonly TransparencyMode[] = ['glass', 'no-frost', 'opaque']
const TRANSPARENCY_LABEL_KEYS: Record<TransparencyMode, SettingsKey> = {
  glass: 'appearance.transparency.glass',
  'no-frost': 'appearance.transparency.noFrost',
  opaque: 'appearance.transparency.opaque',
}

const CONTRAST_LEVELS: readonly ContrastLevel[] = ['standard', 'medium', 'high']
const CONTRAST_LABEL_KEYS: Record<ContrastLevel, SettingsKey> = {
  standard: 'appearance.contrast.standard',
  medium: 'appearance.contrast.medium',
  high: 'appearance.contrast.high',
}

/** One Display row: title + its grid-variant Segmented. `title` drives both
 *  the visible label and the radiogroup's aria-label so they cannot drift. */
function PresetRow<T extends string>({
  title,
  value,
  options,
  labelKeys,
  onChange,
}: {
  title: string
  value: T
  options: readonly T[]
  labelKeys: Record<T, SettingsKey>
  onChange: (v: T) => void
}) {
  const t = useT('settings')
  return (
    <div className="appearance-preset-row">
      <span className="appearance-preset-label">{title}</span>
      <Segmented
        variant="grid"
        ariaLabel={title}
        value={value}
        options={options}
        labelFor={(v) => t(labelKeys[v])}
        onChange={onChange}
      />
    </div>
  )
}

function AppearancePopover({
  skin,
  mode,
  accentColor,
  onSkin,
  onMode,
  onAccent,
  background = BACKGROUND_DEFAULT,
  onBackgroundChange = () => {},
  transparency = 'glass',
  onTransparency = () => {},
  contrast = 'standard',
  onContrast = () => {},
  displayPrefs,
  onDisplayPrefChange,
  anchor,
  triggerRef,
  onClose,
}: {
  skin: Skin
  mode: Theme
  accentColor: string
  onSkin: (skin: Skin) => void
  onMode: (mode: Theme) => void
  onAccent: (color: string) => void
  background?: BackgroundSetting
  onBackgroundChange?: (next: BackgroundSetting) => void
  transparency?: TransparencyMode
  onTransparency?: (mode: TransparencyMode) => void
  contrast?: ContrastLevel
  onContrast?: (level: ContrastLevel) => void
  displayPrefs: DisplayPresetPrefs
  onDisplayPrefChange: (patch: Partial<DisplayPresetPrefs>) => void
  anchor: { x: number; y: number }
  /** The Theme button — a TOGGLE, so it must be exempt from the outside-press
   *  dismissal or it can never close this popover (see the hook). */
  triggerRef: RefObject<HTMLButtonElement | null>
  onClose: (reason?: FloatingDismissReason) => void
}) {
  const t = useT('settings')
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ x: number; y: number }>(anchor)

  // Measure then nudge inward to stay in the viewport (mirrors ModelPicker).
  // Re-clamped whenever the panel itself resizes, not just on open: the
  // Display section's Font size control rescales this panel's own labels while
  // it is open, and switching Background to a custom wallpaper grows it too —
  // without a re-measure the growing box would spill off the bottom edge.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // App-level surface (no per-session accent to carry), but the wallpaper
    // fill remap must be re-declared for this <body> child — the skin cards,
    // accent/skill rows and inputs inside read --bg-elev* and would otherwise
    // sit opaque while the panel behind them dims.
    markPortaledSurface(el)
    const clamp = () => {
      // Use the visual viewport when available: a mobile keyboard shrinks it
      // without changing innerHeight. The height cap is applied HERE (not
      // only in CSS) so the cap and the position share one viewport source.
      const vv = window.visualViewport
      const vw = vv?.width ?? window.innerWidth
      const vh = vv?.height ?? window.innerHeight
      const cap = Math.max(0, vh - 24)
      if (el.style.maxHeight !== `${cap}px`) el.style.maxHeight = `${cap}px`
      // offsetWidth/offsetHeight, NOT getBoundingClientRect: the entrance
      // animation still holds scale(0.98) when this first runs, and a
      // transformed rect measures ~2% short — enough to place a capped panel
      // below the viewport. Offset metrics ignore transforms.
      const w = el.offsetWidth
      const h = el.offsetHeight
      const margin = 12
      const nx = Math.max(margin, Math.min(anchor.x, vw - w - margin))
      const ny = Math.max(margin, Math.min(anchor.y, vh - h - margin))
      setPos((prev) => (prev.x === nx && prev.y === ny ? prev : { x: nx, y: ny }))
    }
    clamp()
    // A viewport resize changes neither the panel's own border box nor its
    // configured anchor, so the ResizeObserver alone would miss it.
    window.addEventListener('resize', clamp)
    window.visualViewport?.addEventListener('resize', clamp)
    // The visual viewport can PAN (pinch-zoom / focus scroll) without a
    // height change; subscribe to scroll as well so the panel is re-clamped.
    window.visualViewport?.addEventListener('scroll', clamp)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(clamp)
    ro?.observe(el)
    return () => {
      window.removeEventListener('resize', clamp)
      window.visualViewport?.removeEventListener('resize', clamp)
      window.visualViewport?.removeEventListener('scroll', clamp)
      ro?.disconnect()
    }
  }, [anchor.x, anchor.y])

  // Outside-click dismissal. The trigger is exempt because it toggles: closing
  // on its own mousedown would unmount this popover before the click lands, and
  // that click would read a stale open=false and re-anchor — the Theme button
  // could never close its own popover.
  const { surfaceId } = useFloatingSurface({
    kind: 'popover',
    active: true,
    phase: 'open',
    getContainer: () => ref.current,
    getTrigger: () => triggerRef.current,
    onDismiss: onClose,
    onEscape: () => onClose(),
  })
  useOutsideMouseDown({ ref, onClose, triggerRef, surfaceId })

  return (
    <FloatingSurfaceProvider surfaceId={surfaceId}>
      {createPortal(
    <div
      ref={ref}
      className="appearance-panel"
      style={{ left: pos.x, top: pos.y }}
      role="dialog"
      aria-label={t('appearance.theme')}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* Skin */}
      <div className="appearance-section">
        <div className="appearance-heading">{t('appearance.theme')}</div>
        <div className="appearance-skin-row">
          {SKIN_OPTIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              className={`appearance-skin-card${skin === o.value ? ' active' : ''}`}
              onClick={() => onSkin(o.value)}
              aria-pressed={skin === o.value}
            >
              <span className="appearance-skin-label">{t(o.labelKey)}</span>
              <span className="appearance-skin-desc">{t(o.descKey)}</span>
              {skin === o.value && (
                <span className="appearance-skin-check" aria-hidden>
                  <IconCheck size={14} />
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Mode */}
      <div className="appearance-section">
        <div className="appearance-heading">{t('appearance.mode')}</div>
        <div
          className="appearance-mode-row"
          role="radiogroup"
          aria-label={t('appearance.colourMode')}
        >
          {MODE_OPTIONS.map((o) => (
            <HoverHint key={o.value} label={t(o.labelKey)} side="top">
              <button
                type="button"
                className={`appearance-mode-btn${mode === o.value ? ' active' : ''}`}
                onClick={() => onMode(o.value)}
                role="radio"
                aria-checked={mode === o.value}
              >
                {o.icon}
                <span>{t(o.labelKey)}</span>
              </button>
            </HoverHint>
          ))}
        </div>
      </div>

      {/* Display — the four global typography/spacing/motion presets moved
          here from Global Settings → Appearance. Each click saves immediately
          (server config); unlike the localStorage theme controls above, there
          is no staged Save button. Titles only, no descriptions. */}
      <div className="appearance-section">
        <div className="appearance-heading">{t('appearance.display')}</div>
        <PresetRow
          title={t('appearance.transcriptSpacing')}
          value={displayPrefs.rowGap}
          options={ROW_GAP_PRESETS}
          labelKeys={ROW_GAP_LABEL_KEYS}
          onChange={(rowGap) => onDisplayPrefChange({ rowGap })}
        />
        <PresetRow
          title={t('appearance.textDensity')}
          value={displayPrefs.textSpacing}
          options={TEXT_SPACING_PRESETS}
          labelKeys={TEXT_SPACING_LABEL_KEYS}
          onChange={(textSpacing) => onDisplayPrefChange({ textSpacing })}
        />
        <PresetRow
          title={t('appearance.fontSize')}
          value={displayPrefs.fontSize}
          options={FONT_SIZE_PRESETS}
          labelKeys={FONT_SIZE_LABEL_KEYS}
          onChange={(fontSize) => onDisplayPrefChange({ fontSize })}
        />
        <PresetRow
          title={t('appearance.animationSpeed')}
          value={displayPrefs.animationSpeed}
          options={ANIMATION_SPEED_PRESETS}
          labelKeys={ANIMATION_SPEED_LABEL_KEYS}
          onChange={(animationSpeed) => onDisplayPrefChange({ animationSpeed })}
        />
      </div>

      <div className="appearance-section">
        <PresetRow
          title={t('appearance.transparency')}
          value={transparency}
          options={TRANSPARENCY_MODES}
          labelKeys={TRANSPARENCY_LABEL_KEYS}
          onChange={onTransparency}
        />
      </div>

      {skin === 'material' && (
        <div className="appearance-section">
          <PresetRow
            title={t('appearance.contrast')}
            value={contrast}
            options={CONTRAST_LEVELS}
            labelKeys={CONTRAST_LABEL_KEYS}
            onChange={onContrast}
          />
        </div>
      )}

      {/* Accent */}
      <div className="appearance-section">
        <div className="appearance-heading">{t('appearance.accent')}</div>
        <AccentSwatchGrid
          value={accentColor}
          onChange={(v) => onAccent(v ?? ACCENT_COLORS[0].accent)}
          ariaLabel={t('appearance.accentColour')}
        />
      </div>

      {/* Background */}
      <div className="appearance-section">
        <div className="appearance-heading">{t('appearance.background')}</div>
        <BackgroundPicker setting={background} onChange={onBackgroundChange} />
      </div>
    </div>,
    document.body,
      )}
    </FloatingSurfaceProvider>
  )
}

export function AppearancePanel({
  skin,
  mode,
  accentColor,
  onSkin,
  onMode,
  onAccent,
  background = BACKGROUND_DEFAULT,
  onBackgroundChange = () => {},
  transparency = 'glass',
  onTransparency = () => {},
  contrast = 'standard',
  onContrast = () => {},
  displayPrefs,
  onDisplayPrefChange,
  className,
}: Props) {
  const t = useT('settings')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null)
  const open = anchor !== null

  const toggle = () => {
    if (open) {
      setAnchor(null)
      return
    }
    const rect = triggerRef.current?.getBoundingClientRect()
    if (rect) setAnchor({ x: rect.left, y: rect.bottom + 4 })
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={className}
        onClick={toggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('appearance.theme')}
      >
        <IconSparkles size={16} />
      </button>
      <HoverPopover triggerRef={triggerRef} side="bottom" align="end">
        {t('appearance.themeHint')}
      </HoverPopover>
      {anchor && (
        <AppearancePopover
          skin={skin}
          mode={mode}
          accentColor={accentColor}
          onSkin={onSkin}
          onMode={onMode}
          onAccent={onAccent}
          background={background}
          onBackgroundChange={onBackgroundChange}
          transparency={transparency}
          onTransparency={onTransparency}
          contrast={contrast}
          onContrast={onContrast}
          displayPrefs={displayPrefs}
          onDisplayPrefChange={onDisplayPrefChange}
          anchor={anchor}
          triggerRef={triggerRef}
          onClose={(reason) => {
            setAnchor(null)
            if (!reason) triggerRef.current?.focus()
          }}
        />
      )}
    </>
  )
}
