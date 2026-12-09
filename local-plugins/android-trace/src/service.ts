import { definePlugin, defineToolServer } from '@claude-react-web/plugin-api'
import { registerTraceRpc } from './rpc.js'
import { buildTraceTools } from './tools.js'
import { TraceService } from './trace-service.js'

// One TraceService per activation; every session shares the registry but each
// session gets its own active trace. `ctx.effect` closes every loaded engine
// when the plugin is disabled or reloaded.
export default definePlugin({
  activate(ctx) {
    const service = new TraceService()
    ctx.effect(() => () => service.dispose(), 'android-trace engines')
    const tools = buildTraceTools(ctx.tools.z, ctx.tools.defineTool, service)
    ctx.tools.register('example-android-trace', defineToolServer({ tools }))
    registerTraceRpc(ctx, service)
  },
  deactivate() {
    // The host disposes effects and drops tool registrations on teardown.
  },
})