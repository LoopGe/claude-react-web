// Desktop-host wizard navigation.
//
// Regression: goNext/goBack computed the neighbouring step as id±1, but the
// desktop STEPS array omits ids 5 and 6 (no Updates step — the desktop app
// updates its own Electron bundle, not via npm — and no Autostart step — the
// Electron host has no TCP daemon to auto-start). Advancing past
// 'Notifications' therefore landed on an unrowed id, stepMeta() returned
// undefined, and the render crashed with "TypeError: Cannot read properties
// of undefined (reading 'subtitle')" — the error screen of the packaged
// desktop app, first seen right after the CLI check started passing (the
// crash lives one step past it).
//
// STEPS is a module-level const built from isDesktopHost(), so this file
// installs the desktop bridge BEFORE re-importing the module (resetModules),
// exercising the real host gate rather than mocking the step list.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import { api } from '../hooks/useApi'

vi.mock('../hooks/useApi', () => ({ api: { get: vi.fn(), post: vi.fn() } }))
// Same stubs as SetupPage.test.tsx — mount-time browser hooks irrelevant here.
vi.mock('../hooks/useNotifications', () => ({
  useNotifications: () => ({
    enabled: false,
    permission: 'default',
    toggle: vi.fn(async () => {}),
    notify: vi.fn(() => false),
    notifyWithActions: vi.fn(() => false),
    closeByTag: vi.fn(async () => {}),
  }),
}))
vi.mock('../hooks/useUpdateInfo', () => ({
  useUpdateInfo: () => ({
    info: null,
    loading: false,
    refreshing: false,
    error: null,
    refresh: vi.fn(),
  }),
}))
vi.mock('../hooks/useOverlayScrollbar', () => ({ useOverlayScrollbar: () => () => {} }))

/** Default GET map for the desktop wizard. Extracted so a test can special-case
 *  one path (e.g. the pre-screen's enumeration) and delegate the rest here,
 *  instead of re-implementing the whole map. */
function defaultGet(url: string): Promise<unknown> {
  // 前置屏（SetupWebImport）的枚举探测：源目录里两份可移植文件一份都不在
  // ⇒ 前置屏自己让位（onContinue），向导直接从 Auth Token 步开始。
  if (url === '/config/web-import')
    return Promise.resolve({ sourceDir: '/tmp/.claude-react-web', exists: false, credentials: null, mcp: [] })
  if (url === '/profiles') return Promise.resolve({ profiles: [], activeProfileId: 'default' })
  if (url === '/mcp-config/claude-import') return Promise.resolve({ servers: [] })
  if (url === '/daemon/status')
    return Promise.resolve({
      supported: false,
      mechanism: null,
      configEnabled: false,
      osRegistered: false,
      drift: false,
      daemonAlive: false,
      child: null,
    })
  return Promise.resolve({})
}

beforeEach(() => {
  ;(window as unknown as { __CRW_DESKTOP__?: unknown }).__CRW_DESKTOP__ = { platform: 'win32' }
  vi.mocked(api.get).mockImplementation(defaultGet)
})

afterEach(() => {
  delete (window as unknown as { __CRW_DESKTOP__?: unknown }).__CRW_DESKTOP__
  vi.clearAllMocks()
})

/** Re-import a module with the desktop bridge on/off on window, so its
 *  module-level host-shape evaluation (the STEPS array) matches the request. */
async function importInHostShape<T>(desktop: boolean, loader: () => Promise<T>): Promise<T> {
  vi.resetModules()
  const w = window as unknown as { __CRW_DESKTOP__?: unknown }
  if (desktop) w.__CRW_DESKTOP__ = { platform: 'win32' }
  else delete w.__CRW_DESKTOP__
  return loader()
}

async function importDesktopSetupPage() {
  const mod = await importInHostShape(true, () => import('./SetupPage'))
  return mod.SetupPage
}

