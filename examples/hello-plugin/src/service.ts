import { definePlugin, defineTool, defineToolServer, ok, z } from '../../../packages/plugin-api/src/index.js'

export default definePlugin({
  activate(ctx) {
    // Long-lived work belongs in ctx.effect: the cleanup runs on disable,
    // uninstall, reload, and shutdown, so the interval never leaks.
    ctx.effect(() => {
      const heartbeat = setInterval(() => {
        ctx.log.debug('hello plugin heartbeat')
      }, 1000)
      return () => clearInterval(heartbeat)
    }, 'heartbeat')

    ctx.tools.register('hello-tools', defineToolServer({
      tools: [
        defineTool({
          name: 'hello',
          description: 'Say hello and report the bound session.',
          input: { name: z.string().min(1) },
          annotations: { readOnlyHint: true },
          handler: async ({ name }, call) => ok({ message: `Hello, ${name}!`, sessionId: call.sessionId }),
        }),
      ],
    }))
  },
})
