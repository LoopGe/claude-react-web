import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { AppearancePanel } from './AppearancePanel'
import { expectPortaledToBody } from './portal-test-utils'
import type { BackgroundSetting } from '../theme'
import type { Skin } from '../utils/theme'

const noBg: BackgroundSetting = { pref: { kind: 'none' }, opacity: 0.85 }

/** Non-default values (none equals the shipped default) so a control
 *  rendering a hardcoded default can't pass. */
const DISPLAY_PREFS = {
  rowGap: 'airy',
  textSpacing: 'comfortable',
  fontSize: 'large',
  animationSpeed: 'fast',
} as const

function renderPanel(skin: Skin) {
  return render(
    <AppearancePanel
      skin={skin}
      mode="dark"
      accentColor="#7b8cde"
      onSkin={() => {}}
      onMode={() => {}}
      onAccent={() => {}}
      background={noBg}
      onBackgroundChange={() => {}}
      displayPrefs={DISPLAY_PREFS}
      onDisplayPrefChange={() => {}}
    />,
  )
}

async function openPanel() {
  fireEvent.click(screen.getByRole('button', { name: 'Theme' }))
  await screen.findByRole('dialog', { name: 'Theme' })
}

describe('AppearancePanel background section', () => {
  afterEach(() => cleanup())

  it('shows the Background section for both skins', async () => {
    for (const skin of ['default', 'material'] as const) {
      const { unmount } = renderPanel(skin)
      await openPanel()
      expect(screen.getByText('Background')).toBeTruthy()
      unmount()
    }
  })
  it('offers only the two skins in the Skin row', async () => {
    renderPanel('material')
    await openPanel()
    expect(screen.getByRole('button', { name: /^Default/ }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: /^Material/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('portals to <body> and stamps the marker so the wallpaper remap reaches the panel', async () => {
    // The panel's own fill is the fixed --glass-surface-bg frost, but the skin
    // cards, accent rows and inputs inside read --bg-elev*, so without the
    // marker they stay opaque while the rest of the chrome dims.
    const { container } = renderPanel('default')
    await openPanel()
    expectPortaledToBody(container, '.appearance-panel')
  })
})

describe('AppearancePanel trigger toggle', () => {
  it('closes on a second click of the Theme button — full mousedown → mouseup → click', async () => {
    // The Theme button is a toggle, so it must be exempt from the outside-press
    // dismissal: a real click always sends mousedown first, and closing on that
    // would unmount the panel before the click lands — the click would then
    // read the stale open=false and re-anchor, so the panel flickered shut and
    // open and the button could never close it. (`fireEvent.click` alone cannot
    // catch this: it dispatches no mousedown.)
    renderPanel('default')
    const trigger = () => screen.getByRole('button', { name: 'Theme' })
    const fullClick = () => {
      fireEvent.mouseDown(trigger())
      fireEvent.mouseUp(trigger())
      fireEvent.click(trigger())
    }

    await openPanel()
    fullClick()
    expect(screen.queryByRole('dialog', { name: 'Theme' })).toBeNull()
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
  })

  it('still closes on a press elsewhere', async () => {
    renderPanel('default')
    await openPanel()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('dialog', { name: 'Theme' })).toBeNull()
  })
})

describe('AppearancePanel display presets', () => {
  /** aria-checked of one option inside a named radiogroup. */
  const activeIn = (group: string, option: string) =>
    within(screen.getByRole('radiogroup', { name: group }))
      .getByRole('radio', { name: option })
      .getAttribute('aria-checked')

  it('renders the four preset groups reflecting displayPrefs', async () => {
    renderPanel('default')
    await openPanel()

    expect(activeIn('Transcript spacing', 'Airy')).toBe('true')
    expect(activeIn('Message text density', 'Comfortable')).toBe('true')
    expect(activeIn('Font size', 'Large')).toBe('true')
    expect(activeIn('Animation speed', 'Fast')).toBe('true')
  })

  it('renders only the control titles, not the explanatory hints', async () => {
    renderPanel('default')
    await openPanel()

    expect(screen.getByText('Transcript spacing')).toBeTruthy()
    expect(screen.queryByText(/Vertical rhythm between message rows/)).toBeNull()
  })

  it('emits the field-specific patch for each preset group', async () => {
    const onDisplayPrefChange = vi.fn()
    render(
      <AppearancePanel
        skin="default"
        mode="dark"
        accentColor="#7b8cde"
        onSkin={() => {}}
        onMode={() => {}}
        onAccent={() => {}}
        background={noBg}
        onBackgroundChange={() => {}}
        displayPrefs={DISPLAY_PREFS}
        onDisplayPrefChange={onDisplayPrefChange}
      />,
    )
    await openPanel()

    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Transcript spacing' })).getByRole('radio', {
        name: 'Compact',
      }),
    )
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Message text density' })).getByRole('radio', {
        name: 'Compact',
      }),
    )
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Font size' })).getByRole('radio', { name: 'X-Large' }),
    )
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Animation speed' })).getByRole('radio', {
        name: 'Slow',
      }),
    )

    expect(onDisplayPrefChange).toHaveBeenNthCalledWith(1, { rowGap: 'compact' })
    expect(onDisplayPrefChange).toHaveBeenNthCalledWith(2, { textSpacing: 'compact' })
    expect(onDisplayPrefChange).toHaveBeenNthCalledWith(3, { fontSize: 'xlarge' })
    expect(onDisplayPrefChange).toHaveBeenNthCalledWith(4, { animationSpeed: 'slow' })
  })

  it('offers Off as the fourth animation-speed option and emits it', async () => {
    const onDisplayPrefChange = vi.fn()
    render(
      <AppearancePanel
        skin="default"
        mode="dark"
        accentColor="#7b8cde"
        onSkin={() => {}}
        onMode={() => {}}
        onAccent={() => {}}
        background={noBg}
        onBackgroundChange={() => {}}
        displayPrefs={DISPLAY_PREFS}
        onDisplayPrefChange={onDisplayPrefChange}
      />,
    )
    await openPanel()

    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Animation speed' })).getByRole('radio', { name: 'Off' }),
    )

    expect(onDisplayPrefChange).toHaveBeenCalledWith({ animationSpeed: 'off' })
  })

  it('does not emit a patch when the already-active option is clicked', async () => {
    const onDisplayPrefChange = vi.fn()
    render(
      <AppearancePanel
        skin="default"
        mode="dark"
        accentColor="#7b8cde"
        onSkin={() => {}}
        onMode={() => {}}
        onAccent={() => {}}
        background={noBg}
        onBackgroundChange={() => {}}
        displayPrefs={DISPLAY_PREFS}
        onDisplayPrefChange={onDisplayPrefChange}
      />,
    )
    await openPanel()

    // 'Airy' is already active for DISPLAY_PREFS.rowGap; a re-click must not
    // trigger a no-op config write.
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Transcript spacing' })).getByRole('radio', {
        name: 'Airy',
      }),
    )

    expect(onDisplayPrefChange).not.toHaveBeenCalled()
  })
})

