// Runtime-v2 service module for the system-stats plugin. On activate it starts
// a self-scheduling sampler that pushes a stat-grid payload per sample through
// `ctx.widgets.update`; the host bridges that to the `app-plugin-event` WS
// frame.
//
// Hardware source: on Windows the persistent Rust helper (`native/` +
// dist/win-x64/crw-system-stats-helper.exe) is the only backend — no
// systeminformation/PDH/PowerShell fallback. A missing helper disables metrics;
// a failed sample disposes the helper and retries after a cooldown. Other
// platforms use the systeminformation collector. The collector is created
// lazily on the first sample and disposed with the sampler on deactivate.

import {
  createEmptyCollector,
  createLegacyCollector,
  createNativeCollector,
  type HardwareCollector,
} from './hardware.js'
import { resolveHelperPath } from './helper-client.js'
import type { RawSnapshot } from './collect.js'
import { createSampler } from './sampler.js'

const WIDGET_ID = 'system-stats.claude-react-web.overview'

/** The slice of runtime-v2 `ctx` this plugin uses. Declared locally so the
 *  plugin stays a standalone program (no host imports). */
interface ServiceCtx {
  pluginId: string
  config: { get(): Promise<Record<string, unknown>> }
  widgets: { update(widgetId: string, payload: unknown): void }
  log?: { info(message: string): void; warn(message: string): void }
}

let ctx: ServiceCtx | null = null
const config = {
  'system-stats.claude-react-web.disks': [] as string[],
}

/** Build a service around an injectable collect function. Production
 *  resolves the hardware collector lazily; tests pass a fake so the wiring
 *  (config merge → sampler → `ctx.widgets.update`) is testable without
 *  spawning the helper or systeminformation. */
export function createSystemStatsService(collectOverride?: () => Promise<RawSnapshot>) {
  let collector: HardwareCollector | null = null

  const getCollector = (): HardwareCollector => {
    if (collector) return collector
    if (process.platform === 'win32') {
      const native = createNativeCollector({
        helperPath: resolveHelperPath(import.meta.url),
        onFailure: () => ctx?.log?.warn('system-stats native helper sample failed; retrying after cooldown'),
      })
      if (native) {
        collector = native
        return collector
      }
      ctx?.log?.warn('system-stats native helper missing; Windows metrics disabled (no shell fallback)')
      collector = createEmptyCollector()
      return collector
    }
    collector = createLegacyCollector()
    return collector
  }

  const sampler = createSampler({
    collect:
      collectOverride ??
      (() => getCollector().collect(config['system-stats.claude-react-web.disks'])),
    emitPayload: (payload) => {
      ctx?.widgets.update(WIDGET_ID, payload)
    },
  })

  return {
    async activate(next: ServiceCtx): Promise<void> {
      ctx = next
      const c = await next.config.get()
      // Per-field validated merge — the plugin is trusted, but a buggy
      // configuration value must not inject an arbitrary disks list.
      const disks = c['system-stats.claude-react-web.disks']
      if (Array.isArray(disks)) {
        config['system-stats.claude-react-web.disks'] = disks.filter((d): d is string => typeof d === 'string')
      }
      sampler.activate(c)
    },
    deactivate(): void {
      sampler.deactivate()
      collector?.dispose()
      collector = null
      ctx = null
    },
  }
}

export default createSystemStatsService()
