import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostServices } from './host-services.js'
import { buildHostToolContext } from './host-tool-context.js'
import type { SessionManager } from '../../session-manager.js'
import type { NormalisedPermission } from '../../../shared/app-plugins/permissions.js'

const UI_DIALOGS: NormalisedPermission = { permission: 'ui.dialogs', params: {} }

describe('plugin approval host services', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crw-host-dialogs-'))
    mkdirSync(join(dir, 'data'), { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function makeBundle(grants: NormalisedPermission[]) {
    const sm = {
      requestPluginApproval: vi.fn(async () => ({ outcome: 'approved' as const, remember: false })),
    }
    const bundle = createHostServices({
      pluginId: 'demo.plugin',
      dataDir: join(dir, 'data'),
      stateDir: dir,
      grants,
      sm: sm as unknown as SessionManager,
    })
    return { sm, bundle }
  }

  it('requires the ui.dialogs grant', async () => {
    const { bundle, sm } = makeBundle([])
    await expect(bundle.services.dialogs.approve('s1', { title: 'Allow?' })).rejects.toThrow(/ui\.dialogs/)
    expect(sm.requestPluginApproval).not.toHaveBeenCalled()
  })

  it('forwards a service-context approval with the plugin id', async () => {
    const { bundle, sm } = makeBundle([UI_DIALOGS])
    const signal = new AbortController().signal
    await expect(
      bundle.services.dialogs.approve('s1', { title: 'Allow?' }, { signal }),
    ).resolves.toEqual({ outcome: 'approved', remember: false })
    expect(sm.requestPluginApproval).toHaveBeenCalledWith(
      's1',
      { title: 'Allow?' },
      { signal, pluginId: 'demo.plugin', toolCallId: undefined },
    )
  })

  it('binds the tool context to its session, call id and tool signal', async () => {
    const { bundle, sm } = makeBundle([UI_DIALOGS])
    const toolAc = new AbortController()
    const toolCtx = buildHostToolContext({
      pluginId: 'demo.plugin',
      sessionId: 's1',
      cwd: null,
      signal: toolAc.signal,
      toolCallId: 'call-7',
      services: bundle.services,
    })

    await toolCtx.dialogs.approve({ title: 'Allow?' })

    const [sessionId, request, options] = sm.requestPluginApproval.mock.calls[0] as unknown as [
      string,
      unknown,
      { signal: AbortSignal; pluginId: string; toolCallId?: string },
    ]
    expect(sessionId).toBe('s1')
    expect(request).toEqual({ title: 'Allow?' })
    expect(options.pluginId).toBe('demo.plugin')
    expect(options.toolCallId).toBe('call-7')
    expect(options.signal.aborted).toBe(false)
    toolAc.abort()
    expect(options.signal.aborted).toBe(true)
  })

  it('also honours a caller-supplied signal on the tool context API', () => {
    const { bundle, sm } = makeBundle([UI_DIALOGS])
    const toolCtx = buildHostToolContext({
      pluginId: 'demo.plugin',
      sessionId: 's1',
      cwd: null,
      signal: new AbortController().signal,
      toolCallId: 'call-8',
      services: bundle.services,
    })
    const apiAc = new AbortController()

    void toolCtx.dialogs.approve({ title: 'Allow?' }, { signal: apiAc.signal })
    apiAc.abort()

    const options = (sm.requestPluginApproval.mock.calls[0] as unknown as [
      string,
      unknown,
      { signal: AbortSignal },
    ])[2]
    expect(options.signal.aborted).toBe(true)
  })
})