describe('AppearancePanel transparency modes', () => {
  it('shows Glass as the default three-mode control', async () => {
    renderPanel('default')
    await openPanel()
    const group = screen.getByRole('radiogroup', { name: 'Transparency' })
    expect(within(group).getByRole('radio', { name: 'Glass' }).getAttribute('aria-checked')).toBe('true')
    expect(within(group).getByRole('radio', { name: 'No frost' }).getAttribute('aria-checked')).toBe('false')
    expect(within(group).getByRole('radio', { name: 'Opaque' }).getAttribute('aria-checked')).toBe('false')
  })

  it('shows the modes on material — its surface is still configurable', async () => {
    renderPanel('material')
    await openPanel()
    expect(screen.getByRole('radiogroup', { name: 'Transparency' })).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'Opaque' })).toBeTruthy()
  })

  it('shows the contrast control only on the material skin', async () => {
    renderPanel('default')
    await openPanel()
    expect(screen.queryByRole('radiogroup', { name: 'Contrast' })).toBeNull()
    cleanup()
    renderPanel('material')
    await openPanel()
    expect(screen.getByRole('radiogroup', { name: 'Contrast' })).toBeTruthy()
  })

  it('emits a contrast level change on the material skin', async () => {
    const onContrast = vi.fn()
    render(
      <AppearancePanel
        skin="material"
        mode="dark"
        accentColor="#7b8cde"
        onSkin={() => {}}
        onMode={() => {}}
        onAccent={() => {}}
        background={noBg}
        onBackgroundChange={() => {}}
        contrast="standard"
        onContrast={onContrast}
        displayPrefs={DISPLAY_PREFS}
        onDisplayPrefChange={() => {}}
      />,
    )
    await openPanel()
    fireEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Contrast' })).getByRole('radio', { name: 'High' }),
    )
    expect(onContrast).toHaveBeenCalledWith('high')
  })

  it('reports opaque when the new mode is selected', async () => {
    const onTransparency = vi.fn()
    render(
      <AppearancePanel
        skin="default"
        mode="dark"
        accentColor="#7b8cde"
        onSkin={() => {}}
        onMode={() => {}}
        onAccent={() => {}}
        background={noBg}
        onBackgroundChange={() => {}}
        displayPrefs={DISPLAY_PREFS}
        onDisplayPrefChange={() => {}}
        transparency="glass"
        onTransparency={onTransparency}
      />,
    )
    await openPanel()
    fireEvent.click(screen.getByRole('radio', { name: 'Opaque' }))
    expect(onTransparency).toHaveBeenCalledWith('opaque')
  })
})
