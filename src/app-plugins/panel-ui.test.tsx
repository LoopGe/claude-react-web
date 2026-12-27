import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { PluginPanelViewMount } from './panel-ui'
import { panelUi } from './panel-ui-builders'
import type {
  PluginPanelNode,
  PluginPanelViewContext,
  PluginPanelViewDefinition,
} from './panel-ui-builders'
import type { PluginPanelServices } from './panel-registry'
import { ResourcePaneContext } from '../resources/context'
import { SidePanelDockContext } from '../side-panel/dock-context'

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

afterEach(() => {
  vi.restoreAllMocks()
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else {
    try {
      delete (navigator as { clipboard?: unknown }).clipboard
    } catch {
      // getter-only in some DOMs
    }
  }
})

function installClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  })
}

interface MountedView {
  container: HTMLElement
  rerender: (props: Partial<{ cwd?: string; services?: PluginPanelServices }>) => void
  unmount: () => void
  setTree: (next: PluginPanelNode) => void
  context: () => PluginPanelViewContext
  counts: () => { create: number; render: number; dispose: number }
}

function mountView(
  initial: PluginPanelNode,
  options: {
    cwd?: string
    services?: PluginPanelServices
    wrap?: (node: ReactElement) => ReactElement
    onRender?: () => void
    tree?: () => PluginPanelNode
    disposeImpl?: () => void
  } = {},
): MountedView {
  let current = initial
  let captured: PluginPanelViewContext | undefined
  const counts = { create: 0, render: 0, dispose: 0 }
  const definition: PluginPanelViewDefinition = {
    create(context) {
      captured = context
      counts.create += 1
      return {
        render() {
          counts.render += 1
          options.onRender?.()
          return options.tree ? options.tree() : current
        },
        dispose() {
          counts.dispose += 1
          options.disposeImpl?.()
        },
      }
    },
  }
  const element = (props: { cwd?: string; services?: PluginPanelServices }) => (
    <PluginPanelViewMount
      pluginId="demo"
      panelId="panel"
      sessionId="s1"
      cwd={props.cwd}
      services={props.services}
      close={() => {}}
      definition={definition}
    />
  )
  const wrap = options.wrap ?? ((node: ReactElement) => node)
  const utils = render(wrap(element({ cwd: options.cwd, services: options.services })))
  return {
    container: utils.container,
    rerender(next) {
      utils.rerender(wrap(element({
        cwd: next.cwd ?? options.cwd,
        services: next.services ?? options.services,
      })))
    },
    unmount: () => utils.unmount(),
    setTree(next) {
      current = next
      act(() => captured!.invalidate())
    },
    context: () => captured!,
    counts: () => ({ ...counts }),
  }
}

describe('panel UI builders', () => {
  it('returns pure plain nodes with the documented type/props/children shape', () => {
    const child = panelUi.badge({ text: 'Index', tone: 'ok' })
    expect(panelUi.page({ viewKey: 'list', label: 'Memory', children: [child] })).toEqual({
      type: 'page',
      props: { viewKey: 'list', label: 'Memory' },
      children: [child],
    })
    expect(panelUi.header({ title: 'Memory', count: 2, subtitle: 'Sub' })).toEqual({
      type: 'header',
      props: { title: 'Memory', count: 2, subtitle: 'Sub' },
    })
    expect(panelUi.card({ children: 'body' })).toEqual({ type: 'card', props: {}, children: 'body' })
    expect(panelUi.dot('ok')).toEqual({ type: 'dot', props: { tone: 'ok' } })
    expect(panelUi.divider()).toEqual({ type: 'divider', props: {} })
    expect(panelUi.skeleton()).toEqual({ type: 'skeleton', props: {} })
    expect(panelUi.copyButton({ value: '/a', label: 'Copy path' })).toMatchObject({
      type: 'copyButton',
      props: { value: '/a', label: 'Copy path' },
    })
    expect(panelUi.row({ key: 'r1', title: 'a.md', onClick: () => {} })).toMatchObject({
      type: 'row',
      props: { key: 'r1', title: 'a.md' },
    })
  })

  it('exposes every documented kit method as a function', () => {
    for (const name of [
      'page', 'header', 'iconButton', 'button', 'copyButton', 'card', 'cardHead',
      'badge', 'dot', 'note', 'caption', 'divider', 'searchField', 'settingsGroup',
      'settingsRow', 'switch', 'textField', 'linkButton', 'chips', 'list',
      'group', 'row', 'distribution', 'copyField', 'detailHeader', 'markdown',
      'emptyState', 'skeleton', 'icon',
    ]) {
      expect(typeof (panelUi as unknown as Record<string, unknown>)[name]).toBe('function')
    }
  })
})

