// @vitest-environment happy-dom
// The file preview's "Open with" menu: capability gate, the shared
// file/directory scope table (terminals must not appear for a file), and the
// launch POST.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, screen, waitFor } from '@testing-library/react'

const { getMock, postMock, toastErrorMock, toastSuccessMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  toastErrorMock: vi.fn(),
  toastSuccessMock: vi.fn(),
}))

vi.mock('../../hooks/useApi', () => ({ api: { get: getMock, post: postMock } }))
vi.mock('../../hooks/useToast', () => ({
  useToast: () => ({ error: toastErrorMock, success: toastSuccessMock }),
}))

import { OpenWithMenu } from './OpenWithMenu'
import { __resetOpenPathCapabilityForTest } from '../../hooks/useOpenPathCapability'
import { __resetOpenPathAppsForTest } from '../../hooks/useOpenPathApps'

const FILE = '/repo/dist/claude-react-web Setup 0.8.0.exe'

function stubProbes(local: boolean, apps: string[]): void {
  getMock.mockImplementation((path: string) => {
    if (path === '/open-path/capability') return Promise.resolve({ local })
    if (path === '/open-path/apps') return Promise.resolve({ apps })
    return Promise.reject(new Error(`unexpected probe ${path}`))
  })
}

beforeEach(() => {
  getMock.mockReset()
  postMock.mockReset()
  toastErrorMock.mockReset()
  toastSuccessMock.mockReset()
  __resetOpenPathCapabilityForTest()
  __resetOpenPathAppsForTest()
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    configurable: true,
  })
})

async function openMenu(): Promise<void> {
  const trigger = await screen.findByRole('button', { name: 'Open with' })
  // The trigger renders before the capability probe settles; wait for the
  // probe so the click lands on the local menu (or the copy-only one).
  await waitFor(() => expect(getMock).toHaveBeenCalledWith('/open-path/capability'))
  fireEvent.click(trigger)
  await screen.findByRole('menu')
}

describe('OpenWithMenu', () => {
  it('keeps only Copy path for a remote browser (launches happen on the server machine)', async () => {
    stubProbes(false, [])
    render(<OpenWithMenu path={FILE} />)
    await openMenu()

    expect(screen.getByText('Copy path')).toBeTruthy()
    expect(screen.queryByText('Open with default app')).toBeNull()
    expect(screen.queryByText('Show in file manager')).toBeNull()
    // The local-only /apps probe must not even be attempted remotely.
    expect(getMock).not.toHaveBeenCalledWith('/open-path/apps')
  })

  it('offers default-app, reveal, and installed editors for a file — never terminals', async () => {
    stubProbes(true, ['vscode', 'iterm2', 'windowsterminal'])
    render(<OpenWithMenu path={FILE} />)
    await openMenu()

    expect(screen.getByText('Open with default app')).toBeTruthy()
    expect(screen.getByText('Show in file manager')).toBeTruthy()
    expect(await screen.findByText('Open in VS Code')).toBeTruthy()
    // Directory-only targets are filtered by the shared scope table.
    expect(screen.queryByText(/iTerm2/)).toBeNull()
    expect(screen.queryByText(/Windows Terminal/)).toBeNull()
  })

  it('posts the default-app target for the file', async () => {
    stubProbes(true, [])
    postMock.mockResolvedValue({ ok: true })
    render(<OpenWithMenu path={FILE} />)
    await openMenu()

    fireEvent.click(screen.getByText('Open with default app'))
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/open-path', { path: FILE, target: 'default' }),
    )
  })

  it('posts the reveal target from the same menu', async () => {
    stubProbes(true, [])
    postMock.mockResolvedValue({ ok: true })
    render(<OpenWithMenu path={FILE} />)
    await openMenu()

    fireEvent.click(screen.getByText('Show in file manager'))
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/open-path', { path: FILE, target: 'finder' }),
    )
  })

  it('copies the absolute path from the menu', async () => {
    stubProbes(true, [])
    render(<OpenWithMenu path={FILE} />)
    await openMenu()

    fireEvent.click(screen.getByText('Copy path'))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(FILE))
    expect(toastSuccessMock).toHaveBeenCalledWith('Path copied')
    // A copy is client-side: it must not reach the launch route.
    expect(postMock).not.toHaveBeenCalled()
  })

  it('surfaces a launch failure as a toast', async () => {
    stubProbes(true, [])
    postMock.mockRejectedValue(new Error('ENOENT'))
    render(<OpenWithMenu path={FILE} />)
    await openMenu()

    fireEvent.click(screen.getByText('Open with default app'))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Failed to open: ENOENT'))
  })
})