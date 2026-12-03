import { describe, expect, it } from 'vitest'
import { createElement as h } from 'react'
import { renderToString } from 'react-dom/server'

import { classifyControlError } from '../../shared/control-errors'
import type { LocaleId } from '../../shared/i18n/locales'
import { LocaleContext } from './useT'
import { CONTROL_ERROR_KEYS, useApiErrorDetail, useControlErrorText } from './errorText'

/** Render one hook result under a given locale (no DOM needed — the hooks read
 *  a context value and return strings). */
function renderHook<T>(locale: LocaleId, use: () => T): T {
  let captured: T | undefined
  function Probe() {
    captured = use()
    return null
  }
  renderToString(h(LocaleContext.Provider, { value: locale }, h(Probe)))
  return captured as T
}

describe('control error copy', () => {
  it('covers every ControlErrorCode the classifier can return', () => {
    const info = classifyControlError('Connection closed')
    expect(info).not.toBeNull()
    expect(CONTROL_ERROR_KEYS[info!.code]).toBeDefined()
    expect(CONTROL_ERROR_KEYS['connection-closed'].title).toBe('control.connectionClosed.title')
    expect(CONTROL_ERROR_KEYS.timeout.hint).toBe('control.timeout.hint')
    expect(CONTROL_ERROR_KEYS['spawn-failure'].title).toBe('control.spawnFailure.title')
  })

  it('renders the classifier English verbatim in en', () => {
    const info = classifyControlError('spawn npm ENOENT')
    const text = renderHook('en', () => useControlErrorText(info))
    expect(text).toEqual({ title: info!.title, hint: info!.hint })
  })

  it('localizes the same classification in zh without touching the English fallback', () => {
    const info = classifyControlError('Request timed out after 30s')
    const text = renderHook('zh', () => useControlErrorText(info))
    expect(text?.title).toBe('连接超时')
    expect(text?.hint).toContain('服务器没有在预期时间内响应')
    // The classifier itself stays English — server, CLI and logs read it.
    expect(info!.title).toBe('Connection timed out')
  })

  it('returns null for unmatched messages so callers keep the raw text only', () => {
    expect(renderHook('zh', () => useControlErrorText(classifyControlError('boom')))).toBeNull()
  })

  it('localizes the toast detail by code and keeps raw hints for unknown codes', () => {
    const zh = renderHook('zh', () => useApiErrorDetail())
    expect(zh({ code: 'timeout', hint: 'The server did not respond in time — …' })).toContain('服务器没有在预期时间内响应')
    expect(zh({ code: 'plugin.disabled', hint: 'Plugin is disabled.' })).toBe('Plugin is disabled.')
    expect(zh({})).toBeUndefined()
    expect(zh(null)).toBeUndefined()
  })
})
