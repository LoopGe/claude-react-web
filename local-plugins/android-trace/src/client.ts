import type { PluginClientHostApi } from '@claude-react-web/plugin-api'

// Placeholder surface: the panel is wired to the real TraceService through
// host.sessionRpc in Task 6.
export default {
  activate(host: PluginClientHostApi) {
    const dispose = host.registerPanel('trace', (container) => {
      const el = document.createElement('div')
      el.className = 'android-trace-panel'
      el.textContent = 'Android Trace'
      container.append(el)
      return () => el.remove()
    })
    return () => dispose()
  },
  deactivate() {},
}