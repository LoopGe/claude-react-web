// Entry for the desktop update dialog window (crw://app/update-dialog.html).
//
// The window is same-origin with the app, so it boots the same theme the
// main window persisted (localStorage): light/dark, skin, accent, and
// transparency. All copy arrives pre-localized from the main process — the
// packaged path mounts no LocaleProvider and reads no config; only the DEV
// plain-browser harness (no preload bridge) pins a zh LocaleContext for
// review.
import ReactDOM from 'react-dom/client'
import { ACCENT_COLOR_KEY, isHexColor } from '../theme'
import {
  applyContrast,
  applySkin,
  applyTheme,
  applyTransparency,
  getStoredContrast,
  getStoredSkin,
  getStoredTheme,
  isTransparencyMode,
  onSystemThemeChange,
  TRANSPARENCY_KEY,
  type TransparencyMode,
} from '../utils/theme'
import { applyThemeColors } from '../utils/apply-theme-colors'
import '../styles.css'
import '../styles/desktop-update-dialog.css'
import { LocaleContext } from '../i18n/useT'
import { DesktopUpdateDialogWindow } from './DesktopUpdateDialogWindow'

/** useLocalStorage persists JSON; parse with the same guards. */
function readStored<T>(key: string, accept: (v: unknown) => v is T): T | null {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return null
    const v: unknown = JSON.parse(raw)
    return accept(v) ? v : null
  } catch {
    return null
  }
}

/** Mirrors useTransparencyMode's legacy boolean normalization. */
function storedTransparency(): TransparencyMode {
  try {
    const raw = window.localStorage.getItem(TRANSPARENCY_KEY)
    if (raw === null) return 'glass'
    const v: unknown = JSON.parse(raw)
    if (v === true) return 'glass'
    if (v === false) return 'no-frost'
    return isTransparencyMode(v) ? v : 'glass'
  } catch {
    return 'glass'
  }
}

function syncThemeColors(): void {
  const skin = getStoredSkin()
  const accent = readStored(ACCENT_COLOR_KEY, (v): v is string => typeof v === 'string' && isHexColor(v))
  if (accent === null) return
  applyThemeColors({
    skin,
    accent,
    dark: document.documentElement.getAttribute('data-theme') !== 'light',
    contrast: getStoredContrast(),
  })
}

function boot(): void {
  applyTheme(getStoredTheme())
  onSystemThemeChange(() => {
    if (getStoredTheme() === 'system') {
      applyTheme('system')
      syncThemeColors()
    }
  })
  applySkin(getStoredSkin())
  syncThemeColors()
  applyContrast(getStoredContrast())
  applyTransparency(storedTransparency())
}

boot()

// Plain-browser harness (`vite` at /update-dialog.html, no preload) pins
// the demo copy to zh so review matches the shipped Chinese dialog.
const demo = import.meta.env.DEV && window.__CRW_UPDATE_DIALOG__ === undefined
ReactDOM.createRoot(document.getElementById('root')!).render(
  demo ? (
    <LocaleContext.Provider value="zh">
      <DesktopUpdateDialogWindow />
    </LocaleContext.Provider>
  ) : (
    <DesktopUpdateDialogWindow />
  ),
)
