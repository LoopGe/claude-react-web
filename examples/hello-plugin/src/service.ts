import { definePlugin, defineTool, defineToolServer, ok, z } from '../../packages/plugin-api/src/index.js'

export default definePlugin({
  activate(ctx) {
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
