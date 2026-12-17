// Client store for connector accounts: hydrated from REST, then kept in sync
// by the WS snapshot/changed frames. Owns the browser-local parts — which
// operation THIS browser started (so its authorization page opens once and
// its result shows a toast there only) — while the Host owns all state and
// URL validation.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api } from '../hooks/useApi'
import { useWsHub } from '../hooks/useWsHub'
import { useToast } from '../hooks/useToast'
import { useLocale, useT } from '../i18n/useT'
import { resolveLocalizedText } from '../../shared/app-plugins/localized-text.js'
import type { ConnectorAccountClientEntry } from '../../shared/app-plugins/connector-account.js'
import type { WsServerFrame } from '../ws-types'

export interface ConnectorAccountsApi {
  accounts: Record<string, ConnectorAccountClientEntry>
  getByPlugin(pluginId: string): ConnectorAccountClientEntry | undefined
  startOperation(key: string, operation: string): Promise<void>
  cancelOperation(key: string, operationId: string): Promise<void>
  openAuthorization(key: string): void
}

const EMPTY_API: ConnectorAccountsApi = {
  accounts: {},
  getByPlugin: () => undefined,
  startOperation: async () => {},
  cancelOperation: async () => {},
  openAuthorization: () => {},
}

export const ConnectorAccountsContext = createContext<ConnectorAccountsApi>(EMPTY_API)

/** Safe outside the app tree (unit tests, stories): defaults to no accounts. */
export function useConnectorAccounts(): ConnectorAccountsApi {
  return useContext(ConnectorAccountsContext)
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/** The browser opens only Host-validated HTTPS or loopback-HTTP pages and
 *  never a URL carrying credentials. */
function isAllowedAuthorizationUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
}

export function ConnectorAccountsProvider({ children }: { children: ReactNode }) {
  const hub = useWsHub()
  const toast = useToast()
  const t = useT('pluginCenter')
  const locale = useLocale()
  const [accounts, setAccounts] = useState<Record<string, ConnectorAccountClientEntry>>({})
  const accountsRef = useRef(accounts)
  const followedRef = useRef(new Map<string, { key: string; opened: boolean }>())
  const wsHydratedRef = useRef(false)

  useEffect(() => {
    accountsRef.current = accounts
  }, [accounts])

  const openUrl = useCallback((url: string) => {
    if (!isAllowedAuthorizationUrl(url)) return
    try {
      window.open(url, '_blank', 'noopener,noreferrer')
    } catch {
      // Popup blocked: the account section keeps its "Open authorization page" button.
    }
  }, [])

  /** Follow an operation this browser started: open its authorization page
   *  once, and report its result as a browser-local toast. */
  const followAccount = useCallback((account: ConnectorAccountClientEntry) => {
    const op = account.operation
    if (!op) return
    const followed = followedRef.current.get(op.id)
    if (!followed) return
    if (op.status === 'running') {
      if (op.authorizationUrl && !followed.opened) {
        followed.opened = true
        openUrl(op.authorizationUrl)
      }
      return
    }
    followedRef.current.delete(op.id)
    if (op.status === 'done') {
      const notice = op.notice ? resolveLocalizedText(op.notice, locale) : undefined
      toast.success(notice ?? t('connectorAccount.operationDone'))
    } else if (op.status === 'failed') {
      const message = op.failure?.message ? resolveLocalizedText(op.failure.message, locale) : undefined
      const detail = op.failure?.diagnostics?.length ? op.failure.diagnostics.join('\n') : undefined
      toast.error(message ?? t('connectorAccount.operationFailed'), detail ? { detail } : undefined)
    }
  }, [locale, openUrl, t, toast])

  // One REST hydration for the pre-WS window; a WS snapshot/state frame wins.
  useEffect(() => {
    let alive = true
    void api.get<{ accounts: ConnectorAccountClientEntry[] }>('/connector-accounts').then((res) => {
      if (!alive || wsHydratedRef.current) return
      const map: Record<string, ConnectorAccountClientEntry> = {}
      for (const account of res.accounts ?? []) map[account.key] = account
      setAccounts(map)
    }).catch(() => {
      // Subsystem disabled or unreachable — keep the empty map.
    })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    return hub.addListener((frame: WsServerFrame) => {
      if (frame.kind === 'connector-accounts-snapshot') {
        wsHydratedRef.current = true
        const map: Record<string, ConnectorAccountClientEntry> = {}
        for (const account of frame.accounts) map[account.key] = account
        setAccounts(map)
        for (const account of frame.accounts) followAccount(account)
        return
      }
      if (frame.kind === 'connector-account-changed') {
        wsHydratedRef.current = true
        const account = frame.account
        setAccounts((prev) => ({ ...prev, [account.key]: account }))
        followAccount(account)
      }
    })
  }, [hub, followAccount])

  const startOperation = useCallback(async (key: string, operation: string) => {
    try {
      const res = await api.post<{ operationId: string }>(
        `/connector-accounts/${encodeURIComponent(key)}/operations`,
        { operation },
      )
      followedRef.current.set(res.operationId, { key, opened: false })
      // The WS frame may have landed before the POST response returned.
      const current = accountsRef.current[key]
      if (current?.operation?.id === res.operationId) followAccount(current)
    } catch (err) {
      toast.error((err as Error).message)
    }
  }, [followAccount, toast])

  const cancelOperation = useCallback(async (key: string, operationId: string) => {
    try {
      await api.post(
        `/connector-accounts/${encodeURIComponent(key)}/operations/${encodeURIComponent(operationId)}/cancel`,
        {},
      )
    } catch (err) {
      toast.error((err as Error).message)
    }
  }, [toast])

  const openAuthorization = useCallback((key: string) => {
    const url = accountsRef.current[key]?.operation?.authorizationUrl
    if (url) openUrl(url)
  }, [openUrl])

  const value = useMemo<ConnectorAccountsApi>(() => {
    const byPlugin: Record<string, ConnectorAccountClientEntry> = {}
    for (const account of Object.values(accounts)) byPlugin[account.pluginId] = account
    return {
      accounts,
      getByPlugin: (pluginId) => byPlugin[pluginId],
      startOperation,
      cancelOperation,
      openAuthorization,
    }
  }, [accounts, startOperation, cancelOperation, openAuthorization])

  return <ConnectorAccountsContext.Provider value={value}>{children}</ConnectorAccountsContext.Provider>
}
