import { describe, expect, it, beforeEach, afterEach, vi, type MockInstance } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ConnectorAccountClientEntry } from '../../shared/app-plugins/connector-account.js'
import type { WsServerFrame } from '../ws-types'

const hubMock = vi.hoisted(() => ({ listener: null as ((frame: WsServerFrame) => void) | null }))
const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  show: vi.fn(),
  dismiss: vi.fn(),
}))
const apiMock = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))

vi.mock('../hooks/useWsHub', () => ({
  useWsHub: () => ({
    addListener: (fn: (frame: WsServerFrame) => void) => {
      hubMock.listener = fn
      return () => { if (hubMock.listener === fn) hubMock.listener = null }
    },
  }),
}))
vi.mock('../hooks/useToast', () => ({ useToast: () => toastMock }))
vi.mock('../hooks/useApi', () => ({ api: apiMock }))

import { ConnectorAccountsProvider, useConnectorAccounts } from './connector-accounts'

function entry(overrides: Partial<ConnectorAccountClientEntry> = {}): ConnectorAccountClientEntry {
  return {
    key: 'mcp:linear',
    pluginId: 'com.acme.linear',
    phase: 'disconnected',
    buttons: [],
    updatedAt: 1,
    ...overrides,
  }
}

function Probe() {
  const accounts = useConnectorAccounts()
  const account = accounts.getByPlugin('com.acme.linear')
  return (
    <div>
      <button type="button" onClick={() => void accounts.startOperation('mcp:linear', 'connect')}>start</button>
      <button type="button" onClick={() => void accounts.cancelOperation('mcp:linear', account?.operation?.id ?? 'none')}>cancel</button>
      <span data-testid="phase">{account?.phase ?? 'none'}</span>
      <span data-testid="op">{account?.operation?.status ?? ''}</span>
    </div>
  )
}

function emit(frame: WsServerFrame): void {
  act(() => { hubMock.listener?.(frame) })
}

describe('ConnectorAccountsProvider', () => {
  let openSpy: MockInstance<typeof window.open>

  beforeEach(() => {
    vi.clearAllMocks()
    hubMock.listener = null
    apiMock.get.mockResolvedValue({ accounts: [] })
    apiMock.post.mockResolvedValue({ operationId: 'op-1' })
    openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
  })

  afterEach(() => {
    openSpy.mockRestore()
    cleanup()
  })

  it('hydrates from a WS snapshot and tracks the account by plugin', () => {
    render(<ConnectorAccountsProvider><Probe /></ConnectorAccountsProvider>)
    emit({ kind: 'connector-accounts-snapshot', accounts: [entry({ phase: 'connected' })] })
    expect(screen.getByTestId('phase').textContent).toBe('connected')
  })

  it('opens the authorization page once for the operation this browser started and toasts its result', async () => {
    render(<ConnectorAccountsProvider><Probe /></ConnectorAccountsProvider>)
    emit({ kind: 'connector-accounts-snapshot', accounts: [entry()] })

    fireEvent.click(screen.getByRole('button', { name: 'start' }))
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith(
      '/connector-accounts/mcp%3Alinear/operations',
      { operation: 'connect' },
    ))

    const running = entry({
      phase: 'connecting',
      operation: {
        id: 'op-1', operation: 'connect', phase: 'authorizing', startedAt: 1, status: 'running',
        authorizationUrl: 'https://auth.example/authorize',
      },
    })
    emit({ kind: 'connector-account-changed', account: running })
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('https://auth.example/authorize', '_blank', 'noopener,noreferrer')
    // A repeated frame for the same operation never re-opens the page.
    emit({ kind: 'connector-account-changed', account: running })
    expect(openSpy).toHaveBeenCalledTimes(1)

    emit({
      kind: 'connector-account-changed',
      account: entry({
        phase: 'connected',
        operation: {
          id: 'op-1', operation: 'connect', phase: 'authorizing', startedAt: 1, status: 'done',
          notice: { en: 'Linear connected' },
        },
      }),
    })
    expect(toastMock.success).toHaveBeenCalledWith('Linear connected')
    expect(screen.getByTestId('phase').textContent).toBe('connected')
  })

  it('never opens a non-HTTPS, credentialed, or non-loopback HTTP authorization URL', async () => {
    render(<ConnectorAccountsProvider><Probe /></ConnectorAccountsProvider>)
    emit({ kind: 'connector-accounts-snapshot', accounts: [entry()] })
    fireEvent.click(screen.getByRole('button', { name: 'start' }))
    await waitFor(() => expect(apiMock.post).toHaveBeenCalled())

    for (const authorizationUrl of [
      'http://insecure.test/authorize',
      'https://user:secret@auth.example/authorize',
    ]) {
      emit({
        kind: 'connector-account-changed',
        account: entry({
          phase: 'connecting',
          operation: { id: 'op-1', operation: 'connect', phase: 'authorizing', startedAt: 1, status: 'running', authorizationUrl },
        }),
      })
    }
    expect(openSpy).not.toHaveBeenCalled()
  })

  it('does not follow operations started by another browser, but toasts failures of its own', async () => {
    render(<ConnectorAccountsProvider><Probe /></ConnectorAccountsProvider>)
    emit({ kind: 'connector-accounts-snapshot', accounts: [entry()] })

    // Someone else's operation: track nothing, open nothing.
    emit({
      kind: 'connector-account-changed',
      account: entry({
        phase: 'connecting',
        operation: {
          id: 'other-op', operation: 'connect', phase: 'authorizing', startedAt: 1, status: 'running',
          authorizationUrl: 'https://auth.example/authorize',
        },
      }),
    })
    expect(openSpy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'start' }))
    await waitFor(() => expect(apiMock.post).toHaveBeenCalled())
    emit({
      kind: 'connector-account-changed',
      account: entry({
        phase: 'disconnected',
        operation: {
          id: 'op-1', operation: 'connect', phase: 'authorizing', startedAt: 1, status: 'failed',
          failure: { message: { en: 'Denied' }, diagnostics: ['lark-cli auth login', 'exit 3'] },
        },
      }),
    })
    expect(toastMock.error).toHaveBeenCalledWith('Denied', { detail: 'lark-cli auth login\nexit 3' })
  })

  it('cancels an operation through the REST route', async () => {
    apiMock.post.mockResolvedValue({})
    render(<ConnectorAccountsProvider><Probe /></ConnectorAccountsProvider>)
    emit({
      kind: 'connector-accounts-snapshot',
      accounts: [entry({
        phase: 'connecting',
        operation: { id: 'op-9', operation: 'connect', phase: 'authorizing', startedAt: 1, status: 'running' },
      })],
    })
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
    await waitFor(() => expect(apiMock.post).toHaveBeenCalledWith(
      '/connector-accounts/mcp%3Alinear/operations/op-9/cancel',
      {},
    ))
  })
})
