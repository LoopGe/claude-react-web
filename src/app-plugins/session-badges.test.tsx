import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { AppPluginClientInfo } from '../../shared/app-plugins/runtime-state.js'
import type { WsServerFrame } from '../ws-types'

const hubMock = vi.hoisted(() => ({ listener: null as ((frame: WsServerFrame) => void) | null }))

vi.mock('../hooks/useWsHub', () => ({
  useWsHub: () => ({
    addListener: (fn: (frame: WsServerFrame) => void) => {
      hubMock.listener = fn
      return () => { if (hubMock.listener === fn) hubMock.listener = null }
    },
  }),
}))

import { SessionBadgesProvider, useSessionBadges } from './session-badges'
import { PluginRegistryContext } from './plugin-registry-context'

function plugin(
  id: string,
  badges: Array<{ id: string; title: string; icon?: string; order?: number }>,
): AppPluginClientInfo {
  return {
    id,
    enabled: true,
    compatible: true,
    contributions: { sessionBadges: badges },
  } as unknown as AppPluginClientInfo
}

function Probe({ sessionId = 's1' }: { sessionId?: string }) {
  const badges = useSessionBadges(sessionId)
  return (
    <div>
      {badges.map((b) => (
        <span key={b.badgeId} data-testid={`badge-${b.badgeId}`}>
          {b.title}|{b.icon ?? ''}|{b.order}
        </span>
      ))}
    </div>
  )
}

function emit(frame: WsServerFrame): void {
  act(() => { hubMock.listener?.(frame) })
}

describe('SessionBadgesProvider', () => {
  afterEach(() => {
    hubMock.listener = null
    cleanup()
  })

  function renderProbe(plugins: AppPluginClientInfo[], sessionId = 's1') {
    const registry = { plugins, refresh: async () => {}, get: (id: string) => plugins.find((p) => p.id === id) }
    return render(
      <PluginRegistryContext.Provider value={registry}>
        <SessionBadgesProvider>
          <Probe sessionId={sessionId} />
        </SessionBadgesProvider>
      </PluginRegistryContext.Provider>,
    )
  }

  it('hydrates from the snapshot, resolves definitions, sorts by order and hides unknown ids', () => {
    renderProbe([
      plugin('com.acme.late', [{ id: 'com.acme.late.x', title: 'Late badge', order: 20 }]),
      plugin('com.acme.feishu', [
        { id: 'com.acme.feishu.feishu', title: 'Bound to Feishu', icon: 'icon.svg', order: 10 },
      ]),
    ])
    emit({
      kind: 'session-badges-snapshot',
      badges: [
        { pluginId: 'com.acme.late', badgeId: 'com.acme.late.x', sessionId: 's1' },
        { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' },
        { pluginId: 'ghost', badgeId: 'ghost.badge', sessionId: 's1' },
        { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's2' },
      ],
    })
    const nodes = screen.getAllByTestId(/^badge-/)
    expect(nodes.map((n) => n.getAttribute('data-testid'))).toEqual([
      'badge-com.acme.feishu.feishu',
      'badge-com.acme.late.x',
    ])
    expect(nodes[0].textContent).toBe('Bound to Feishu|icon.svg|10')
    expect(screen.queryByTestId('badge-ghost.badge')).toBeNull()
  })

  it('applies changed deltas and replaces the map on a new snapshot', () => {
    renderProbe([
      plugin('com.acme.feishu', [{ id: 'com.acme.feishu.feishu', title: 'Bound to Feishu' }]),
    ])
    emit({
      kind: 'session-badge-changed',
      badge: { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' },
      present: true,
    })
    expect(screen.getByTestId('badge-com.acme.feishu.feishu').textContent).toBe('Bound to Feishu||1000')

    // Duplicate add is a no-op.
    emit({
      kind: 'session-badge-changed',
      badge: { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' },
      present: true,
    })
    expect(screen.getAllByTestId(/^badge-/)).toHaveLength(1)

    emit({
      kind: 'session-badge-changed',
      badge: { pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' },
      present: false,
    })
    expect(screen.queryByTestId('badge-com.acme.feishu.feishu')).toBeNull()

    emit({
      kind: 'session-badges-snapshot',
      badges: [{ pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' }],
    })
    expect(screen.getByTestId('badge-com.acme.feishu.feishu')).not.toBeNull()
    emit({ kind: 'session-badges-snapshot', badges: [] })
    expect(screen.queryByTestId('badge-com.acme.feishu.feishu')).toBeNull()
  })

  it('isolates per-session membership', () => {
    renderProbe(
      [plugin('com.acme.feishu', [{ id: 'com.acme.feishu.feishu', title: 'Bound to Feishu' }])],
      's2',
    )
    emit({
      kind: 'session-badges-snapshot',
      badges: [{ pluginId: 'com.acme.feishu', badgeId: 'com.acme.feishu.feishu', sessionId: 's1' }],
    })
    expect(screen.queryByTestId('badge-com.acme.feishu.feishu')).toBeNull()
  })
})
