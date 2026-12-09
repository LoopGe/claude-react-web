import { describe, it, expect } from 'vitest'
import { buildCreateMenuItems } from './createMenuItems'
import { DEFAULT_LOCALE } from '../../shared/i18n/locales'
import { bindT } from '../../shared/i18n/runtime'
import type { TFunction } from '../i18n/useT'

const t = bindT(DEFAULT_LOCALE, 'nav') as TFunction<'nav'>

function build(overrides?: Partial<Parameters<typeof buildCreateMenuItems>[0]>) {
  const calls = {
    newSession: 0,
    newDefaultSession: 0,
    created: [] as string[],
    prompt: null as null | {
      title: string
      message: React.ReactNode
      defaultValue: string
      confirmLabel: string
      placeholder?: string
      onConfirm: (value: string) => void | Promise<void>
    },
  }
  const items = buildCreateMenuItems({
    t,
    onNewSession: () => {
      calls.newSession += 1
    },
    onCreateGroup: (name) => {
      calls.created.push(name)
    },
    askPrompt: (cfg) => {
      calls.prompt = cfg
    },
    ...overrides,
  })
  return { items, calls }
}

describe('buildCreateMenuItems', () => {
  it('emits the two rows: New session…, New group…', () => {
    const { items } = build()
    expect(items.map((i) => i.label)).toEqual(['New session…', 'New group…'])
  })

  it('inserts the default-session action between session and group when provided', () => {
    const { items, calls } = build({
      onNewDefaultSession: () => {
        calls.newDefaultSession += 1
      },
    })
    expect(items.map((i) => i.label)).toEqual(['New session…', 'New Session (Default)', 'New group…'])
    items[1].onClick!()
    expect(calls.newDefaultSession).toBe(1)
    expect(calls.newSession).toBe(0)
  })

  it('clicking New session… fires onNewSession', () => {
    const { items, calls } = build()
    items.find((i) => i.label === 'New session…')!.onClick!()
    expect(calls.newSession).toBe(1)
  })

  it('New group… opens an empty create prompt; confirming creates the group', () => {
    const { items, calls } = build()
    expect(calls.prompt).toBeNull()
    items.find((i) => i.label === 'New group…')!.onClick!()
    expect(calls.prompt).not.toBeNull()
    expect(calls.prompt!.title).toBe('New group')
    expect(calls.prompt!.defaultValue).toBe('')
    expect(calls.prompt!.confirmLabel).toBe('Create')
    expect(calls.prompt!.placeholder).toBe('Group name')
    void calls.prompt!.onConfirm('My Group')
    expect(calls.created).toEqual(['My Group'])
  })

  it('newSessionDisabled parks both session rows but not New group…', () => {
    // The disabled gate lives in ContextMenu (it skips onClick); the builder
    // just marks the rows.
    const { items } = build({ newSessionDisabled: true, onNewDefaultSession: () => undefined })
    expect(items.find((i) => i.label === 'New session…')?.disabled).toBe(true)
    expect(items.find((i) => i.label === 'New Session (Default)')?.disabled).toBe(true)
    expect(items.find((i) => i.label === 'New group…')?.disabled).toBeFalsy()
  })
})
