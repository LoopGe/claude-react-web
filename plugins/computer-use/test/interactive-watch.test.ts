// Opt-in checks for the model-visible screen watch (`cua_watch`) against a
// real interactive Windows desktop. Run with CUA_INTERACTIVE_TESTS=1 on an
// unlocked desktop; normal test runs stay headless and skip this file.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { PluginApprovalRequest, PluginApprovalResult, PluginLocalizedText } from '@claude-react-web/plugin-api'
import type { CuaCall, PermissionStorage } from '../src/app-permissions.js'
import { ComputerUseService } from '../src/computer-use-service.js'

function en(value: PluginLocalizedText | undefined): string | undefined {
  return typeof value === 'string' ? value : value?.en
}

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
const enabled =
  process.platform === 'win32' && process.env.CUA_INTERACTIVE_TESTS === '1' && existsSync(helperPath)

function memoryStorage(): PermissionStorage {
  let raw: unknown
  return {
    get: async () => (raw === undefined ? { found: false as const } : { value: raw }),
    set: async (_scope, _key, value) => {
      raw = value
      return { ok: true as const }
    },
  }
}

// Minimal JPEG SOF scan so the test can prove the encoded dimensions match the
// width/height the service reports for the frame.
function jpegDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null
    let marker = bytes[offset + 1]
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1
      marker = bytes[offset + 1]
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return null
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2) return null
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isSof) {
      if (offset + 9 > bytes.length) return null
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
}

describe.skipIf(!enabled)('interactive model screen watch', () => {
  it('samples desktop, monitor, and window bursts through the real helper', async () => {
    const requests: PluginApprovalRequest[] = []
    const service = new ComputerUseService({
      helperPath,
      platform: 'win32',
      exists: existsSync,
      storage: memoryStorage(),
    })
    const call: CuaCall = {
      sessionId: 'interactive-watch',
      signal: new AbortController().signal,
      approve: async (request: PluginApprovalRequest): Promise<PluginApprovalResult> => {
        requests.push(request)
        return { outcome: 'approved', remember: false }
      },
    }
    try {
      const windows = await service.listWindows(call.signal)
      const displays = service.status('interactive-watch').display?.displays ?? []
      expect(displays.length).toBeGreaterThanOrEqual(1)

      const desktop = await service.watch(call, {
        target: 'desktop',
        fps: 4,
        durationMs: 2000,
        maxFrames: 3,
        maxSide: 480,
      })
      expect(desktop.target).toBe('desktop')
      expect(desktop.frames.length).toBeGreaterThanOrEqual(1)
      expect(desktop.frames.length).toBeLessThanOrEqual(3)
      expect(requests).toHaveLength(1)
      expect(en(requests[0].title)).toBe('Allow computer use to view the screen?')
      const desktopTimes = desktop.frames.map((frame) => frame.tMs)
      expect([...desktopTimes].sort((a, b) => a - b)).toEqual(desktopTimes)
      for (const frame of desktop.frames) {
        expect(frame.mimeType).toBe('image/jpeg')
        expect(frame.width).toBeGreaterThan(0)
        expect(frame.height).toBeGreaterThan(0)
        expect(frame.width).toBeLessThanOrEqual(480)
        expect(frame.height).toBeLessThanOrEqual(480)
        const bytes = Buffer.from(frame.data, 'base64')
        expect(bytes[0]).toBe(0xff)
        expect(bytes[1]).toBe(0xd8)
        expect(bytes[bytes.length - 2]).toBe(0xff)
        expect(bytes[bytes.length - 1]).toBe(0xd9)
        expect(jpegDimensions(bytes)).toEqual({ width: frame.width, height: frame.height })
      }

      const monitor = await service.watch(call, {
        target: 'monitor',
        monitorId: displays[0].id,
        fps: 2,
        durationMs: 1000,
        maxFrames: 2,
        maxSide: 320,
      })
      expect(monitor.target).toBe('monitor')
      expect(monitor.monitorId).toBe(displays[0].id)
      expect(monitor.frames.length).toBeGreaterThanOrEqual(1)
      expect(monitor.frames.length).toBeLessThanOrEqual(2)
      for (const frame of monitor.frames) {
        expect(frame.width).toBeLessThanOrEqual(320)
        expect(frame.height).toBeLessThanOrEqual(320)
      }
      // Same session grant as the desktop burst: no second screen prompt.
      expect(requests).toHaveLength(1)

      const targetWindow = windows.windows.find(
        (window) =>
          !window.minimized
          && typeof window.title === 'string'
          && window.title.length > 0
          && typeof window.executablePath === 'string'
          && window.executablePath.length > 0,
      )
      if (targetWindow) {
        const window = await service.watch(call, {
          target: 'window',
          windowId: targetWindow.windowId,
          fps: 2,
          durationMs: 1000,
          maxFrames: 2,
          maxSide: 320,
        })
        expect(window.target).toBe('window')
        expect(window.windowId).toBe(targetWindow.windowId)
        expect(window.frames.length).toBeGreaterThanOrEqual(1)
        for (const frame of window.frames) {
          expect(frame.width).toBeLessThanOrEqual(320)
          expect(frame.height).toBeLessThanOrEqual(320)
          expect(frame.mimeType === 'image/png' || frame.mimeType === 'image/jpeg').toBe(true)
        }
        // The window target used the application approval, not the screen one.
        expect(requests.length).toBeGreaterThanOrEqual(2)
        expect(en(requests.at(-1)?.title)).not.toBe('Allow computer use to view the screen?')
      }
    } finally {
      await service.dispose()
    }
  }, 60_000)
})
