// Compile-time parity between the host builder mirror (`panel-ui-builders.ts`)
// and the public SDK surface (`packages/plugin-api/src/client.ts`). Both assign
// in both directions, so a rename or added/removed builder fails typecheck.

import { describe, expect, it } from 'vitest'
import type {
  PluginPanelUiKit as SdkPluginPanelUiKit,
  PluginPanelNode as SdkPluginPanelNode,
} from '../../packages/plugin-api/src/client.js'
import {
  panelUi,
  type PluginPanelNode as HostPluginPanelNode,
  type PluginPanelUiKit as HostPluginPanelUiKit,
} from './panel-ui-builders'

describe('plugin panel UI kit parity', () => {
  it('host builders satisfy the public SDK ui kit shape in both directions', () => {
    const hostToSdk: SdkPluginPanelUiKit = panelUi
    const sdkToHost: HostPluginPanelUiKit = hostToSdk
    expect(sdkToHost).toBe(panelUi)
    const node: HostPluginPanelNode = panelUi.caption({ text: 'x' })
    const sdkNode: SdkPluginPanelNode = node
    expect(sdkNode.type).toBe('caption')
  })
})