describe('panel UI renderer', () => {
  it('renders structure, tones, actions and accessible semantics', () => {
    const onRefresh = vi.fn()
    const onOpen = vi.fn()
    const onRow = vi.fn()
    const onBack = vi.fn()
    const tree = panelUi.page({
      viewKey: 'list',
      label: 'Memory',
      children: [
        panelUi.header({
          title: 'Memory',
          count: 2,
          subtitle: 'Subtitle',
          actions: panelUi.iconButton({ icon: 'refresh', label: 'Refresh', onClick: onRefresh }),
        }),
        panelUi.card({
          label: 'Index card',
          children: [
            panelUi.cardHead({
              icon: 'book',
              tone: 'accent',
              title: 'MEMORY.md',
              titleVariant: 'mono',
              titleAs: 'h2',
              meta: '12 lines',
              badges: panelUi.badge({ text: 'Index', tone: 'ok', icon: 'check' }),
              actions: panelUi.button({ label: 'Open', onClick: onOpen }),
            }),
            panelUi.note({ tone: 'warn', icon: 'alert', text: 'Callout text' }),
            panelUi.caption({ icon: 'info', text: 'Read-only view' }),
            panelUi.divider(),
          ],
        }),
        panelUi.list({
          title: 'Files',
          count: 2,
          label: 'Memory files',
          children: [
            panelUi.group({
              title: 'Project',
              count: 1,
              tone: 'accent',
              children: panelUi.row({
                focusId: 'file:a',
                icon: 'file',
                tone: 'accent',
                title: 'a.md',
                titleVariant: 'mono',
                description: 'Description A',
                meta: ['2 KB', 'now'],
                badges: panelUi.badge({ text: 'own' }),
                selected: true,
                onClick: onRow,
              }),
            }),
            panelUi.row({
              icon: 'message',
              tone: 'warn',
              title: 'static.md',
              description: 'Non-clickable',
              trailing: panelUi.copyButton({ value: '/x', label: 'Copy value' }),
            }),
          ],
        }),
        panelUi.distribution({
          ariaLabel: 'Type distribution',
          segments: [
            { key: 'project', label: 'Project', count: 2, tone: 'accent' },
            { key: 'user', label: 'User', count: 1, tone: 'ok' },
          ],
        }),
        panelUi.emptyState({
          icon: 'brain',
          title: 'No memories',
          description: 'Nothing yet',
          action: panelUi.button({ label: 'Retry', onClick: () => {} }),
        }),
        panelUi.skeleton({ variant: 'list' }),
        panelUi.copyField({ label: 'Own path', value: '/mem/own', copyable: true }),
        panelUi.detailHeader({ backLabel: 'All memories', onBack, actions: panelUi.caption({ text: '1 of 2' }) }),
        panelUi.icon({ name: 'brain', label: 'Memory glyph' }),
      ],
    })
    const view = mountView(tree)

    expect(screen.getByRole('region', { name: 'Memory' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 2, name: 'Memory' })).toBeTruthy()
    expect(screen.getByText('Subtitle')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(onOpen).toHaveBeenCalledTimes(1)

    expect(screen.getByRole('region', { name: 'Index card' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 2, name: 'MEMORY.md' }).className).toContain('plugin-panel-mono')
    const badge = view.container.querySelector('.plugin-panel-badge[data-tone="ok"]')
    expect(badge?.textContent).toContain('Index')
    expect(view.container.querySelector('.plugin-panel-note')?.textContent).toContain('Callout text')
    expect(screen.getByText('Read-only view')).toBeTruthy()
    expect(view.container.querySelector('.plugin-panel-divider[role="separator"]')).toBeTruthy()

    expect(screen.getByRole('region', { name: 'Memory files' })).toBeTruthy()
    const row = screen.getByRole('button', { name: /a\.md/ })
    expect(row.getAttribute('aria-current')).toBe('true')
    fireEvent.click(row)
    expect(onRow).toHaveBeenCalledTimes(1)
    expect(screen.getByText('2 KB · now')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy value' })).toBeTruthy()

    const dist = screen.getByRole('group', { name: 'Type distribution' })
    expect(dist.querySelector('.plugin-panel-dist-bar')?.getAttribute('aria-hidden')).toBe('true')
    expect(dist.textContent).toContain('Project')
    expect(dist.textContent).toContain('User')
    expect(dist.textContent).toContain('2')

    expect(view.container.querySelector('.plugin-panel-empty')?.textContent).toContain('No memories')
    const skeleton = view.container.querySelector('.plugin-panel-skeleton[role="status"]')
    expect(skeleton?.getAttribute('aria-busy')).toBe('true')
    expect(skeleton?.getAttribute('aria-label')).toBe('Loading…')

    expect(screen.getByRole('button', { name: 'Copy Own path' })).toBeTruthy()
    expect(screen.getByText('/mem/own')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'All memories' }))
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('img', { name: 'Memory glyph' })).toBeTruthy()
  })

  it('escapes untrusted text and ignores unknown node types and props', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const tree: PluginPanelNode = {
      type: 'page',
      props: { label: 'Escaping' },
      children: [
        panelUi.header({ title: '<script>alert(1)</script>', subtitle: '<img src=x onerror=alert(2)>' }),
        panelUi.row({ title: '<b>not bold</b>', description: '<img src=x onerror=alert(3)>' }),
        panelUi.markdown({ text: '**safe bold** <script>alert(4)</script>' }),
        { type: 'unknownNode', props: {} },
      ],
    }
    const view = mountView(tree)
    expect(view.container.querySelector('script')).toBeNull()
    expect(view.container.querySelector('img')).toBeNull()
    expect(screen.getByText('<script>alert(1)</script>')).toBeTruthy()
    expect(screen.getByText('<img src=x onerror=alert(2)>')).toBeTruthy()
    expect(view.container.querySelector('strong')?.textContent).toBe('safe bold')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown panel node type'))
  })

  it('renders host Markdown safely and wires links through ResourceLinkContext', () => {
    const openResource = vi.fn()
    const tree = panelUi.page({
      children: panelUi.markdown({
        text: [
          '**bold**',
          '[external](https://example.com)',
          '[file](notes.md)',
          '[bad](javascript:alert(1))',
          '```js',
          'const x = 1',
          '```',
          '<script>alert(1)</script>',
        ].join('\n\n'),
      }),
    })
    const view = mountView(tree, {
      cwd: '/repo',
      wrap: (node) => (
        <SidePanelDockContext.Provider value={true}>
          <ResourcePaneContext.Provider
            value={{ store: {} as never, registry: {} as never, openResource }}
          >
            {node}
          </ResourcePaneContext.Provider>
        </SidePanelDockContext.Provider>
      ),
    })
    expect(view.container.querySelector('script')).toBeNull()
    expect(view.container.querySelector('strong')?.textContent).toBe('bold')
    expect(view.container.querySelector('.code-block')).toBeTruthy()
    const external = screen.getByRole('link', { name: 'external' })
    fireEvent.click(external)
    expect(openResource).toHaveBeenCalledTimes(1)
    const externalArgs = openResource.mock.calls[0]
    expect(externalArgs?.[0]).toBe('s1')
    expect(String(externalArgs?.[1])).toContain('browser')
    const file = screen.getByRole('link', { name: 'file' })
    fireEvent.click(file)
    expect(openResource).toHaveBeenCalledTimes(2)
    expect(String(openResource.mock.calls[1]?.[1])).toContain('notes.md')
    const bad = screen.queryByRole('link', { name: 'bad' })
    if (bad) expect(bad.getAttribute('href') ?? '').not.toContain('javascript:')
  })

  it('keeps the controlled search input identity/focus across re-renders', () => {
    const onInput = vi.fn()
    const makeTree = (value: string) => panelUi.page({
      viewKey: 'list',
      children: panelUi.searchField({
        value,
        placeholder: 'Search',
        ariaLabel: 'Search memory',
        onInput,
        focusId: 'search',
      }),
    })
    const view = mountView(makeTree(''))
    const input = screen.getByRole('searchbox', { name: 'Search memory' }) as HTMLInputElement
    input.focus()
    fireEvent.change(input, { target: { value: 'deploy' } })
    expect(onInput).toHaveBeenCalledWith('deploy')
    view.setTree(makeTree('deploy'))
    expect(screen.getByRole('searchbox', { name: 'Search memory' })).toBe(input)
    expect(input.value).toBe('deploy')
    expect(document.activeElement).toBe(input)
  })

  it('keys chips by id and updates aria-pressed in place', () => {
    const onProject = vi.fn()
    const makeTree = (pressedId: string) => panelUi.page({
      key: 'chips-page',
      viewKey: 'list',
      children: panelUi.chips({
        ariaLabel: 'Filter by type',
        items: [
          { id: 'all', label: 'All', count: 3, pressed: pressedId === 'all', onClick: () => {} },
          { id: 'project', label: 'Project', count: 2, tone: 'accent', pressed: pressedId === 'project', onClick: onProject },
        ],
      }),
    })
    const view = mountView(makeTree('all'))
    const all = screen.getByRole('button', { name: /All/ })
    const project = screen.getByRole('button', { name: /Project/ })
    expect(all.getAttribute('aria-pressed')).toBe('true')
    project.focus()
    fireEvent.click(project)
    expect(onProject).toHaveBeenCalledTimes(1)
    view.setTree(makeTree('project'))
    expect(screen.getByRole('button', { name: /Project/ })).toBe(project)
    expect(project.getAttribute('aria-pressed')).toBe('true')
    expect(all.getAttribute('aria-pressed')).toBe('false')
    expect(document.activeElement).toBe(project)
  })

  it('avoids nested buttons in clickable rows and maps selection semantics', () => {
    const trailing = panelUi.copyButton({ value: 'x', label: 'Trailing copy' })
    const tree = panelUi.page({
      children: [
        panelUi.row({ key: 'clickable', title: 'Clickable', trailing, onClick: () => {}, selected: true }),
        panelUi.row({ key: 'static', title: 'Static', trailing, selected: true }),
      ],
    })
    const view = mountView(tree)
    expect(screen.queryByRole('button', { name: 'Trailing copy' })).not.toBeNull()
    // Only the static row carries the trailing button; the clickable row does not nest it.
    expect(view.container.querySelectorAll('.plugin-panel-row-clickable button')).toHaveLength(0)
    const clickable = screen.getByRole('button', { name: /Clickable/ })
    expect(clickable.getAttribute('aria-current')).toBe('true')
    const staticRow = screen.getByText('Static').closest('.plugin-panel-row')
    expect(staticRow?.getAttribute('data-selected')).toBe('true')
    expect(staticRow?.getAttribute('aria-current')).toBeNull()
  })

  it('never injects raw props or innerHTML from a hand-built node', () => {
    const node = {
      type: 'markdown',
      props: {
        text: 'plain',
        dangerouslySetInnerHTML: { __html: '<b id="injected">bad</b>' },
      },
    } as unknown as PluginPanelNode
    const view = mountView(node)
    expect(view.container.querySelector('#injected')).toBeNull()
    expect(view.container.textContent).toContain('plain')
  })

  it('uses host clipboard and shows transient copied feedback, cleaning up the timer', async () => {
    vi.useFakeTimers()
    try {
      const writeText = vi.fn().mockResolvedValue(undefined)
      installClipboard(writeText)
      const copier = vi.fn(() => '/copied/value')
      const tree = panelUi.copyButton({ value: copier, label: 'Copy content' })
      const view = mountView(tree)
      const button = screen.getByRole('button', { name: 'Copy content' })
      await act(async () => {
        fireEvent.click(button)
        await Promise.resolve()
      })
      expect(copier).toHaveBeenCalledTimes(1)
      expect(writeText).toHaveBeenCalledWith('/copied/value')
      expect(button.getAttribute('title')).toBe('Copied')
      expect(button.querySelector('svg')).toBeTruthy()
      act(() => { vi.advanceTimersByTime(2100) })
      expect(button.getAttribute('title')).toBe('Copy content')
      view.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports clipboard failure without marking copied', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    const execCommand = vi.fn(() => false)
    installClipboard(writeText)
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand })
    const tree = panelUi.copyButton({ value: 'value', label: 'Copy content' })
    mountView(tree)
    const button = screen.getByRole('button', { name: 'Copy content' })
    await act(async () => {
      fireEvent.click(button)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(button.getAttribute('title')).toBe('Copy content')
    expect(button.className).not.toContain('plugin-panel-copied')
  })
})

