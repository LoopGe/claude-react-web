// Opt-in checks for the live screen overlay against a real interactive Windows
// desktop. Run with CUA_INTERACTIVE_TESTS=1 on an unlocked desktop; normal
// test runs stay headless and skip this file.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
const enabled =
  process.platform === 'win32' && process.env.CUA_INTERACTIVE_TESTS === '1' && existsSync(helperPath)

interface WindowsList {
  windows: Array<{ windowId: string; title: string; className?: string }>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!enabled)('interactive screen overlay', () => {
  it('shows, expires and clears overlay elements without listing them as windows', async () => {
    const client = new CuaHelperClient({
      executablePath: helperPath,
      cancelGraceMs: 500,
      shutdownGraceMs: 2_000,
    })
    try {
      const info = await client.start()
      const overlay = info.capabilities.overlay
      expect(overlay?.supported).toBe(true)
      expect(overlay?.kinds).toEqual(['rect', 'ellipse', 'arrow', 'line', 'text'])
      expect(overlay?.maxElements).toBe(64)
      expect(overlay?.captureExcluded).toBe(true)

      const before = await client.call<WindowsList>('listWindows', {})
      const shown = await client.call<{ ids: string[]; expiresAt: number }>('overlayShow', {
        elements: [
          { kind: 'rect', id: 'probe-rect', x: 120, y: 120, width: 200, height: 120, color: '#ff00ff', strokeWidth: 4 },
          { kind: 'ellipse', x: 360, y: 120, width: 120, height: 120, color: '#00ffff', strokeWidth: 3, fill: true },
          { kind: 'arrow', x1: 520, y1: 180, x2: 640, y2: 180, color: '#ffff00', strokeWidth: 3 },
          { kind: 'line', x1: 120, y1: 280, x2: 260, y2: 280 },
          { kind: 'text', x: 120, y: 320, text: 'overlay probe', fontSize: 18 },
        ],
        ttlMs: 30_000,
      })
      expect(shown.ids).toEqual(['probe-rect', 'o1', 'o2', 'o3', 'o4'])
      expect(shown.expiresAt).toBeGreaterThan(Date.now())

      // Overlay windows are tool windows without titles: they must never show
      // up in the window list or replace the user's foreground window.
      const during = await client.call<WindowsList>('listWindows', {})
      expect(during.windows.some((window) => window.className === 'CrwCuaOverlayWindow')).toBe(false)
      expect(during.windows.some((window) => window.title === 'overlay probe')).toBe(false)
      expect(during.windows.length).toBe(before.windows.length)

      const cleared = await client.call<{ cleared: number }>('overlayClear', {})
      expect(cleared.cleared).toBe(5)
      const clearedAgain = await client.call<{ cleared: number }>('overlayClear', {})
      expect(clearedAgain.cleared).toBe(0)

      // A short TTL expires on its own.
      await client.call('overlayShow', {
        elements: [{ kind: 'rect', id: 'ttl-rect', x: 100, y: 100, width: 50, height: 50 }],
        ttlMs: 200,
      })
      await sleep(600)
      const expired = await client.call<{ cleared: number }>('overlayClear', { ids: ['ttl-rect'] })
      expect(expired.cleared).toBe(0)

      // Validation happens before any window is touched.
      await expect(client.call('overlayShow', { elements: [{ kind: 'circle', x: 0, y: 0, width: 1, height: 1 }] }))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('overlayShow', { elements: [] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('overlayShow', {
        elements: [{ kind: 'rect', x: 0, y: 0, width: 10, height: 10, color: 'magenta' }],
      })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      await expect(client.call('overlayShow', {
        elements: [{ kind: 'rect', x: 0, y: 0, width: 10, height: 10 }],
        ttlMs: 50,
      })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    } finally {
      await client.dispose().catch(() => undefined)
    }
  }, 30_000)
})
