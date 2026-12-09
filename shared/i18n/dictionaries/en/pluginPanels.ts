// Plugin panel chrome shared by runtime-v2 client panels. The host injects a
// translator bound to this namespace through `ctx.services.translate`; a
// self-contained plugin bundle falls back to its own English strings when the
// host has no translator.

export const en = {
  'trace.refresh': 'Refresh',
  'trace.open': 'Open',
  'trace.loading': 'Loading…',
  'trace.pathPlaceholder': 'trace path relative to {cwd}',
  'trace.traceId': 'Trace {id}',
  'trace.noActive': 'No active trace. Open a trace relative to the session cwd.',
  'trace.enterPath': 'Enter a trace path first',
  'trace.card.platform': 'platform',
  'trace.card.duration': 'duration',
  'trace.card.processes': 'processes',
  'trace.card.threads': 'threads',
  'trace.dataSources': 'Data sources',
  'trace.source.startup': 'startup',
  'trace.source.frames': 'frames',
  'trace.source.binder': 'binder',
  'trace.source.gc': 'gc',
  'trace.source.unavailable': '{source} unavailable',
  'trace.activity': 'Android Trace activity',
  'trace.activity.ok': 'ok',
  'trace.activity.failed': 'failed',
  'trace.noCalls': 'No tool calls yet.',
  'trace.timeline': 'Perfetto timeline (spike)',
  'trace.openPerfetto': 'Open Perfetto UI',
  'trace.expand': 'Expand',
  'trace.exitFullScreen': 'Exit full screen',
  'trace.chooseFile': 'Choose trace file',
  'trace.chooseFileTitle': 'Choose a trace file for the embedded Perfetto UI',
  'trace.noFile': 'No trace file selected',
  'trace.connecting': 'Connecting to ui.perfetto.dev…',
  'trace.ready': 'Perfetto UI ready. Pick a trace file to view it in the embedded timeline.',
  'trace.handshakeFailed': 'Perfetto UI handshake failed: {message}',
  'trace.notReady': 'Perfetto UI is not ready yet',
  'trace.spikeNote':
    "Spike: ui.perfetto.dev is a remote page (requires network). Use its search bar with ':' for SQL. Trace bytes stay in the embedded page context; the plugin does not upload them.",
  'trace.close': 'Close trace',
} as const

export type PluginPanelKey = keyof typeof en