describe('panel view lifecycle, focus and scroll', () => {
  it('creates once, coalesces invalidate, keeps state across services/locale and disposes', async () => {
    const onRender = vi.fn()
    let label = 'first'
    const definitionRender = (): PluginPanelNode => panelUi.page({
      viewKey: 'list',
      children: panelUi.header({ title: label }),
    })
    const view = mountView(definitionRender(), { onRender, tree: definitionRender })
    const initial = view.counts()
    expect(initial.create).toBe(1)
    expect(initial.render).toBe(1)
    expect(screen.getByRole('heading', { name: 'first' })).toBeTruthy()

    label = 'second'
    act(() => {
      view.context().invalidate()
      view.context().invalidate()
    })
    expect(view.counts().create).toBe(1)
    expect(view.counts().render).toBe(2)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'second' })).toBeTruthy())

    const nextServices: PluginPanelServices = {
      locale: 'zh',
      translate: (key) => `zh:${key}`,
    }
    label = 'third'
    view.rerender({ services: nextServices, cwd: '/new-repo' })
    expect(view.counts().create).toBe(1)
    expect(view.counts().render).toBe(3)
    expect(view.context().services).toBe(nextServices)
    expect(view.context().cwd).toBe('/new-repo')
    await waitFor(() => expect(screen.getByRole('heading', { name: 'third' })).toBeTruthy())

    view.unmount()
    expect(view.counts().dispose).toBe(1)
    // invalidate after teardown is a no-op.
    act(() => view.context().invalidate())
    expect(view.counts().render).toBe(3)
  })

  it('renders a fail-soft error state when create or render throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const throwingCreate: PluginPanelViewDefinition = {
      create() {
        throw new Error('create boom')
      },
    }
    const first = render(
      <PluginPanelViewMount
        pluginId="demo"
        panelId="p"
        sessionId="s1"
        close={() => {}}
        definition={throwingCreate}
      />,
    )
    await waitFor(() => expect(first.getByRole('alert').textContent).toContain('could not be rendered'))
    first.unmount()

    let shouldThrow = false
    let captured: PluginPanelViewContext | undefined
    const renderDefinition: PluginPanelViewDefinition = {
      create(context) {
        captured = context
        return {
          render() {
            if (shouldThrow) throw new Error('render boom')
            return panelUi.page({ children: panelUi.header({ title: 'ok' }) })
          },
        }
      },
    }
    const second = render(
      <PluginPanelViewMount
        pluginId="demo"
        panelId="p"
        sessionId="s1"
        close={() => {}}
        definition={renderDefinition}
      />,
    )
    expect(second.getByRole('heading', { name: 'ok' })).toBeTruthy()
    shouldThrow = true
    act(() => captured!.invalidate())
    expect(second.getByRole('alert').textContent).toContain('could not be rendered')
    second.unmount()
    expect(errorSpy).toHaveBeenCalled()
  })

  it('restores scroll per viewKey and focus to the originating row', async () => {
    const onRow = vi.fn()
    const listTree = () => panelUi.page({
      viewKey: 'list',
      label: 'Memory',
      children: [
        panelUi.list({
          title: 'Files',
          children: [
            panelUi.row({ focusId: 'file:a', title: 'a.md', onClick: onRow }),
            panelUi.row({ focusId: 'file:b', title: 'b.md', onClick: onRow }),
          ],
        }),
      ],
    })
    const view = mountView(listTree())
    const detailTree = () => panelUi.page({
      viewKey: 'detail',
      label: 'Detail',
      children: [
        panelUi.detailHeader({ backLabel: 'All memories', onBack: () => view.setTree(listTree()) }),
        panelUi.card({ children: panelUi.markdown({ text: '# Detail' }) }),
      ],
    })
    expect(screen.getByRole('region', { name: 'Memory' })).toBeTruthy()
    const page = view.container.querySelector('.plugin-panel-page') as HTMLElement
    page.scrollTop = 120
    fireEvent.scroll(page)
    const rowA = screen.getByRole('button', { name: /a\.md/ })
    rowA.focus()
    act(() => view.setTree(detailTree()))
    await waitFor(() => expect(screen.getByRole('region', { name: 'Detail' })).toBeTruthy())
    const back = screen.getByRole('button', { name: 'All memories' })
    expect(document.activeElement).toBe(back)
    const detailPage = view.container.querySelector('.plugin-panel-page') as HTMLElement
    expect(detailPage.scrollTop).toBe(0)
    fireEvent.click(back)
    await waitFor(() => expect(screen.getByRole('region', { name: 'Memory' })).toBeTruthy())
    const restored = screen.getByRole('button', { name: /a\.md/ })
    expect(document.activeElement).toBe(restored)
    expect((view.container.querySelector('.plugin-panel-page') as HTMLElement).scrollTop).toBe(120)
  })

  it('renders settings primitives with host controls', () => {
    const onToggle = vi.fn()
    const onCommit = vi.fn()
    const onReset = vi.fn()
    const tree = panelUi.page({
      viewKey: 'settings',
      children: panelUi.settingsGroup({
        title: 'Memory',
        description: 'Per-session settings',
        children: [
          panelUi.settingsRow({
            title: 'Auto-memory',
            hint: 'Store and recall',
            children: panelUi.switch({
              checked: true,
              label: 'Auto-memory',
              onChange: onToggle,
              focusId: 'sw',
            }),
          }),
          panelUi.settingsRow({
            stack: true,
            title: 'Memory directory',
            hint: [
              'Override directory',
              ' ',
              panelUi.linkButton({ label: 'Reset (use default)', onClick: onReset }),
            ],
            children: panelUi.textField({
              value: '/old/mem',
              label: 'Memory directory',
              placeholder: '/default',
              onCommit,
            }),
          }),
        ],
      }),
    })
    const view = mountView(tree)
    expect(view.container.querySelector('.settings-group')).toBeTruthy()
    expect(screen.getByText('Per-session settings')).toBeTruthy()
    const toggle = screen.getByRole('switch', { name: 'Auto-memory' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle.getAttribute('data-focus-id')).toBe('sw')
    fireEvent.click(toggle)
    expect(onToggle).toHaveBeenCalledWith(false)

    const input = screen.getByRole('textbox', { name: 'Memory directory' }) as HTMLInputElement
    expect(input.value).toBe('/old/mem')
    expect(input.placeholder).toBe('/default')
    fireEvent.change(input, { target: { value: '/new/mem' } })
    fireEvent.blur(input)
    expect(onCommit).toHaveBeenCalledWith('/new/mem')

    fireEvent.change(input, { target: { value: '/cancelled' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onCommit).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Reset (use default)' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })
})
