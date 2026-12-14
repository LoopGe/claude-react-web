import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DesktopBackgroundNotice, type DesktopBackgroundNoticeOptions } from './background-notice.js'

let dir: string
let marker: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crw-bg-notice-'))
  marker = join(dir, 'background-close-confirmed')
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

type Show = DesktopBackgroundNoticeOptions['show']

function make(show: Show) {
  const focus = vi.fn()
  const notice = new DesktopBackgroundNotice({
    markerPath: marker,
    title: () => 'claude-react-web',
    message: () => 'Running tasks will continue.',
    confirmLabel: () => 'Confirm',
    show,
    focus,
  })
  return { notice, focus }
}

/** Let the notice's async confirm() finish after a resolved show(). */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('DesktopBackgroundNotice', () => {
  it('hides and records acknowledgement after Confirm', async () => {
    const show = vi.fn(async () => ({ response: 0, checkboxChecked: false }))
    const { notice } = make(show)
    const hide = vi.fn()

    notice.close(hide)
    await settle()

    expect(show).toHaveBeenCalledTimes(1)
    expect(hide).toHaveBeenCalledTimes(1)
    expect(existsSync(marker)).toBe(true)
  })

  it('keeps the window visible and records nothing after Cancel', async () => {
    const show = vi.fn(async () => ({ response: 1, checkboxChecked: false }))
    const { notice } = make(show)
    const hide = vi.fn()

    notice.close(hide)
    await settle()

    expect(show).toHaveBeenCalledTimes(1)
    expect(hide).not.toHaveBeenCalled()
    expect(existsSync(marker)).toBe(false)
  })

  it('skips the dialog when the marker already exists', () => {
    writeFileSync(marker, '')
    const show = vi.fn()
    const { notice } = make(show)
    const hide = vi.fn()

    notice.close(hide)

    expect(show).not.toHaveBeenCalled()
    expect(hide).toHaveBeenCalledTimes(1)
  })

  it('coalesces repeated closes while the dialog is open', () => {
    let resolveShow: (value: { response: number; checkboxChecked: boolean }) => void = () => {}
    const show = vi.fn(() => new Promise<{ response: number; checkboxChecked: boolean }>((resolve) => {
      resolveShow = resolve
    }))
    const { notice, focus } = make(show)
    const hide = vi.fn()

    notice.close(hide)
    notice.close(hide)

    expect(show).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
    resolveShow({ response: 1, checkboxChecked: false })
  })

  it('ignores a late confirmation after dispose', async () => {
    let resolveShow: (value: { response: number; checkboxChecked: boolean }) => void = () => {}
    const show = vi.fn(() => new Promise<{ response: number; checkboxChecked: boolean }>((resolve) => {
      resolveShow = resolve
    }))
    const { notice } = make(show)
    const hide = vi.fn()

    notice.close(hide)
    notice.dispose()
    resolveShow({ response: 0, checkboxChecked: false })
    await settle()

    expect(hide).not.toHaveBeenCalled()
    expect(existsSync(marker)).toBe(false)
  })

  it('keeps the window visible when the dialog fails', async () => {
    const show = vi.fn(async () => { throw new Error('dialog unavailable') })
    const { notice } = make(show)
    const hide = vi.fn()

    notice.close(hide)
    await settle()

    expect(hide).not.toHaveBeenCalled()
    expect(existsSync(marker)).toBe(false)
  })
})