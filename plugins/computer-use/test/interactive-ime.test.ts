// Opt-in IME / Unicode text input checks against a real desktop window. Run on
// an interactive Windows desktop with CUA_INTERACTIVE_TESTS=1; normal test runs
// stay headless. No real IME is required: the test tolerates whatever keyboard
// layout and IME state the machine has and only checks that the additive
// typeText context fields are internally consistent and that Unicode text
// (surrogate pairs across the 64-unit chunk boundary, combining marks, CJK)
// arrives in the fixture textbox intact.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CuaHelperClient } from '../src/helper-client.js'

const helperPath = fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
const fixtureScript = fileURLToPath(new URL('./fixtures/fixture-window.ps1', import.meta.url))
const enabled =
  process.platform === 'win32' && process.env.CUA_INTERACTIVE_TESTS === '1' && existsSync(helperPath)

interface ListedWindow {
  windowId: string
  title: string
  minimized: boolean
}

interface ObservedElement {
  elementId: string
  role: string
  name?: string
  value?: string
  password?: boolean
}

interface ObserveResult {
  snapshotId: string
  nodeCount: number
  truncated: boolean
  elements: ObservedElement[]
}

interface TypeTextResult {
  typed: number
  inputMode: string
  keyboardLayout: string | null
  imeOpen: boolean | null
  imeLikely: boolean
  hint?: string
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function launchFixture(title: string): ChildProcess {
  return spawn(
    'powershell.exe',
    ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', fixtureScript, title],
    { stdio: 'ignore' },
  )
}

async function waitForFixtureWindow(client: CuaHelperClient, title: string): Promise<string> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const listed = await client.call<{ windows: ListedWindow[] }>('listWindows', {}, { retryOnExit: true })
    const match = listed.windows.find((window) => window.title === title && !window.minimized)
    if (match) return match.windowId
    await sleep(250)
  }
  throw new Error(`fixture window '${title}' did not appear`)
}

function expectContextFields(result: TypeTextResult): void {
  expect(result.inputMode).toBe('unicode')
  // keyboardLayout is best effort: either null or a 32-bit hex HKL string.
  expect(result.keyboardLayout === null || /^0x[0-9a-f]{8}$/.test(result.keyboardLayout)).toBe(true)
  expect(result.imeOpen === null || typeof result.imeOpen === 'boolean').toBe(true)
  expect(typeof result.imeLikely).toBe('boolean')
  if (result.imeLikely) {
    expect(typeof result.hint).toBe('string')
    expect(result.hint).toContain('cua_set_value')
    expect(result.hint).toContain('clipboard paste is not available')
  } else {
    expect(result.hint).toBeUndefined()
  }
  if (result.imeOpen === true) expect(result.imeLikely).toBe(true)
}

describe.skipIf(!enabled)('interactive IME and Unicode text input', () => {
  it('advertises unicode text input in hello capabilities', async () => {
    const client = new CuaHelperClient({ executablePath: helperPath, cancelGraceMs: 500, shutdownGraceMs: 2_000 })
    try {
      const info = await client.start()
      const capabilities = info.capabilities as unknown as Record<string, unknown>
      expect(Array.isArray(capabilities.inputModes)).toBe(true)
      expect(capabilities.inputModes).toContain('unicode')
      expect(capabilities.input).toBe('sendInput')
    } finally {
      await client.dispose().catch(() => undefined)
    }
  }, 15_000)

  it('types emoji, combining marks and CJK across the chunk boundary and reports context', async () => {
    const title = `CRW CUA Fixture IME ${process.pid}-${Date.now()}`
    const fixture = launchFixture(title)
    const client = new CuaHelperClient({ executablePath: helperPath, cancelGraceMs: 500, shutdownGraceMs: 2_000 })
    try {
      await client.start()
      const windowId = await waitForFixtureWindow(client, title)
      const observe = () =>
        client.call<ObserveResult>('observe', { windowId, maxNodes: 200 }, { retryOnExit: true })
      const nameValue = (result: ObserveResult) =>
        result.elements.find((element) => element.role === 'Edit' && !element.password)?.value
      const observeUntil = async (predicate: (result: ObserveResult) => boolean): Promise<ObserveResult> => {
        let last = await observe()
        for (let attempt = 0; attempt < 30 && !predicate(last); attempt++) {
          await sleep(100)
          last = await observe()
        }
        return last
      }

      const initial = await observe()
      const editElement = initial.elements.find((element) => element.role === 'Edit' && !element.password)
      expect(editElement?.elementId).toBeTruthy()
      await expect(
        client.call('click', {
          windowId,
          target: { snapshotId: initial.snapshotId, elementId: editElement?.elementId },
        }),
      ).resolves.toMatchObject({ clicked: true })
      await expect(client.call('pressKey', { windowId, chord: 'end' })).resolves.toMatchObject({ pressed: 'end' })
      await expect(client.call('pressKey', { windowId, chord: 'shift+home' })).resolves.toMatchObject({
        pressed: 'shift+home',
      })

      // 63 ASCII units followed by an emoji pair: a naive 64-unit chunk would
      // split the surrogate pair. Then combining marks, CJK and another pair.
      const text = `${'a'.repeat(63)}😀e\u0301中文🚀`
      const result = await client.call<TypeTextResult>('typeText', { windowId, text })
      expect(result.typed).toBe(text.length)
      expectContextFields(result)

      const typed = await observeUntil((observed) => nameValue(observed) === text)
      expect(nameValue(typed)).toBe(text)

      // A second, shorter call keeps the additive fields consistent.
      await expect(client.call('pressKey', { windowId, chord: 'end' })).resolves.toMatchObject({ pressed: 'end' })
      await expect(client.call('pressKey', { windowId, chord: 'shift+home' })).resolves.toMatchObject({
        pressed: 'shift+home',
      })
      const ascii = 'plain ascii 123'
      const second = await client.call<TypeTextResult>('typeText', { windowId, text: ascii })
      expect(second.typed).toBe(ascii.length)
      expectContextFields(second)
      const replaced = await observeUntil((observed) => nameValue(observed) === ascii)
      expect(nameValue(replaced)).toBe(ascii)
    } finally {
      await client.dispose().catch(() => undefined)
      try { fixture.kill() } catch { /* ignore */ }
    }
  }, 30_000)
})