/** 桌面宿主的向导之前有一屏"从网页版导入"（SetupWebImport），但本文件默认的
 *  mock 是"源目录里一份可移植文件都没有"——那种情形下前置屏自己让位
 *  （onContinue），所以这里没有那一击，向导直接从 Auth Token 步开始。
 *  The token, then Next up to the Finish step. */
async function walkToFinish() {
  const token = await screen.findByPlaceholderText('sk-ant-...')
  fireEvent.change(token, { target: { value: 'sk-test' } })
  // Desktop: 1→2→3→4→7 —— 4 次 Next（省略了 id 5 Updates 与 id 6 Autostart）。
  for (let i = 0; i < 4; i++) fireEvent.click(screen.getByText('Next'))
}

describe('SetupPage — desktop wizard (no Updates / Autostart steps)', () => {
  // 头号路径：凭证经前置屏导入，再由用户按 Finish 收尾 ⇒ SetupPage 走既有收尾
  // 路径交接（onConfigured({ openNewSession: true })），用户不必重走一遍向导。
  // 导入本身不跳转（勾选只是选择、落盘要按 Import selected），所以这里
  // 必须先导入、再按 Finish 收尾——导入把服务端写成 configured 后，离开按钮
  // 的标签就从 Skip 换成 Finish 了。
  // 这条链此前没有自动化覆盖：desktop 用例里前置屏只到"出现 / 不出现"这一层
  // （默认那个空源目录现在根本不会渲染它），SetupWebImport 的用例只到组件
  // 自己那一层（onConfigured 是个 spy）。
  it('hands over to onConfigured({ openNewSession: true }) after importing credentials and pressing the leave button', async () => {
    vi.mocked(api.get).mockImplementation((url: string) =>
      url === '/config/web-import'
        ? Promise.resolve({
          sourceDir: '/tmp/.claude-react-web',
          exists: true,
          credentials: {
            available: true, hasToken: true, profileName: 'Work',
            authTokenMasked: '****1234', baseUrl: 'https://api.example.com',
            protocol: 'anthropic' as const, modelCount: 1,
          },
          mcp: [],
        })
        : defaultGet(url))
    vi.mocked(api.post).mockResolvedValue({
      credentials: { imported: true, configured: true },
      mcp: { imported: [], skipped: [], failed: [] },
    })

    const SetupPage = await importDesktopSetupPage()
    const onConfigured = vi.fn(async () => {})
    render(<SetupPage onConfigured={onConfigured} />)

    // 前置屏列出凭证那一行 → 勾上（Select all importable）+ Import selected
    // 才把它 POST 出去（勾选本身不写盘）。
    expect(await screen.findByText('Work')).toBeTruthy()
    fireEvent.click(screen.getByText('Select all importable'))
    fireEvent.click(screen.getByText('Import selected (1)'))
    // 导入了 ≠ 交接了：导入只导入，屏幕留着。
    await waitFor(() => expect(screen.getByText('Imported')).toBeTruthy())
    expect(onConfigured).not.toHaveBeenCalled()

    // 离开按钮才是唯一的交接口（此时服务端已 configured → 标签是 Finish）。
    fireEvent.click(screen.getByText('Finish'))
    await waitFor(() => expect(onConfigured).toHaveBeenCalledWith({ openNewSession: true }))
    expect(onConfigured).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.post)).toHaveBeenCalledWith(
      '/config/web-import',
      { credentials: true, mcp: [] },
    )
  })

  // 前置屏只在源目录里**有**可导入的东西时出现（默认 mock 那种空源目录会让它
  // 自己让位），所以这条用例单独给它一份 exists: true + 一行凭证。
  it('renders the web-import pre-screen first, and Skip reveals step 1 of 5', async () => {
    vi.mocked(api.get).mockImplementation((url: string) =>
      url === '/config/web-import'
        ? Promise.resolve({
          sourceDir: '/tmp/.claude-react-web',
          exists: true,
          credentials: {
            available: true, hasToken: true, profileName: 'Work',
            authTokenMasked: '****1234', baseUrl: 'https://api.example.com',
            protocol: 'anthropic' as const, modelCount: 1,
          },
          mcp: [],
        })
        : defaultGet(url))
    const SetupPage = await importDesktopSetupPage()
    render(<SetupPage onConfigured={vi.fn(async () => {})} />)

    // 前置屏：没有进度点、没有步数计数器。
    expect(await screen.findByText('Credentials and models (1)')).toBeTruthy()
    expect(screen.queryByText(/^Step \d+ of \d+$/)).toBeNull()
    // 进度点只有 aria-label、没有可匹配的文本，上面那条正则抓不到它 —— 必须
    // 单独按 DOM 选择器钉一次，否则"前置屏不出现进度点"这半条要求是漏测的。
    expect(document.querySelector('.setup-progress')).toBeNull()

    fireEvent.click(screen.getByText('Skip'))
    expect(await screen.findByText('Step 1 of 5')).toBeTruthy()
    expect(screen.getByText('Next')).toBeTruthy()
    // 同一个选择器在向导里必须抓得到（否则上面那句 toBeNull 只证明选择器写错了，
    // 证明不了进度点不存在）。
    expect(document.querySelector('.setup-progress')).not.toBeNull()
  })

  it('advances Notifications → Finish without crashing on the missing id 5/6', async () => {
    const SetupPage = await importDesktopSetupPage()
    render(<SetupPage onConfigured={vi.fn(async () => {})} />)

    await walkToFinish()

    expect(await screen.findByText('Create New Session')).toBeTruthy()
    // Ordinal comes from the array index: Finish is the 5th of 5 desktop
    // steps — the old id+1 header would have printed "Step 7 of 5".
    expect(screen.getByText('Step 5 of 5')).toBeTruthy()
  })

  it('goes Back from Finish to Notifications (the previous array entry), not to a missing step', async () => {
    const SetupPage = await importDesktopSetupPage()
    render(<SetupPage onConfigured={vi.fn(async () => {})} />)

    await walkToFinish()
    fireEvent.click(screen.getByText('Back'))

    expect(await screen.findByText('Desktop Notifications')).toBeTruthy()
    expect(screen.getByText('Step 4 of 5')).toBeTruthy()
    // The web-only registry step must never surface on desktop.
    expect(screen.queryByPlaceholderText('https://registry.npmjs.org')).toBeNull()
  })

  it('desktop finish POST omits updateCheckRegistry (the field belongs to the web host)', async () => {
    vi.mocked(api.post).mockResolvedValue({ ok: true, configured: true })
    const SetupPage = await importDesktopSetupPage()
    render(<SetupPage onConfigured={vi.fn(async () => {})} />)

    await walkToFinish()
    fireEvent.click(await screen.findByText('Create New Session'))
    await waitFor(() => expect(vi.mocked(api.post)).toHaveBeenCalled())
    const setupCall = vi.mocked(api.post).mock.calls.find(([url]) => url === '/config/setup')
    expect(setupCall?.[1]).not.toHaveProperty('updateCheckRegistry')
  })

  it('STEPS ids ascend along the array on BOTH hosts — the invariant the remaining id comparisons rely on', async () => {
    // Navigation now walks the array, but visited-dot state (s < step), the
    // Enter gate (step >= LAST_STEP) and the footer gating (step < LAST_STEP)
    // still compare ids against id constants. Those are
    // correct only while ids ascend monotonically along STEPS — this pins
    // the invariant so a future step edit that violates it turns the suite
    // red instead of silently corrupting the ordinals on one host.
    for (const desktop of [false, true]) {
      const { STEPS } = await importInHostShape(desktop, () => import('./setup-steps'))
      for (let i = 1; i < STEPS.length; i++) {
        expect(STEPS[i].id, `${desktop ? 'desktop' : 'web'}: step #${i}`).toBeGreaterThan(STEPS[i - 1].id)
      }
      expect(STEPS.map((s) => s.id), desktop ? 'desktop omits Updates + Autostart' : 'web keeps all steps')
        .toEqual(desktop ? [1, 2, 3, 4, 7] : [1, 2, 3, 4, 5, 6, 7])
    }
  })
})
