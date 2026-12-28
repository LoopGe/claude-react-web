import { describe, expect, it } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { PluginAssetIcon } from './PluginIcon'
import {
  firstPluginIconSrc,
  installedPluginIconSrc,
  marketplacePluginIconSrc,
  pluginAssetUrl,
  toolServerIconSrc,
} from './plugin-icon-url'
import { HOST_TOOL_PLUGIN_ID } from '../../../shared/first-party.js'

describe('PluginAssetIcon', () => {
  it('renders the asset image with an encoded path', () => {
    const { container } = render(
      <PluginAssetIcon src={pluginAssetUrl('/api/app-plugins/a/assets', 'assets/my icon.svg')} fallback={<span>fallback</span>} />,
    )
    const img = container.querySelector('img')
    expect(img?.getAttribute('src')).toBe('/api/app-plugins/a/assets/assets/my%20icon.svg')
    expect(container.textContent).toBe('')
  })

  it('falls back when no icon is declared', () => {
    const { container } = render(<PluginAssetIcon fallback={<span>fallback</span>} />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe('fallback')
  })

  it('falls back when the image fails to load', () => {
    const { container } = render(
      <PluginAssetIcon src="/api/app-plugins/a/assets/missing.svg" fallback={<span>fallback</span>} />,
    )
    fireEvent.error(container.querySelector('img')!)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toBe('fallback')
  })
})

describe('plugin icon URL helpers', () => {
  it('resolves installed and marketplace manifest icons', () => {
    expect(installedPluginIconSrc({ id: 'a.plugin', icon: 'icon.svg' })).toBe('/api/app-plugins/a.plugin/assets/icon.svg')
    expect(installedPluginIconSrc({ id: 'a.plugin' })).toBeUndefined()
    expect(marketplacePluginIconSrc('mp', 'plug', 'assets/icon.png'))
      .toBe('/api/app-plugins/marketplaces/mp/plugins/plug/assets/assets/icon.png')
    expect(marketplacePluginIconSrc('mp', 'plug')).toBeUndefined()
  })

  it('prefers the first declared icon for connector overrides', () => {
    expect(firstPluginIconSrc('/base', undefined, 'icon.svg')).toBe('/base/icon.svg')
    expect(firstPluginIconSrc('/base', 'connector.svg', 'icon.svg')).toBe('/base/connector.svg')
    expect(firstPluginIconSrc('/base', undefined, undefined)).toBeUndefined()
  })
})

describe('toolServerIconSrc', () => {
  it('prefers the owning plugin icon', () => {
    expect(toolServerIconSrc(
      { id: 'git-tools.claude-react-web', icon: 'icon.svg' },
      { id: 'git-tools', pluginId: 'git-tools.claude-react-web' },
    )).toBe('/api/app-plugins/git-tools.claude-react-web/assets/icon.svg')
  })

  it('uses dedicated host icons for built-in servers without a plugin icon', () => {
    expect(toolServerIconSrc(undefined, { id: 'skills-tools', pluginId: HOST_TOOL_PLUGIN_ID }))
      .toBe('/tool-server-icons/skills-tools.svg')
    expect(toolServerIconSrc(undefined, { id: 'automation-tools', pluginId: HOST_TOOL_PLUGIN_ID }))
      .toBe('/tool-server-icons/automation-tools.svg')
    expect(toolServerIconSrc(undefined, { id: 'plugin-dev-tools', pluginId: HOST_TOOL_PLUGIN_ID }))
      .toBe('/tool-server-icons/plugin-dev-tools.svg')
    expect(toolServerIconSrc(undefined, { id: 'unknown-builtin', pluginId: HOST_TOOL_PLUGIN_ID }))
      .toBe('/tool-server-icons/default.svg')
  })

  it('returns undefined for a non-built-in server with no plugin icon', () => {
    expect(toolServerIconSrc(undefined, { id: 'x', pluginId: 'third.party' })).toBeUndefined()
    expect(toolServerIconSrc({ id: 'third.party' }, { id: 'x', pluginId: 'third.party' })).toBeUndefined()
  })
})
